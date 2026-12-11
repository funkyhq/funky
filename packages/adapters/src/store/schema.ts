// The pg adapter's physical shape. Drizzle types never leave this package:
// `core` types are the only currency crossing the Store port.
//
// A change here ships with a new migration beside the init, never an edit
// to a shipped one (migrations/README.md).
//
// Two conventions the domain contract imposes on the SQL:
// - Absence vs JSON null: `metadata` columns store the wrapped form
//   `{ v: <JsonValue> }`; SQL NULL means the caller stored nothing. The
//   wrapper exists because drivers parse jsonb 'null' and SQL NULL to the
//   same JS null — without it, "no metadata" and "metadata: null" would
//   collapse into one spelling on read.
// - Envelope truth lives in the row's domain form: `session_entries.entry`
//   is the full SessionEntry (id, seq, timestamp, payload); the bare `seq`
//   column exists only for the primary key and ordered reads.

import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  AgentSkills,
  SessionSkills,
  Credentials,
  InferenceConfig,
  JsonValue,
  NetworkPolicy,
  Packages,
  SessionEntry,
  Resources,
  SetupCommands,
  Usage,
  UserMessage,
} from "@funky/core";

/** SQL NULL = absent; `{ v }` = present (v may be JSON null). */
export type WrappedJson = { v: JsonValue };

// Every table carries namespace and is keyed by its full path, namespace
// leading — point reads arrive ref-scoped, and namespace is the key the
// future PARTITION BY needs on every table. Children copy it from their
// parent, made structural by composite FKs; no bare-id UNIQUE exists
// anywhere (see migration.sql).
export const agentConfigs = pgTable(
  "agent_configs",
  {
    // The tenancy boundary (core/store.ts); the caller supplies it on
    // every create — no SQL DEFAULT, no adapter resolution.
    namespace: text("namespace").notNull(),
    id: text("id").notNull(),
    // Pointer to the latest immutable snapshot.
    currentVersion: integer("current_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // The terminal state, set once: null = active. Archiving lives on the
    // identity, not on a version — it retires the config, not a snapshot.
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.namespace, t.id] })],
);

// Immutable snapshots of every agent config version. The PK is the
// AgentConfigVersionRef verbatim.
export const agentConfigVersions = pgTable(
  "agent_config_versions",
  {
    namespace: text("namespace").notNull(),
    agentConfigId: text("agent_config_id").notNull(),
    version: integer("version").notNull(),
    inference: jsonb("inference").$type<InferenceConfig>().notNull(),
    systemPrompt: text("system_prompt").notNull(),
    // Required at create and carried forward by every update.
    network: jsonb("network").$type<NetworkPolicy>().notNull(),
    packages: jsonb("packages").$type<Packages>().notNull(),
    credentials: jsonb("credentials").$type<Credentials>().notNull(),
    setupCommands: jsonb("setup_commands").$type<SetupCommands>().notNull(),
    resources: jsonb("resources").$type<Resources>().notNull(),
    // The skills this version uses (core AgentSkills): [] for none. Not
    // foreign keys: the store checks each one when the version is
    // written, and a skill is never deleted.
    skills: jsonb("skills").$type<AgentSkills>().notNull(),
    metadata: jsonb("metadata").$type<WrappedJson>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.agentConfigId, t.version] }),
    foreignKey({
      columns: [t.namespace, t.agentConfigId],
      foreignColumns: [agentConfigs.namespace, agentConfigs.id],
    }),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    namespace: text("namespace").notNull(),
    id: text("id").notNull(),
    agentConfigId: text("agent_config_id").notNull(),
    // Resolved from the agent's latest version at session creation. The
    // composite FK below makes every session's behavior and sandbox
    // snapshot durable.
    agentConfigVersion: integer("agent_config_version").notNull(),
    // The pinned config version's skills, each settled to one version
    // when the session was created (core SessionSkills): [] for none.
    skills: jsonb("skills").$type<SessionSkills>().notNull(),
    // The session's one workspace; null until bindSandbox registers it.
    sandboxId: text("sandbox_id"),
    metadata: jsonb("metadata").$type<WrappedJson>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // Terminal, permanent lifecycle mark. Archived sessions keep their
    // history but reject every new client-side mutation.
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.id] }),
    // Same-namespace, structural: the pinned version must live in the
    // session's own namespace.
    foreignKey({
      columns: [t.namespace, t.agentConfigId, t.agentConfigVersion],
      foreignColumns: [
        agentConfigVersions.namespace,
        agentConfigVersions.agentConfigId,
        agentConfigVersions.version,
      ],
    }),
    // The list scan's index (pg.ts listSessions). The PK's second column
    // is a random id, so it cannot order by time: without this, a page
    // reads and sorts the namespace's whole history to return one
    // screenful and the keyset cursor buys nothing. Sessions is the one
    // listed table that grows without bound — the configs beside it are
    // a small fixed set, which is why only this one carries the index.
    // Ascending by choice: a leading equality on namespace lets the
    // newest-first order walk it backwards, so one index serves both.
    index("sessions_list_scan").on(t.namespace, t.createdAt, t.id),
    // The default list omits archived rows; this partial twin keeps that
    // scan bounded once archived history dominates the table.
    index("sessions_unarchived_list_scan")
      .on(t.namespace, t.createdAt, t.id)
      .where(sql`${t.archivedAt} is null`),
  ],
);

// A skill's identity: its name, and a pointer to its latest version.
// What a version says lives in skill_versions; the files live outside
// the database, behind the SkillArchives port.
export const skills = pgTable(
  "skills",
  {
    namespace: text("namespace").notNull(),
    id: text("id").notNull(),
    // The skill's, not a version's: no update moves it. Not unique —
    // the id is the skill's identity.
    name: text("name").notNull(),
    // Pointer to the latest immutable snapshot.
    currentVersion: integer("current_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.namespace, t.id] })],
);

// Immutable snapshots of every skill version. The PK is the
// SkillVersionRef verbatim.
export const skillVersions = pgTable(
  "skill_versions",
  {
    namespace: text("namespace").notNull(),
    skillId: text("skill_id").notNull(),
    version: integer("version").notNull(),
    description: text("description").notNull(),
    // The SHA-256 the version's files are filed under (core
    // SkillArchiveDigest). Not a foreign key: the archive is a file.
    archive: text("archive").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.skillId, t.version] }),
    foreignKey({
      columns: [t.namespace, t.skillId],
      foreignColumns: [skills.namespace, skills.id],
    }),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    namespace: text("namespace").notNull(),
    id: text("id").notNull(),
    agentConfigId: text("agent_config_id").notNull(),
    // Pinned when the task is created; its session pins the same version.
    agentConfigVersion: integer("agent_config_version").notNull(),
    // The first message's content, kept on the task as well as logged.
    content: jsonb("content").$type<UserMessage["content"]>().notNull(),
    metadata: jsonb("metadata").$type<WrappedJson>(),
    // The session the task started. Never null today: a task starts in
    // the transaction that creates it.
    sessionId: text("session_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.id] }),
    foreignKey({
      columns: [t.namespace, t.agentConfigId, t.agentConfigVersion],
      foreignColumns: [
        agentConfigVersions.namespace,
        agentConfigVersions.agentConfigId,
        agentConfigVersions.version,
      ],
    }),
    foreignKey({
      columns: [t.namespace, t.sessionId],
      foreignColumns: [sessions.namespace, sessions.id],
    }),
    // The list scan's index (pg.ts listTasks), for the reason sessions
    // carry theirs: the PK's random id cannot order by time, and tasks
    // grow without bound.
    index("tasks_list_scan").on(t.namespace, t.createdAt, t.id),
  ],
);

export const sessionEntries = pgTable(
  "session_entries",
  {
    namespace: text("namespace").notNull(),
    sessionId: text("session_id").notNull(),
    seq: integer("seq").notNull(),
    entry: jsonb("entry").$type<SessionEntry>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.sessionId, t.seq] }),
    foreignKey({
      columns: [t.namespace, t.sessionId],
      foreignColumns: [sessions.namespace, sessions.id],
    }),
  ],
);

export const workItems = pgTable(
  "work_items",
  {
    // Copied from the session at mint (core/store.ts): the claim is the
    // one read that starts from nothing, so the claimed row itself must
    // hand the driver the scope its later refs carry. The composite FK
    // below makes the copy structural — it can never diverge.
    namespace: text("namespace").notNull(),
    sessionId: text("session_id").notNull(),
    id: text("id").notNull(),
    type: text("type").notNull(), // ItemType
    status: text("status").notNull(), // ItemStatus
    // Lease bookkeeping — adapter internals, not port vocabulary.
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    leaseMs: integer("lease_ms"),
    // Times claimed; the driver's at-most-once guard for tool side
    // effects keys on attempt > 1.
    attempt: integer("attempt").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // When commitStep closed the item: null while it is open. The next
    // item of its run opens at the same instant, so a run spans its first
    // item's createdAt to its last item's finishedAt.
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.sessionId, t.id] }),
    foreignKey({
      columns: [t.namespace, t.sessionId],
      foreignColumns: [sessions.namespace, sessions.id],
    }),
    // The one-open-item invariant, enforced declaratively: at most one
    // non-done item per session. This index IS "busy". Carries the
    // partition key like every unique index here.
    uniqueIndex("work_items_one_open_per_session")
      .on(t.namespace, t.sessionId)
      .where(sql`${t.status} <> 'done'`),
    // Partial: only live rows, in arrival order — the claim poll is one
    // ordered walk, and the unbounded done majority never enters. The
    // claim query repeats the predicate verbatim (see pg.ts claimItem).
    // Deliberately namespace-free: the claim scan is cross-tenant.
    index("work_items_claim_scan")
      .on(t.createdAt)
      .where(sql`${t.status} <> 'done'`),
  ],
);

export const pendingInputs = pgTable(
  "pending_inputs",
  {
    namespace: text("namespace").notNull(),
    sessionId: text("session_id").notNull(),
    // The port-level name — what consumeInputs targets. In the PK, so an
    // input id is unique within its session by construction.
    id: text("id").notNull(),
    // Drain order — arrival order even under equal timestamps. A global
    // bigserial, gappy and never per-session dense (seq is the
    // hand-minted dense one): plumbing, not contract. Reads scan the PK
    // prefix and order by it.
    ord: bigserial("ord", { mode: "number" }),
    message: jsonb("message").$type<UserMessage>().notNull(),
    arrivedAt: timestamp("arrived_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.sessionId, t.id] }),
    foreignKey({
      columns: [t.namespace, t.sessionId],
      foreignColumns: [sessions.namespace, sessions.id],
    }),
  ],
);

// The usage webhook's outbox, and the ledger of what was reported: one
// row per committed assistant message that carries usage ("tokens") and
// one per work item a commit closes ("runtime"), written by commitStep
// in the commit's transaction (see the migrations).
export const usageEvents = pgTable(
  "usage_events",
  {
    namespace: text("namespace").notNull(),
    sessionId: text("session_id").notNull(),
    id: text("id").notNull(),
    kind: text("kind").$type<"tokens" | "runtime">().notNull(),
    // "tokens" only.
    entryId: text("entry_id"),
    provider: text("provider"),
    model: text("model"),
    // The namespace's key the call was made with, by name; NULL = the
    // worker's key.
    apiKeySecret: text("api_key_secret"),
    usage: jsonb("usage").$type<Usage>(),
    // A tokens event's entry timestamp; a runtime event's item start.
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    // "runtime" only.
    itemId: text("item_id"),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    durationMs: bigint("duration_ms", { mode: "number" }),
    cpuCount: integer("cpu_count"),
    memoryMB: integer("memory_mb"),
    // Delivery bookkeeping — adapter internals, not port vocabulary.
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.namespace, t.sessionId, t.id] }),
    foreignKey({
      columns: [t.namespace, t.sessionId],
      foreignColumns: [sessions.namespace, sessions.id],
    }),
    foreignKey({
      name: "usage_events_item_fk",
      columns: [t.namespace, t.sessionId, t.itemId],
      foreignColumns: [workItems.namespace, workItems.sessionId, workItems.id],
    }),
    check(
      "usage_events_kind_fields",
      sql`(${t.kind} = 'tokens' and ${t.entryId} is not null and ${t.provider} is not null and ${t.model} is not null and ${t.usage} is not null) or (${t.kind} = 'runtime' and ${t.itemId} is not null and ${t.finishedAt} is not null and ${t.durationMs} is not null and ${t.cpuCount} is not null and ${t.memoryMB} is not null)`,
    ),
    uniqueIndex("usage_events_one_per_entry").on(t.namespace, t.sessionId, t.entryId),
    uniqueIndex("usage_events_one_per_item").on(t.namespace, t.sessionId, t.itemId),
    // Partial: only undelivered rows. The claim query repeats the
    // predicate verbatim (see pg.ts claimUsage).
    index("usage_events_delivery_scan")
      .on(t.nextAttemptAt)
      .where(sql`${t.deliveredAt} is null`),
  ],
);
