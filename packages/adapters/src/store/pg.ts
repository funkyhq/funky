// The Store port over vanilla postgres. One adapter, many runtimes: the
// composition root binds `db` to PGlite (tests) or a network postgres
// (compose, k8s, managed) — there is no test/prod adapter split.
//
// Concurrency discipline:
// - Per-session write serialization: every writing transaction locks the
//   session row (SELECT … FOR UPDATE) before minting seq numbers, so the
//   per-session log stays gapless and monotonic.
// - Lock order is item → session everywhere an item is involved; no path
//   takes session → item, so no cycle exists.
// - createSession and createTask hold a FOR SHARE lock on the agent
//   config row until they commit, while archiveAgentConfig's UPDATE takes
//   the row exclusively: the operations serialize, so no session or task
//   is born against an archived config. Shared mode lets concurrent
//   creates proceed together.
// - archiveSession, intake, and the liveness-changing half of commitStep
//   serialize on the session row. Archive sees either idle or one open item,
//   never a stale gap between checking and stamping the terminal state.
// - claimItem uses FOR UPDATE SKIP LOCKED: contended claimers never
//   queue behind each other, exactly one wins a given item.
// - Fencing is token + live lease, symmetric across heartbeat,
//   releaseItem and commitStep: a stale token or an expired lease
//   rejects the write, even if nobody reclaimed the item (strict expiry,
//   2026-08-12).
//   The token is minted here, fresh per claim, so credential
//   uniqueness is structural — a re-claim always re-issues, and a
//   previous holder's zombie can never present valid credentials.
//   After expiry an item's fate always belongs to its next claimer —
//   late work is discarded, never merged, and the P4 reaper can
//   synthesize over an expired item without racing a slow worker.
//   releaseItem is the holder moving its own expiry to now and revoking
//   its own token — the one voluntary hand-back, spelled in the predicate
//   everyone already reads, and closed to a renewal already on the wire.
//
// The clock is injected (`now`) so lease expiry is testable; all time
// comparisons use it — never SQL now().

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, or, type SQL, sql } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  AgentConfig,
  AgentConfigRef,
  AgentConfigVersionRef,
  AgentMessage,
  type AgentSkills,
  CountActiveSessionsRequest,
  CreateAgentConfigRequest,
  CreateSessionRequest,
  CreateSkillRequest,
  CreateTaskRequest,
  DEFAULT_RESOURCES,
  EntryUsage,
  IntakeResult,
  type JsonValue,
  ListAgentConfigsRequest,
  ListSessionsRequest,
  ListSkillsRequest,
  ListTasksRequest,
  PendingInput,
  Session,
  SessionEntry,
  SessionRef,
  type SessionSkills,
  Skill,
  SkillRef,
  SkillVersionRef,
  Task,
  TaskRef,
  UpdateAgentConfigRequest,
  UpdateSkillRequest,
  UsageEvent,
  UsageEventRef,
  UsageSummary,
  UserMessage,
  WorkItem,
  WorkItemRef,
} from "@funky/core";
import {
  ArchivedError,
  type CommitStepRequest,
  type CommitStepResult,
  DuplicateSkillNameError,
  FencedError,
  SessionNotIdleError,
  type Store,
  USAGE_HANDOFF_MS,
  VersionConflictError,
} from "@funky/agent";
import {
  agentConfigs,
  agentConfigVersions,
  pendingInputs,
  sessionEntries,
  sessions,
  skills,
  skillVersions,
  tasks,
  usageEvents,
  workItems,
  type WrappedJson,
} from "./schema";

/** Any drizzle pg database — PGlite and node-postgres instances both fit. */
export type StoreDb = PgAsyncDatabase<PgQueryResultHKT>;
type Tx = Parameters<Parameters<StoreDb["transaction"]>[0]>[0];

export interface PgStoreOptions {
  /** Injected clock; defaults to wall time. All lease math uses it. */
  now?: () => Date;
}

const iso = (d: Date) => d.toISOString();
const wrap = (v: JsonValue | undefined): WrappedJson | null => (v === undefined ? null : { v });
const unwrapped = (w: WrappedJson | null): { metadata?: JsonValue } =>
  w === null ? {} : { metadata: w.v };

type AgentConfigRow = Omit<typeof agentConfigVersions.$inferSelect, "agentConfigId"> & {
  id: string;
  namespace: string;
  createdAt: Date;
  archivedAt: Date | null;
};

const agentConfigColumns = {
  version: agentConfigVersions.version,
  inference: agentConfigVersions.inference,
  systemPrompt: agentConfigVersions.systemPrompt,
  network: agentConfigVersions.network,
  packages: agentConfigVersions.packages,
  credentials: agentConfigVersions.credentials,
  setupCommands: agentConfigVersions.setupCommands,
  resources: agentConfigVersions.resources,
  skills: agentConfigVersions.skills,
  metadata: agentConfigVersions.metadata,
  updatedAt: agentConfigVersions.updatedAt,
  id: agentConfigs.id,
  namespace: agentConfigs.namespace,
  createdAt: agentConfigs.createdAt,
  archivedAt: agentConfigs.archivedAt,
};

const currentAgentVersion = and(
  eq(agentConfigVersions.namespace, agentConfigs.namespace),
  eq(agentConfigVersions.agentConfigId, agentConfigs.id),
  eq(agentConfigVersions.version, agentConfigs.currentVersion),
);

const toAgentConfig = (row: AgentConfigRow): AgentConfig =>
  AgentConfig.parse({
    agentConfigId: row.id,
    inference: row.inference,
    systemPrompt: row.systemPrompt,
    network: row.network,
    packages: row.packages,
    credentials: row.credentials,
    setupCommands: row.setupCommands,
    resources: row.resources,
    skills: row.skills,
    namespace: row.namespace,
    ...unwrapped(row.metadata),
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    // SQL NULL is the absence of an archive, and absence stays absent.
    ...(row.archivedAt === null ? {} : { archivedAt: iso(row.archivedAt) }),
  });

const skillColumns = {
  id: skills.id,
  namespace: skills.namespace,
  name: skills.name,
  createdAt: skills.createdAt,
  version: skillVersions.version,
  description: skillVersions.description,
  archive: skillVersions.archive,
  updatedAt: skillVersions.createdAt,
};

const currentSkillVersion = and(
  eq(skillVersions.namespace, skills.namespace),
  eq(skillVersions.skillId, skills.id),
  eq(skillVersions.version, skills.currentVersion),
);

const toSkill = (row: {
  id: string;
  namespace: string;
  name: string;
  createdAt: Date;
  version: number;
  description: string;
  archive: string;
  updatedAt: Date;
}): Skill =>
  Skill.parse({
    namespace: row.namespace,
    skillId: row.id,
    name: row.name,
    description: row.description,
    archive: row.archive,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  });

const toSession = (row: typeof sessions.$inferSelect): Session =>
  Session.parse({
    sessionId: row.id,
    agentConfigId: row.agentConfigId,
    agentConfigVersion: row.agentConfigVersion,
    skills: row.skills,
    namespace: row.namespace,
    ...(row.sandboxId ? { sandboxId: row.sandboxId } : {}),
    ...unwrapped(row.metadata),
    createdAt: iso(row.createdAt),
    ...(row.archivedAt === null ? {} : { archivedAt: iso(row.archivedAt) }),
  });

const toUsageEvent = (row: typeof usageEvents.$inferSelect): UsageEvent => {
  const ref = { namespace: row.namespace, sessionId: row.sessionId, eventId: row.id };
  if (row.kind === "runtime")
    return UsageEvent.parse({
      ...ref,
      kind: "runtime",
      itemId: row.itemId,
      createdAt: iso(row.createdAt),
      // usage_events_kind_fields keeps a runtime row's finished_at set.
      finishedAt: iso(row.finishedAt!),
      durationMs: row.durationMs,
      resources: { cpuCount: row.cpuCount, memoryMB: row.memoryMB },
    });
  return UsageEvent.parse({
    ...ref,
    kind: "tokens",
    entryId: row.entryId,
    provider: row.provider,
    model: row.model,
    ...(row.apiKeySecret === null ? {} : { apiKeySecret: row.apiKeySecret }),
    usage: row.usage,
    createdAt: iso(row.createdAt),
  });
};

/** A usage event as its row, first due for claimUsage USAGE_HANDOFF_MS
 *  after `committedAt`. */
const usageEventRow = (event: UsageEvent, committedAt: Date): typeof usageEvents.$inferInsert => {
  const common = {
    namespace: event.namespace,
    sessionId: event.sessionId,
    id: event.eventId,
    kind: event.kind,
    createdAt: new Date(event.createdAt),
    nextAttemptAt: new Date(committedAt.getTime() + USAGE_HANDOFF_MS),
  };
  if (event.kind === "runtime")
    return {
      ...common,
      itemId: event.itemId,
      finishedAt: new Date(event.finishedAt),
      durationMs: event.durationMs,
      cpuCount: event.resources.cpuCount,
      memoryMB: event.resources.memoryMB,
    };
  return {
    ...common,
    entryId: event.entryId,
    provider: event.provider,
    model: event.model,
    apiKeySecret: event.apiKeySecret,
    usage: event.usage,
  };
};

/** The full path to a usage event's row — its PK, so writes ride it. */
const usageEventAt = (ref: UsageEventRef): SQL | undefined => {
  const { namespace, sessionId, eventId } = UsageEventRef.parse(ref);
  return and(
    eq(usageEvents.namespace, namespace),
    eq(usageEvents.sessionId, sessionId),
    eq(usageEvents.id, eventId),
  );
};

const toTask = (row: typeof tasks.$inferSelect): Task =>
  Task.parse({
    taskId: row.id,
    namespace: row.namespace,
    agentConfigId: row.agentConfigId,
    agentConfigVersion: row.agentConfigVersion,
    content: row.content,
    ...unwrapped(row.metadata),
    sessionId: row.sessionId,
    createdAt: iso(row.createdAt),
  });

export function createPgStore(db: StoreDb, opts: PgStoreOptions = {}): Store {
  const now = opts.now ?? (() => new Date());

  async function lockSession(tx: Tx, ref: SessionRef): Promise<{ archivedAt: Date | null }> {
    const [row] = await tx
      .select({ archivedAt: sessions.archivedAt })
      .from(sessions)
      .where(and(eq(sessions.id, ref.sessionId), eq(sessions.namespace, ref.namespace)))
      .for("update");
    if (row === undefined) throw new Error(`unknown session: ${ref.sessionId}`);
    return row;
  }

  async function lockUnarchivedSession(tx: Tx, ref: SessionRef): Promise<void> {
    const row = await lockSession(tx, ref);
    if (row.archivedAt !== null) {
      throw ArchivedError.forSession(ref);
    }
  }

  /**
   * Every list's page predicate: everything strictly older than the
   * cursor row in (created_at, id) order — a row-value comparison, so the
   * tie-break is one comparison, not a hand-unrolled OR. The cursor is
   * looked up under the caller's `scope`, which makes a foreign id
   * unknown exactly like a nonexistent one. undefined = start at the
   * newest (and drizzle's and() drops it).
   */
  async function olderThanCursor(
    table: typeof agentConfigs | typeof sessions | typeof skills | typeof tasks,
    scope: SQL,
    after: string | undefined,
  ): Promise<SQL | undefined> {
    if (after === undefined) return undefined;
    const [cursor] = await db
      .select({ createdAt: table.createdAt })
      .from(table)
      .where(and(scope, eq(table.id, after)));
    if (!cursor) throw new Error(`unknown cursor: ${after}`);
    return sql`(${table.createdAt}, ${table.id}) < (${iso(cursor.createdAt)}::timestamptz, ${after})`;
  }

  /** Mint envelopes and append; caller must hold the session lock.
   *  Returns the entries as appended. */
  async function appendEntries(
    tx: Tx,
    ref: SessionRef,
    payloads: Array<Record<string, unknown>>,
  ): Promise<SessionEntry[]> {
    const { namespace, sessionId } = ref;
    const [tail] = await tx
      .select({ max: sql<number>`coalesce(max(${sessionEntries.seq}), -1)` })
      .from(sessionEntries)
      .where(and(eq(sessionEntries.namespace, namespace), eq(sessionEntries.sessionId, sessionId)));
    let seq = Number(tail?.max ?? -1);
    const appended: SessionEntry[] = [];
    for (const payload of payloads) {
      seq += 1;
      const entry = SessionEntry.parse({
        id: randomUUID(),
        seq,
        timestamp: iso(now()),
        ...payload,
      });
      await tx.insert(sessionEntries).values({ namespace, sessionId, seq, entry });
      appended.push(entry);
    }
    return appended;
  }

  /**
   * commitStep's usage half, inside its transaction: a tokens event per
   * appended assistant message that carries usage, in log order, then a
   * runtime event for the item the commit closed — its span, and the
   * size the session's pinned config asks for, DEFAULT_RESOURCES filling
   * in what it leaves out. Each is first due for claimUsage
   * USAGE_HANDOFF_MS after the commit. The provider is the session's
   * pinned one — the message names only its model.
   */
  async function recordUsage(
    tx: Tx,
    ref: SessionRef,
    appended: SessionEntry[],
    closed: { itemId: string; createdAt: Date; finishedAt: Date },
  ): Promise<UsageEvent[]> {
    const { namespace, sessionId } = ref;
    const [pinned] = await tx
      .select({
        inference: agentConfigVersions.inference,
        resources: agentConfigVersions.resources,
      })
      .from(sessions)
      .innerJoin(
        agentConfigVersions,
        and(
          eq(agentConfigVersions.namespace, sessions.namespace),
          eq(agentConfigVersions.agentConfigId, sessions.agentConfigId),
          eq(agentConfigVersions.version, sessions.agentConfigVersion),
        ),
      )
      .where(and(eq(sessions.namespace, namespace), eq(sessions.id, sessionId)));
    if (!pinned) throw new Error(`commitStep: session ${sessionId} has no agent config`);
    const tokens = appended.flatMap((entry) =>
      entry.type === "message" &&
      entry.message.role === "assistant" &&
      entry.message.usage !== undefined
        ? [
            UsageEvent.parse({
              namespace,
              sessionId,
              eventId: randomUUID(),
              kind: "tokens",
              entryId: entry.id,
              provider: pinned.inference.provider,
              model: entry.message.model,
              ...(pinned.inference.apiKeySecret === undefined
                ? {}
                : { apiKeySecret: pinned.inference.apiKeySecret }),
              usage: entry.message.usage,
              createdAt: entry.timestamp,
            }),
          ]
        : [],
    );
    const runtime = UsageEvent.parse({
      namespace,
      sessionId,
      eventId: randomUUID(),
      kind: "runtime",
      itemId: closed.itemId,
      createdAt: iso(closed.createdAt),
      finishedAt: iso(closed.finishedAt),
      durationMs: Math.max(0, closed.finishedAt.getTime() - closed.createdAt.getTime()),
      resources: { ...DEFAULT_RESOURCES, ...pinned.resources },
    });
    const events = [...tokens, runtime];
    await tx
      .insert(usageEvents)
      .values(events.map((event) => usageEventRow(event, closed.finishedAt)));
    return events;
  }

  /**
   * createSession's write, inside the caller's transaction: check the
   * config, pin its version, insert the row. Returns the new id and the
   * pinned version.
   *
   * Ids, namespaces, and version snapshots are immutable and configs are
   * never deleted, so existence and ownership cannot go stale; the FK
   * constraint remains as the backstop. The check is namespace-scoped: a
   * session and its config always share one namespace, and a foreign
   * config is "unknown" — indistinguishable from nonexistent, so nothing
   * leaks.
   *
   * Archive is the one terminal fact that CAN change under this check, so
   * the config row is read FOR SHARE and the lock held through the
   * caller's commit. A concurrent archive waits behind this transaction or
   * is already committed and read here. "New sessions cannot reference an
   * archived config" is therefore structural, not a check/write window.
   */
  async function insertSession(
    tx: Tx,
    req: CreateSessionRequest,
  ): Promise<{ sessionId: string; agentConfigVersion: number }> {
    const { namespace, agentConfigId } = req;
    const requestedAgentVersion =
      req.agentConfigVersion === undefined
        ? currentAgentVersion
        : and(
            eq(agentConfigVersions.namespace, agentConfigs.namespace),
            eq(agentConfigVersions.agentConfigId, agentConfigs.id),
            eq(agentConfigVersions.version, req.agentConfigVersion),
          );
    const [agent] = await tx
      .select({
        version: agentConfigVersions.version,
        skills: agentConfigVersions.skills,
        archivedAt: agentConfigs.archivedAt,
      })
      .from(agentConfigs)
      .innerJoin(agentConfigVersions, requestedAgentVersion)
      .where(and(eq(agentConfigs.id, agentConfigId), eq(agentConfigs.namespace, namespace)))
      .for("share", { of: agentConfigs });
    if (!agent) throw new Error(`unknown agent config: ${agentConfigId}`);
    if (agent.archivedAt !== null) {
      throw ArchivedError.forAgentConfig({ namespace, agentConfigId });
    }
    const sessionId = randomUUID();
    await tx.insert(sessions).values({
      id: sessionId,
      agentConfigId,
      agentConfigVersion: agent.version,
      skills: await settleSkills(tx, namespace, agent.skills),
      namespace,
      metadata: wrap(req.metadata),
      createdAt: now(),
    });
    return { sessionId, agentConfigVersion: agent.version };
  }

  /**
   * Settle a config version's skills for a new session: an entry that
   * names a version keeps it, and one that doesn't takes the skill's
   * latest as of now. The result is what the session stores, so a later
   * upload never changes what the session has.
   *
   * No lock: an upload racing this read lands just before or just after
   * it, and either answer is "the latest when the session was created".
   * Every entry was checked when the config version was written
   * (checkAgentSkills) and a skill is never deleted, so each is found.
   */
  async function settleSkills(
    tx: Tx,
    namespace: string,
    refs: AgentSkills,
  ): Promise<SessionSkills> {
    const following = refs.filter((ref) => ref.version === undefined).map((ref) => ref.skillId);
    const latest = new Map<string, number>();
    if (following.length > 0) {
      const rows = await tx
        .select({ id: skills.id, currentVersion: skills.currentVersion })
        .from(skills)
        .where(and(eq(skills.namespace, namespace), inArray(skills.id, following)));
      for (const row of rows) latest.set(row.id, row.currentVersion);
    }
    return refs.map(({ skillId, version }) => {
      const settled = version ?? latest.get(skillId);
      if (settled === undefined) throw new Error(`skill ${skillId} of an agent config is missing`);
      return { skillId, version: settled };
    });
  }

  /**
   * Check the skills an agent config version is about to name: each is a
   * skill of the config's own namespace, at a version it has, and no two
   * share a name. A foreign skill is unknown, like a nonexistent one.
   *
   * No lock is taken, because nothing checked here can stop being true:
   * a skill is never deleted, its name never changes, and its versions
   * only count up. One query, whatever the number of skills.
   */
  async function checkAgentSkills(tx: Tx, namespace: string, refs: AgentSkills): Promise<void> {
    if (refs.length === 0) return;
    const rows = await tx
      .select({ id: skills.id, name: skills.name, currentVersion: skills.currentVersion })
      .from(skills)
      .where(
        and(
          eq(skills.namespace, namespace),
          inArray(
            skills.id,
            refs.map((ref) => ref.skillId),
          ),
        ),
      );
    const found = new Map(rows.map((row) => [row.id, row]));
    const named = new Map<string, string>();
    for (const { skillId, version } of refs) {
      const skill = found.get(skillId);
      if (skill === undefined) throw new Error(`unknown skill: ${skillId}`);
      // Versions count up from 1 and none is ever removed, so a skill
      // has exactly the versions up to its latest.
      if (version !== undefined && version > skill.currentVersion) {
        throw new Error(`unknown skill: ${skillId} at version ${version}`);
      }
      const holder = named.get(skill.name);
      if (holder !== undefined) throw new DuplicateSkillNameError(skill.name, [holder, skillId]);
      named.set(skill.name, skillId);
    }
  }

  /** Start a run on an idle session: log the message, ready the run's
   *  first inference item. Caller must hold the session lock and have
   *  seen no open item. Returns the item's id. */
  async function startRun(tx: Tx, ref: SessionRef, message: UserMessage): Promise<string> {
    await appendEntries(tx, ref, [{ type: "message", message }]);
    const itemId = randomUUID();
    await tx.insert(workItems).values({
      id: itemId,
      namespace: ref.namespace,
      sessionId: ref.sessionId,
      type: "inference",
      status: "ready",
      createdAt: now(),
    });
    return itemId;
  }

  return {
    async createAgentConfig(req) {
      const parsed = CreateAgentConfigRequest.parse(req);
      const id = randomUUID();
      const timestamp = now();
      const skillRefs = parsed.skills ?? [];
      await db.transaction(async (tx) => {
        await checkAgentSkills(tx, parsed.namespace, skillRefs);
        await tx.insert(agentConfigs).values({
          id,
          namespace: parsed.namespace,
          currentVersion: 1,
          createdAt: timestamp,
        });
        await tx.insert(agentConfigVersions).values({
          namespace: parsed.namespace,
          agentConfigId: id,
          version: 1,
          inference: parsed.inference,
          systemPrompt: parsed.systemPrompt,
          network: parsed.network,
          packages: parsed.packages,
          credentials: parsed.credentials,
          setupCommands: parsed.setupCommands,
          resources: parsed.resources,
          skills: skillRefs,
          metadata: wrap(parsed.metadata),
          updatedAt: timestamp,
        });
      });
      return AgentConfigRef.parse({ namespace: parsed.namespace, agentConfigId: id });
    },

    async getAgentConfig(ref) {
      const version =
        "version" in ref && ref.version !== undefined
          ? AgentConfigVersionRef.parse(ref).version
          : undefined;
      const parsed = AgentConfigRef.parse(ref);
      const requestedVersion =
        version !== undefined
          ? and(
              eq(agentConfigVersions.namespace, agentConfigs.namespace),
              eq(agentConfigVersions.agentConfigId, agentConfigs.id),
              eq(agentConfigVersions.version, version),
            )
          : currentAgentVersion;
      const [row] = await db
        .select(agentConfigColumns)
        .from(agentConfigs)
        .innerJoin(agentConfigVersions, requestedVersion)
        .where(
          and(
            eq(agentConfigs.id, parsed.agentConfigId),
            eq(agentConfigs.namespace, parsed.namespace),
          ),
        );
      return row === undefined ? undefined : toAgentConfig(row);
    },

    async updateAgentConfig(ref, req) {
      const { agentConfigId, namespace } = AgentConfigRef.parse(ref);
      const parsed = UpdateAgentConfigRequest.parse(req);
      const scope = and(eq(agentConfigs.id, agentConfigId), eq(agentConfigs.namespace, namespace));
      const target = and(
        scope,
        parsed.version === undefined ? undefined : eq(agentConfigs.currentVersion, parsed.version),
      );
      // Read-only means exactly this: an archived row matches no mutation.
      // The no-op branch keeps reading from `target` — archiving stops
      // writes, not reads.
      const mutable = and(target, isNull(agentConfigs.archivedAt));
      const hasMutation =
        parsed.inference !== undefined ||
        parsed.systemPrompt !== undefined ||
        parsed.network !== undefined ||
        parsed.packages !== undefined ||
        parsed.credentials !== undefined ||
        parsed.setupCommands !== undefined ||
        parsed.resources !== undefined ||
        parsed.skills !== undefined ||
        parsed.metadata !== undefined;

      return db.transaction(async (tx) => {
        if (hasMutation) {
          // Incrementing the identity's pointer locks this config row. That
          // serializes unconditional writers and provides the optional CAS;
          // the new snapshot is inserted before the transaction commits.
          const [identity] = await tx
            .update(agentConfigs)
            .set({
              currentVersion: sql`${agentConfigs.currentVersion} + 1`,
            })
            .where(mutable)
            .returning({
              id: agentConfigs.id,
              namespace: agentConfigs.namespace,
              nextVersion: agentConfigs.currentVersion,
              createdAt: agentConfigs.createdAt,
            });
          if (identity !== undefined) {
            // After the config is known to be there and writable, so an
            // unknown or archived config answers as one whatever skills
            // the request names. A refusal here undoes the pointer's move.
            if (parsed.skills !== undefined) {
              await checkAgentSkills(tx, identity.namespace, parsed.skills);
            }
            const [previous] = await tx
              .select({
                inference: agentConfigVersions.inference,
                systemPrompt: agentConfigVersions.systemPrompt,
                network: agentConfigVersions.network,
                packages: agentConfigVersions.packages,
                credentials: agentConfigVersions.credentials,
                setupCommands: agentConfigVersions.setupCommands,
                resources: agentConfigVersions.resources,
                skills: agentConfigVersions.skills,
                metadata: agentConfigVersions.metadata,
              })
              .from(agentConfigVersions)
              .where(
                and(
                  eq(agentConfigVersions.namespace, identity.namespace),
                  eq(agentConfigVersions.agentConfigId, identity.id),
                  eq(agentConfigVersions.version, identity.nextVersion - 1),
                ),
              );
            if (previous === undefined) {
              throw new Error(
                `agent config ${identity.id} has no version ${identity.nextVersion - 1}`,
              );
            }

            const version = {
              version: identity.nextVersion,
              inference: parsed.inference ?? previous.inference,
              systemPrompt: parsed.systemPrompt ?? previous.systemPrompt,
              network: parsed.network ?? previous.network,
              packages: parsed.packages ?? previous.packages,
              credentials: parsed.credentials ?? previous.credentials,
              setupCommands: parsed.setupCommands ?? previous.setupCommands,
              resources: parsed.resources ?? previous.resources,
              skills: parsed.skills ?? previous.skills,
              metadata: parsed.metadata === undefined ? previous.metadata : wrap(parsed.metadata),
              updatedAt: now(),
            };
            await tx.insert(agentConfigVersions).values({
              namespace: identity.namespace,
              agentConfigId: identity.id,
              ...version,
            });
            return toAgentConfig({
              id: identity.id,
              namespace: identity.namespace,
              createdAt: identity.createdAt,
              archivedAt: null, // only an unarchived row can match `mutable`
              ...version,
            });
          }
        } else {
          const [row] = await tx
            .select(agentConfigColumns)
            .from(agentConfigs)
            .innerJoin(agentConfigVersions, currentAgentVersion)
            .where(target);
          if (row !== undefined) return toAgentConfig(row);
        }

        // No updated row means unknown/foreign, archived, or a failed version
        // precondition. Resolve under the same namespace so a foreign id never
        // leaks existence.
        const [current] = await tx
          .select({ version: agentConfigs.currentVersion, archivedAt: agentConfigs.archivedAt })
          .from(agentConfigs)
          .where(scope);
        if (current === undefined) return undefined;
        // Archived outranks the version verdict: it is terminal, so
        // "retry with the current version" would be a lie.
        if (current.archivedAt !== null) {
          throw ArchivedError.forAgentConfig({ namespace, agentConfigId });
        }
        if (parsed.version !== undefined) {
          throw new VersionConflictError(parsed.version, current.version);
        }
        throw new Error(`agent config ${agentConfigId} was not updated`);
      });
    },

    async archiveAgentConfig(ref) {
      const { agentConfigId, namespace } = AgentConfigRef.parse(ref);
      const scope = and(eq(agentConfigs.id, agentConfigId), eq(agentConfigs.namespace, namespace));
      return db.transaction(async (tx) => {
        // Idempotent by predicate rather than by read-then-write: only an
        // unarchived row is stamped, so a second archive — or a racing one —
        // keeps the first archivedAt. The state has no exit, so there is
        // nothing else a repeat could mean. This UPDATE is also the row lock
        // createSession's FOR SHARE waits on.
        await tx
          .update(agentConfigs)
          .set({ archivedAt: now() })
          .where(and(scope, isNull(agentConfigs.archivedAt)));
        const [row] = await tx
          .select(agentConfigColumns)
          .from(agentConfigs)
          .innerJoin(agentConfigVersions, currentAgentVersion)
          .where(scope);
        return row === undefined ? undefined : toAgentConfig(row);
      });
    },

    async listAgentConfigs(req) {
      const parsed = ListAgentConfigsRequest.parse(req);
      const scope = eq(agentConfigs.namespace, parsed.namespace);
      const page = await olderThanCursor(agentConfigs, scope, parsed.after);
      const rows = await db
        .select(agentConfigColumns)
        .from(agentConfigs)
        .innerJoin(agentConfigVersions, currentAgentVersion)
        .where(and(scope, page))
        .orderBy(desc(agentConfigs.createdAt), desc(agentConfigs.id))
        .limit(parsed.limit);
      return rows.map(toAgentConfig);
    },

    async createSkill(req) {
      const parsed = CreateSkillRequest.parse(req);
      const id = randomUUID();
      const timestamp = now();
      await db.transaction(async (tx) => {
        await tx.insert(skills).values({
          id,
          namespace: parsed.namespace,
          name: parsed.name,
          currentVersion: 1,
          createdAt: timestamp,
        });
        await tx.insert(skillVersions).values({
          namespace: parsed.namespace,
          skillId: id,
          version: 1,
          description: parsed.description,
          archive: parsed.archive,
          createdAt: timestamp,
        });
      });
      return SkillRef.parse({ namespace: parsed.namespace, skillId: id });
    },

    async getSkill(ref) {
      const version =
        "version" in ref && ref.version !== undefined
          ? SkillVersionRef.parse(ref).version
          : undefined;
      const parsed = SkillRef.parse(ref);
      const requestedVersion =
        version !== undefined
          ? and(
              eq(skillVersions.namespace, skills.namespace),
              eq(skillVersions.skillId, skills.id),
              eq(skillVersions.version, version),
            )
          : currentSkillVersion;
      const [row] = await db
        .select(skillColumns)
        .from(skills)
        .innerJoin(skillVersions, requestedVersion)
        .where(and(eq(skills.id, parsed.skillId), eq(skills.namespace, parsed.namespace)));
      return row === undefined ? undefined : toSkill(row);
    },

    async updateSkill(ref, req) {
      const { namespace, skillId } = SkillRef.parse(ref);
      const parsed = UpdateSkillRequest.parse(req);
      return db.transaction(async (tx) => {
        // Moving the identity's pointer locks the skill's row, so
        // concurrent uploads take their numbers one after another; the
        // snapshot is inserted before the transaction commits.
        const [identity] = await tx
          .update(skills)
          .set({ currentVersion: sql`${skills.currentVersion} + 1` })
          .where(and(eq(skills.id, skillId), eq(skills.namespace, namespace)))
          .returning({
            id: skills.id,
            namespace: skills.namespace,
            name: skills.name,
            createdAt: skills.createdAt,
            version: skills.currentVersion,
          });
        if (identity === undefined) return undefined;
        const updatedAt = now();
        await tx.insert(skillVersions).values({
          namespace: identity.namespace,
          skillId: identity.id,
          version: identity.version,
          description: parsed.description,
          archive: parsed.archive,
          createdAt: updatedAt,
        });
        return toSkill({
          ...identity,
          description: parsed.description,
          archive: parsed.archive,
          updatedAt,
        });
      });
    },

    async listSkills(req) {
      const parsed = ListSkillsRequest.parse(req);
      const scope = eq(skills.namespace, parsed.namespace);
      const page = await olderThanCursor(skills, scope, parsed.after);
      const rows = await db
        .select(skillColumns)
        .from(skills)
        .innerJoin(skillVersions, currentSkillVersion)
        .where(and(scope, page))
        .orderBy(desc(skills.createdAt), desc(skills.id))
        .limit(parsed.limit);
      return rows.map(toSkill);
    },

    async createSession(req) {
      const parsed = CreateSessionRequest.parse(req);
      const { sessionId } = await db.transaction((tx) => insertSession(tx, parsed));
      return SessionRef.parse({ namespace: parsed.namespace, sessionId });
    },

    async getSession(ref) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      const [row] = await db
        .select()
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), eq(sessions.namespace, namespace)));
      return row === undefined ? undefined : toSession(row);
    },

    async archiveSession(ref) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      const scope = and(eq(sessions.id, sessionId), eq(sessions.namespace, namespace));
      return db.transaction(async (tx) => {
        // Every transition that creates or resolves the one open item holds
        // this same row lock. Archive therefore observes one committed state:
        // idle and archivable, or running and refused — never a check/write
        // window in which intake can start a run behind it.
        const [current] = await tx.select().from(sessions).where(scope).for("update");
        if (current === undefined) return undefined;
        if (current.archivedAt !== null) return toSession(current);

        const [open] = await tx
          .select({ id: workItems.id })
          .from(workItems)
          .where(
            and(
              eq(workItems.namespace, namespace),
              eq(workItems.sessionId, sessionId),
              ne(workItems.status, "done"),
            ),
          )
          .limit(1);
        if (open !== undefined) throw new SessionNotIdleError({ namespace, sessionId });

        // A cancelled run parks its pending inputs for the next intake, and
        // archive guarantees there is no next one. Flush them into the log —
        // end_run's append-and-delete without the chained item — so a message
        // the api already accepted becomes history instead of a row nothing
        // can ever read. The session lock appendEntries requires is held.
        const parked = await tx
          .select()
          .from(pendingInputs)
          .where(
            and(eq(pendingInputs.namespace, namespace), eq(pendingInputs.sessionId, sessionId)),
          )
          .orderBy(asc(pendingInputs.ord));
        if (parked.length > 0) {
          await appendEntries(
            tx,
            { namespace, sessionId },
            parked.map((p) => ({ type: "message", message: p.message })),
          );
          await tx
            .delete(pendingInputs)
            .where(
              and(eq(pendingInputs.namespace, namespace), eq(pendingInputs.sessionId, sessionId)),
            );
        }

        const [archived] = await tx
          .update(sessions)
          .set({ archivedAt: now() })
          .where(and(scope, isNull(sessions.archivedAt)))
          .returning();
        if (archived === undefined) {
          throw new Error(`session ${sessionId} was not archived`);
        }
        return toSession(archived);
      });
    },

    async bindSandbox(ref, sandboxId, previous) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      const scope = and(eq(sessions.id, sessionId), eq(sessions.namespace, namespace));
      // The CAS: one UPDATE guarded by the expected current value — at
      // most one writer ever matches, whatever the interleaving.
      const expected =
        previous === undefined ? isNull(sessions.sandboxId) : eq(sessions.sandboxId, previous);
      const [bound] = await db
        .update(sessions)
        .set({ sandboxId })
        .where(and(scope, isNull(sessions.archivedAt), expected))
        .returning({ sandboxId: sessions.sandboxId });
      if (bound?.sandboxId) return bound.sandboxId;
      const [row] = await db
        .select({ sandboxId: sessions.sandboxId, archivedAt: sessions.archivedAt })
        .from(sessions)
        .where(scope);
      if (row === undefined) throw new Error(`unknown session: ${sessionId}`);
      if (row.archivedAt !== null) throw ArchivedError.forSession({ namespace, sessionId });
      if (!row.sandboxId) throw new Error(`unknown session: ${sessionId}`);
      return row.sandboxId;
    },

    async listSessions(req) {
      const parsed = ListSessionsRequest.parse(req);
      const scope = eq(sessions.namespace, parsed.namespace);
      const page = await olderThanCursor(sessions, scope, parsed.after);
      const rows = await db
        .select()
        .from(sessions)
        .where(
          and(
            scope,
            parsed.includeArchived === true ? undefined : isNull(sessions.archivedAt),
            page,
          ),
        )
        .orderBy(desc(sessions.createdAt), desc(sessions.id))
        .limit(parsed.limit);
      return rows.map(toSession);
    },

    async countActiveSessions(req) {
      const { namespace, exclude } = CountActiveSessionsRequest.parse(req);
      // One open item per session at most (work_items_one_open_per_session),
      // so the open items ARE the active sessions and counting them needs
      // no DISTINCT and no join. That index is the whole read: partial on
      // this predicate and led by namespace, it holds one entry per
      // active session and none of the done majority.
      const [row] = await db
        .select({ count: sql<number>`count(*)`.mapWith(Number) })
        .from(workItems)
        .where(
          and(
            eq(workItems.namespace, namespace),
            ne(workItems.status, "done"),
            exclude === undefined ? undefined : ne(workItems.sessionId, exclude),
          ),
        );
      return row!.count;
    },

    async createTask(req) {
      const parsed = CreateTaskRequest.parse(req);
      const { namespace } = parsed;
      const taskId = randomUUID();
      await db.transaction(async (tx) => {
        // The session takes the task's pin and none of its metadata: the
        // metadata describes the task. The row is new and uncommitted, so
        // this transaction holds the session lock startRun asks for, and
        // a new session has no open item.
        const { sessionId, agentConfigVersion } = await insertSession(tx, {
          namespace,
          agentConfigId: parsed.agentConfigId,
          agentConfigVersion: parsed.agentConfigVersion,
        });
        await startRun(tx, { namespace, sessionId }, { role: "user", content: parsed.content });
        await tx.insert(tasks).values({
          namespace,
          id: taskId,
          agentConfigId: parsed.agentConfigId,
          agentConfigVersion,
          content: parsed.content,
          metadata: wrap(parsed.metadata),
          sessionId,
          createdAt: now(),
        });
      });
      return TaskRef.parse({ namespace, taskId });
    },

    async getTask(ref) {
      const { namespace, taskId } = TaskRef.parse(ref);
      const [row] = await db
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.namespace, namespace)));
      return row === undefined ? undefined : toTask(row);
    },

    async listTasks(req) {
      const parsed = ListTasksRequest.parse(req);
      const scope = eq(tasks.namespace, parsed.namespace);
      const page = await olderThanCursor(tasks, scope, parsed.after);
      const rows = await db
        .select()
        .from(tasks)
        .where(and(scope, page))
        .orderBy(desc(tasks.createdAt), desc(tasks.id))
        .limit(parsed.limit);
      return rows.map(toTask);
    },

    async readEntries(ref, after) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      // A foreign ref reads exactly like an unknown session: empty.
      const rows = await db
        .select({ entry: sessionEntries.entry })
        .from(sessionEntries)
        .where(
          and(
            eq(sessionEntries.namespace, namespace),
            eq(sessionEntries.sessionId, sessionId),
            after === undefined ? undefined : gt(sessionEntries.seq, after),
          ),
        )
        .orderBy(asc(sessionEntries.seq));
      return rows.map((r) => SessionEntry.parse(r.entry));
    },

    async readUsage(ref) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      const { entry } = sessionEntries;
      // Filtered and projected in SQL: only assistant rows match, and
      // only their id and usage cross the wire.
      const rows = await db
        .select({
          entryId: sql<string>`${entry}->>'id'`,
          usage: sql<unknown>`${entry}->'message'->'usage'`,
        })
        .from(sessionEntries)
        .where(
          and(
            eq(sessionEntries.namespace, namespace),
            eq(sessionEntries.sessionId, sessionId),
            sql`${entry}->>'type' = 'message'`,
            sql`${entry}->'message'->>'role' = 'assistant'`,
            sql`${entry}->'message'->'usage' IS NOT NULL`,
          ),
        )
        .orderBy(asc(sessionEntries.seq));
      return rows.map((r) => EntryUsage.parse(r));
    },

    async readUsageSummary(ref) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      const usage = sql`${sessionEntries.entry}->'message'->'usage'`;
      const total = (field: string) =>
        sql<number>`coalesce(sum((${usage}->>${field})::numeric), 0)`.mapWith(Number);
      // A run's items meet end to end (commitStep), so its span is the
      // sum of theirs, and the gaps between runs fall outside every
      // item. The open item counts up to now. An item closed before
      // finished_at existed reads as NULL and adds nothing. Each span is
      // held at zero or more: an item's two ends can be stamped by
      // different hosts (the api's intake, a worker's commit, our read),
      // and a step shorter than their clock skew would otherwise subtract.
      const end = sql`case when ${workItems.status} = 'done' then ${workItems.finishedAt} else ${iso(now())}::timestamptz end`;
      const span = sql`greatest(${end} - ${workItems.createdAt}, interval '0')`;
      const [[tokens], [runtime]] = await Promise.all([
        db
          .select({
            input: total("input"),
            output: total("output"),
            cacheRead: total("cacheRead"),
            cacheWrite: total("cacheWrite"),
          })
          .from(sessionEntries)
          .where(
            and(
              eq(sessionEntries.namespace, namespace),
              eq(sessionEntries.sessionId, sessionId),
              sql`${sessionEntries.entry}->>'type' = 'message'`,
              sql`${sessionEntries.entry}->'message'->>'role' = 'assistant'`,
            ),
          ),
        db
          .select({
            seconds: sql<number>`coalesce(sum(extract(epoch from ${span})), 0)`.mapWith(Number),
          })
          .from(workItems)
          .where(and(eq(workItems.namespace, namespace), eq(workItems.sessionId, sessionId))),
      ]);
      return UsageSummary.parse({ tokens, runtimeSeconds: runtime!.seconds });
    },

    async listItems(ref) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      const rows = await db
        .select()
        .from(workItems)
        .where(and(eq(workItems.sessionId, sessionId), eq(workItems.namespace, namespace)))
        .orderBy(asc(workItems.createdAt));
      return rows.map((r) =>
        WorkItem.parse({
          namespace: r.namespace,
          sessionId: r.sessionId,
          itemId: r.id,
          type: r.type,
          status: r.status,
          attempt: r.attempt,
        }),
      );
    },

    async pendingInputs(ref) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      // A foreign ref reads exactly like an unknown session: empty.
      const rows = await db
        .select({
          id: pendingInputs.id,
          sessionId: pendingInputs.sessionId,
          message: pendingInputs.message,
          arrivedAt: pendingInputs.arrivedAt,
        })
        .from(pendingInputs)
        .where(and(eq(pendingInputs.namespace, namespace), eq(pendingInputs.sessionId, sessionId)))
        .orderBy(asc(pendingInputs.ord));
      return rows.map((r) =>
        PendingInput.parse({
          id: r.id,
          sessionId: r.sessionId,
          message: r.message,
          arrivedAt: iso(r.arrivedAt),
        }),
      );
    },

    async claimItem(req) {
      return db.transaction(async (tx) => {
        const t = now();
        // "Expired" iff leaseExpiresAt <= now. The leading conjunct is
        // redundant with the OR, but it matches the partial claim-scan
        // index's predicate verbatim, so the planner's proof that the
        // index applies is trivial rather than inferred.
        const claimable = and(
          ne(workItems.status, "done"),
          or(
            eq(workItems.status, "ready"),
            and(eq(workItems.status, "leased"), lte(workItems.leaseExpiresAt, t)),
          ),
        );
        const scope =
          req.session === undefined
            ? undefined
            : and(
                eq(workItems.sessionId, SessionRef.parse(req.session).sessionId),
                eq(workItems.namespace, req.session.namespace),
              );
        const [candidate] = await tx
          .select({
            id: workItems.id,
            namespace: workItems.namespace,
            sessionId: workItems.sessionId,
            type: workItems.type,
            attempt: workItems.attempt,
          })
          .from(workItems)
          .where(and(claimable, scope))
          .orderBy(asc(workItems.createdAt))
          .limit(1)
          .for("update", { skipLocked: true });
        if (!candidate) return undefined;
        const token = randomUUID(); // fresh per claim — never re-issued
        // The row is locked, so read-and-increment cannot race.
        const attempt = candidate.attempt + 1;
        await tx
          .update(workItems)
          .set({
            status: "leased",
            leaseToken: token,
            leaseMs: req.leaseMs,
            leaseExpiresAt: new Date(t.getTime() + req.leaseMs),
            attempt,
          })
          .where(
            // The full path, so the write rides the PK — the bare id has
            // no index of its own under the composite key.
            and(
              eq(workItems.namespace, candidate.namespace),
              eq(workItems.sessionId, candidate.sessionId),
              eq(workItems.id, candidate.id),
            ),
          );
        return {
          item: WorkItem.parse({
            namespace: candidate.namespace,
            sessionId: candidate.sessionId,
            itemId: candidate.id,
            type: candidate.type,
            status: "leased",
            attempt,
          }),
          token,
        };
      });
    },

    async heartbeat(ref, token) {
      const { namespace, sessionId, itemId } = WorkItemRef.parse(ref);
      const t = now();
      const rows = await db
        .update(workItems)
        .set({
          leaseExpiresAt: sql`${iso(t)}::timestamptz + ${workItems.leaseMs} * interval '1 millisecond'`,
        })
        .where(
          and(
            // The full path is the address: a mismatched parent or a
            // foreign namespace misses exactly like an unknown item.
            eq(workItems.id, itemId),
            eq(workItems.sessionId, sessionId),
            eq(workItems.namespace, namespace),
            eq(workItems.leaseToken, token),
            eq(workItems.status, "leased"),
            gt(workItems.leaseExpiresAt, t), // expired = lost, even if unclaimed
          ),
        )
        .returning({ id: workItems.id });
      return rows.length > 0;
    },

    async releaseItem(ref, token) {
      const { namespace, sessionId, itemId } = WorkItemRef.parse(ref);
      const t = now();
      // The heartbeat's fenced write with the opposite SET: the expiry
      // moves to now instead of forward, and the credential is revoked.
      // "Expired" has one spelling (leaseExpiresAt <= now), so the claim
      // scan and the commit fence read the release without a new state.
      // The revocation is for a heartbeat already in flight: it took its
      // timestamp before this write, so the new expiry still reads as
      // live to it, and only the token can keep it from extending what
      // was just released.
      const rows = await db
        .update(workItems)
        .set({ leaseExpiresAt: t, leaseToken: null })
        .where(
          and(
            eq(workItems.id, itemId),
            eq(workItems.sessionId, sessionId),
            eq(workItems.namespace, namespace),
            eq(workItems.leaseToken, token),
            eq(workItems.status, "leased"),
            gt(workItems.leaseExpiresAt, t), // already expired = nothing to release
          ),
        )
        .returning({ id: workItems.id });
      return rows.length > 0;
    },

    async requestCancel(ref) {
      const parsed = SessionRef.parse(ref);
      await db.transaction(async (tx) => {
        await lockUnarchivedSession(tx, parsed);
        await appendEntries(tx, parsed, [{ type: "control", control: "cancel" }]);
      });
    },

    async intake(ref, message) {
      const { namespace, sessionId } = SessionRef.parse(ref);
      const msg = UserMessage.parse(message);
      return db.transaction(async (tx) => {
        await lockUnarchivedSession(tx, { namespace, sessionId }); // the race referee
        const open = await tx
          .select({ id: workItems.id })
          .from(workItems)
          .where(
            and(
              eq(workItems.namespace, namespace),
              eq(workItems.sessionId, sessionId),
              ne(workItems.status, "done"),
            ),
          )
          .limit(1);
        if (open.length > 0) {
          const inputId = randomUUID();
          await tx
            .insert(pendingInputs)
            .values({ namespace, sessionId, id: inputId, message: msg, arrivedAt: now() });
          return IntakeResult.parse({ kind: "queued", inputId });
        }
        const itemId = await startRun(tx, { namespace, sessionId }, msg);
        return IntakeResult.parse({ kind: "started", itemId });
      });
    },

    async commitStep(req: CommitStepRequest): Promise<CommitStepResult> {
      const { namespace, sessionId, itemId } = WorkItemRef.parse(req.itemRef);
      const messages = req.append.map((m) => AgentMessage.parse(m));
      return db.transaction(async (tx): Promise<CommitStepResult> => {
        const [item] = await tx
          .select()
          .from(workItems)
          .where(
            // The full path is the address: a mismatched parent session or
            // a foreign namespace is unknown, exactly like a missing row.
            and(
              eq(workItems.id, itemId),
              eq(workItems.sessionId, sessionId),
              eq(workItems.namespace, namespace),
            ),
          )
          .for("update");
        if (!item) throw new Error(`commitStep: unknown item ${itemId}`);
        if (item.status === "done") {
          if (item.leaseToken !== req.token)
            throw new FencedError(
              `commitStep: fenced — ${itemId} was finished under another claim`,
            );
          // Idempotent re-commit (crash-after-commit recovery): the first
          // commit's next item may be done by now, so idle is read, not
          // derived.
          const [open] = await tx
            .select({ id: workItems.id })
            .from(workItems)
            .where(
              and(
                eq(workItems.namespace, namespace),
                eq(workItems.sessionId, sessionId),
                ne(workItems.status, "done"),
              ),
            )
            .limit(1);
          // The first commit recorded this step's usage; nothing new here.
          return { idle: open === undefined, usage: [] };
        }
        if (item.status !== "leased" || item.leaseToken !== req.token)
          throw new FencedError(`commitStep: fenced — stale token for ${itemId}`);
        if (item.leaseExpiresAt === null || item.leaseExpiresAt.getTime() <= now().getTime())
          throw new FencedError(`commitStep: fenced — ${itemId}'s lease expired before commit`);
        await lockSession(tx, { namespace, sessionId });
        const appended = await appendEntries(
          tx,
          { namespace, sessionId },
          messages.map((m) => ({ type: "message", message: m })),
        );
        if (req.consumeInputs !== undefined && req.consumeInputs.length > 0) {
          const drained = await tx
            .delete(pendingInputs)
            .where(
              and(
                eq(pendingInputs.namespace, namespace),
                eq(pendingInputs.sessionId, sessionId),
                inArray(pendingInputs.id, req.consumeInputs),
              ),
            )
            .returning({ id: pendingInputs.id });
          if (drained.length !== req.consumeInputs.length)
            throw new Error("commitStep: consumeInputs names an unknown or already-consumed input");
        }
        // One instant closes this item and opens whatever follows it, so
        // a run's items meet end to end, with no gap or overlap.
        const at = now();
        await tx
          .update(workItems)
          .set({ status: "done", finishedAt: at })
          .where(
            and(
              eq(workItems.namespace, item.namespace),
              eq(workItems.sessionId, item.sessionId),
              eq(workItems.id, item.id),
            ),
          );
        const usage = await recordUsage(tx, { namespace, sessionId }, appended, {
          itemId: item.id,
          createdAt: item.createdAt,
          finishedAt: at,
        });
        if (req.next.kind !== "end_run") {
          await tx.insert(workItems).values({
            id: randomUUID(),
            namespace: item.namespace,
            sessionId: item.sessionId,
            type: req.next.kind,
            status: "ready",
            createdAt: at,
          });
          return { idle: false, usage };
        }
        // end_run: the run's end is the atomic NON-creation of a next item.
        // Pending inputs auto-chain a new run in this same transaction —
        // except after a cancel, which parks them for the next intake.
        if (req.next.status === "cancelled") return { idle: true, usage };
        const parked = await tx
          .select()
          .from(pendingInputs)
          .where(
            and(eq(pendingInputs.namespace, namespace), eq(pendingInputs.sessionId, sessionId)),
          )
          .orderBy(asc(pendingInputs.ord));
        if (parked.length === 0) return { idle: true, usage };
        await appendEntries(
          tx,
          { namespace, sessionId },
          parked.map((p) => ({ type: "message", message: p.message })),
        );
        await tx.delete(pendingInputs).where(
          and(
            eq(pendingInputs.namespace, namespace),
            eq(pendingInputs.sessionId, sessionId),
            inArray(
              pendingInputs.id,
              parked.map((p) => p.id),
            ),
          ),
        );
        await tx.insert(workItems).values({
          id: randomUUID(),
          namespace: item.namespace,
          sessionId: item.sessionId,
          type: "inference",
          status: "ready",
          createdAt: at,
        });
        return { idle: false, usage };
      });
    },

    async claimUsage(req) {
      return db.transaction(async (tx) => {
        const t = now();
        // The leading conjunct is the delivery-scan index's predicate
        // verbatim, as claimItem repeats the claim scan's.
        const due = await tx
          .select()
          .from(usageEvents)
          .where(and(isNull(usageEvents.deliveredAt), lte(usageEvents.nextAttemptAt, t)))
          .orderBy(asc(usageEvents.nextAttemptAt))
          .limit(req.limit)
          .for("update", { skipLocked: true });
        if (due.length === 0) return [];
        // The rows are locked: the lease lands before anyone else can
        // see them due.
        await tx
          .update(usageEvents)
          .set({ nextAttemptAt: new Date(t.getTime() + req.leaseMs) })
          .where(
            sql`(${usageEvents.namespace}, ${usageEvents.sessionId}, ${usageEvents.id}) in (${sql.join(
              due.map((row) => sql`(${row.namespace}, ${row.sessionId}, ${row.id})`),
              sql`, `,
            )})`,
          );
        return due.map((row) => ({ event: toUsageEvent(row), attempts: row.attempts }));
      });
    },

    async markUsageDelivered(ref) {
      await db
        .update(usageEvents)
        .set({ deliveredAt: now() })
        .where(and(usageEventAt(ref), isNull(usageEvents.deliveredAt)));
    },

    async deferUsage(ref, retryAt) {
      await db
        .update(usageEvents)
        .set({ attempts: sql`${usageEvents.attempts} + 1`, nextAttemptAt: retryAt })
        .where(and(usageEventAt(ref), isNull(usageEvents.deliveredAt)));
    },
  };
}
