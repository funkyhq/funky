import type {
  AgentConfig,
  AgentConfigRef,
  AgentConfigVersionRef,
  AgentMessage,
  CountActiveSessionsRequest,
  CreateAgentConfigRequest,
  CreateSessionRequest,
  CreateSkillRequest,
  CreateTaskRequest,
  EntryUsage,
  InputId,
  IntakeResult,
  ListAgentConfigsRequest,
  ListSessionsRequest,
  ListSkillsRequest,
  ListTasksRequest,
  PendingInput,
  Session,
  SessionEntry,
  SessionRef,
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
import type { RunEndStatus } from "../engine/next-action";

/**
 * The Store port — the harness's single source of truth. Deliberately one
 * interface, not three: commitStep must span entries, work items, and
 * pending inputs in one transaction, and splitting the interface would
 * lie about that atomicity.
 *
 * Two run write paths, two callers: the api calls intake, the driver calls
 * commitStep. They are the only run-status mutations in the system, and
 * work items are born only inside their transactions — which is why there
 * is no createWorkItem. (createTask starts a run too, but on a session it
 * creates in the same transaction: it is createSession and intake's
 * started branch committed together, not a third path.) archiveSession is
 * the separate terminal lifecycle transition and may land only while
 * neither path has left an open item.
 *
 * The load-bearing invariant: at most one open (non-done) item per
 * session. "Busy" IS an open item's existence, and a run's end is the
 * atomic NON-creation of a next one. Adapters enforce it structurally
 * (a unique partial index or equivalent); the intake transaction is the
 * race referee.
 *
 * Envelopes are store-minted inside the writing transaction: callers
 * hand payloads and requests, the store assigns id/createdAt on rows and
 * id/seq/timestamp on entries.
 *
 * Backend neutrality: the interface is domain-shaped and never exposes a
 * transaction handle. Any backend with multi-record ACID transactions,
 * CAS claiming, per-session monotonic seq, and unique constraints can
 * implement it; the conformance suite keeps that honest.
 *
 * Addressing is by namespace-scoped ref throughout (the config refs,
 * SessionRef, WorkItemRef): the namespace is part of the address, not a
 * filter, and a foreign row answers exactly like a nonexistent one —
 * undefined from gets, empty from list reads, "unknown" from write
 * paths. WorkItemRef carries its parent sessionId too, and a mismatched
 * parent is foreign the same way. The api builds refs from its
 * gateway-derived namespace; the driver builds them from the claimed
 * item's own fields, and never decides on them.
 */
export interface Store {
  // --- configs ---

  /**
   * Create the first version of an agent config. Namespace must be
   * specified.
   *
   * Its skills are checked before anything is stored. Each must be a
   * skill of the config's own namespace, at a version it has when one
   * is named: an unknown or foreign skill, or a version it never had,
   * throws "unknown skill". And no two may share a name, since the
   * agent knows a skill, and finds its files, by name: that throws
   * DuplicateSkillNameError. A skill named without a version is stored
   * without one. Omitted skills are stored as [].
   */
  createAgentConfig(req: CreateAgentConfigRequest): Promise<AgentConfigRef>;
  /** Returns the latest config, or the exact version when the ref specifies one. */
  getAgentConfig(ref: AgentConfigRef | AgentConfigVersionRef): Promise<AgentConfig | undefined>;
  /**
   * Partially update one namespace's agent config. Omitted fields are
   * preserved. A supplied version is an optimistic-concurrency precondition;
   * mismatch throws VersionConflictError, while an unknown or foreign id is
   * undefined. Every successful mutation increments the stored version; a
   * request containing only the precondition is a read-like no-op.
   *
   * Supplied skills replace the list and are checked as createAgentConfig
   * checks them, with the same two errors; a refused update adds no
   * version. The config's own verdict comes first: an unknown config is
   * undefined and an archived one throws ArchivedError, whatever skills
   * the request names.
   *
   * An archived config is read-only: a mutation throws ArchivedError, and
   * that verdict precedes a stale version's — archived is terminal, so
   * retrying with a fresher version would only fail again.
   */
  updateAgentConfig(
    ref: AgentConfigRef,
    req: UpdateAgentConfigRequest,
  ): Promise<AgentConfig | undefined>;
  /**
   * Archive one namespace's agent config — the terminal transition, and
   * the only state change that is not an edit. The row stays readable and
   * every version stays resolvable, so sessions that already pinned one
   * run on untouched; what stops is future writes (updateAgentConfig
   * throws ArchivedError) and future references (createSession rejects
   * it). There is no unarchive, which is what makes this idempotent: a
   * second archive is a no-op returning the first one's archivedAt.
   */
  archiveAgentConfig(ref: AgentConfigRef): Promise<AgentConfig | undefined>;
  /** One namespace's agent configs, newest first — see ListAgentConfigsRequest. */
  listAgentConfigs(req: ListAgentConfigsRequest): Promise<AgentConfig[]>;

  // --- sessions ---

  /** Create a session, making its config durable against later edits:
   *  PINS the requested agent version (or the latest when omitted), which
   *  carries both the behavior and the sandbox. The pinned version's
   *  skills are settled in the same transaction and stored on the
   *  session: one that names a version keeps it, one that doesn't takes
   *  the skill's latest at that moment, so a later upload reaches new
   *  sessions and never this one. Namespace must be specified. Rejects
   *  an unknown config or version with namespace-scoped checks, so
   *  foreign ids remain indistinguishable from nonexistent ones, and
   *  an archived config with ArchivedError. Archiving and
   *  creating are serialized on the config row: a session either commits
   *  before an archive or sees it — never lands after one. */
  createSession(req: CreateSessionRequest): Promise<SessionRef>;
  getSession(ref: SessionRef): Promise<Session | undefined>;
  /**
   * Permanently archive an idle session. The row and its history remain
   * readable, but intake, cancellation, and sandbox rebinding become
   * read-only conflicts. A non-done work item is the session's running
   * state, so attempting the transition while one exists throws
   * SessionNotIdleError. A cancelled run parks its pending inputs for the
   * next intake and archive guarantees there is no next one, so the
   * transition drains them into the log — appended as entries in arrival
   * order, chaining nothing. The archive check and intake/commit transitions
   * serialize on the session row: archive cannot race a session from idle
   * into running. Repeating an archive is an idempotent read of the first
   * archivedAt; unknown and foreign refs return undefined.
   */
  archiveSession(ref: SessionRef): Promise<Session | undefined>;
  /** Register the session's one sandbox: a compare-and-set on the
   *  binding — fills a null binding when `previous` is omitted, or
   *  replaces exactly `previous` when the caller is recovering a dead
   *  sandbox. Returns the bound id either way: the atomic pick that
   *  keeps every claimer executing in one workspace — a racer whose
   *  candidate lost learns the winner and discards its own (see
   *  driver/ensure-sandbox.ts). Rejects an unknown, foreign, or archived
   *  session. */
  bindSandbox(ref: SessionRef, sandboxId: string, previous?: string): Promise<string>;
  /** One namespace's sessions that are not archived, newest first.
   *  includeArchived opts terminal rows back in — see ListSessionsRequest. */
  listSessions(req: ListSessionsRequest): Promise<Session[]>;
  /** How many of the namespace's sessions are active. The two words for
   *  a session's work: it is ACTIVE while it has an open item, ready or
   *  leased, and IDLE when it has none. Neither says anything about
   *  archiving. A session is archived or it is not, and one that is not
   *  has no name of its own — "active" never means "not archived". (Only
   *  an idle session can be archived, so an archived one is never
   *  counted.)
   *
   *  `exclude` leaves one session out, active or idle; an unknown or
   *  foreign id excludes nothing. A plain read, taking no lock: a run can
   *  start or end right after the count is taken. The store limits
   *  nothing with it — a caller that caps concurrent runs compares the
   *  count to its own limit before it sends work. */
  countActiveSessions(req: CountActiveSessionsRequest): Promise<number>;

  // --- skills ---

  /** Create a skill at version 1. Namespace must be specified. Every
   *  call makes a new skill with an id of its own, whatever its name: a
   *  name is not unique, so a second create of one is a second skill,
   *  never a new version of the first — that is an updateSkill. */
  createSkill(req: CreateSkillRequest): Promise<SkillRef>;
  /** Returns the skill at its latest version, or at the exact version
   *  when the ref specifies one. An unknown or foreign skill, or a
   *  version it never had, is undefined. */
  getSkill(ref: SkillRef | SkillVersionRef): Promise<Skill | undefined>;
  /**
   * Add a version to one namespace's skill: the next number, holding
   * this description and archive. Every call adds one, a repeat of the
   * current version included — the store does not compare uploads.
   * Earlier versions are never changed and stay readable, and the name
   * is the skill's, so no update moves it. Concurrent updates each get
   * a version of their own. An unknown or foreign id is undefined.
   */
  updateSkill(ref: SkillRef, req: UpdateSkillRequest): Promise<Skill | undefined>;
  /** One namespace's skills, each at its latest version, newest skill
   *  first — see ListSkillsRequest. */
  listSkills(req: ListSkillsRequest): Promise<Skill[]>;

  // --- tasks ---

  /** Create a task and start it: one transaction creates the session
   *  (pinning the agent version and settling its skills exactly as
   *  createSession does; the session holds them, the task row does not
   *  repeat them), logs
   *  the content as its first message, and readies the inference item
   *  that starts its run. Rejects what createSession rejects — an
   *  unknown or foreign config or version as "unknown", an archived
   *  config with ArchivedError — and a rejected task leaves nothing
   *  behind: no session, no entry, no item. */
  createTask(req: CreateTaskRequest): Promise<TaskRef>;
  getTask(ref: TaskRef): Promise<Task | undefined>;
  /** One namespace's tasks, newest first — see ListTasksRequest. */
  listTasks(req: ListTasksRequest): Promise<Task[]>;

  // --- reads — table-shaped; reads need no atomicity ---

  /** `after` is a seq cursor: only entries with seq > after. */
  readEntries(ref: SessionRef, after?: number): Promise<SessionEntry[]>;
  /** The usage of every assistant message that carries one, in seq
   *  order — readEntries narrowed in the store, so the tool results
   *  that make up most of a log never leave it. */
  readUsage(ref: SessionRef): Promise<EntryUsage[]>;
  /** readUsage's tokens summed, with the seconds the session's runs
   *  have taken (core/store.ts UsageSummary). An unknown or foreign
   *  session reads as zero, like readUsage's empty list. */
  readUsageSummary(ref: SessionRef): Promise<UsageSummary>;
  /** Inspection and audit; workers get items through claimItem. */
  listItems(ref: SessionRef): Promise<WorkItem[]>;
  pendingInputs(ref: SessionRef): Promise<PendingInput[]>;

  // --- worker coordination ---

  /**
   * Atomically lease one ready item (CAS / SKIP LOCKED semantics);
   * undefined = no work. No type filter — workers dispatch on the
   * claimed item's type. session narrows the scan for the (deferred)
   * driver-per-sandbox topology.
   *
   * The returned token is the fencing credential, minted by the store
   * fresh for every claim (2026-08-12) — uniqueness is structural, not
   * caller discipline. A re-claim of the same item always issues a new
   * token, so a previous holder's zombie is fenced by construction.
   */
  claimItem(req: { leaseMs: number; session?: SessionRef }): Promise<Claim | undefined>;

  /**
   * Extend the lease by the duration chosen at claim; false = lease
   * lost, the driver must abort its step. The ref addresses the item;
   * the token authorizes the write. (A progress-checkpoint payload was
   * cut 2026-08-12 — it returns with its first reader, shaped by that
   * reader's needs.)
   */
  heartbeat(ref: WorkItemRef, token: LeaseToken): Promise<boolean>;

  /**
   * Expire the lease now — the holder's declaration that it will not
   * commit this claim (a draining worker handing its item back, see
   * driver/loop.ts). Fenced exactly like heartbeat: only a live lease
   * under this token is expired, and the result says whether one was —
   * false means the lease was already gone or the item is done, and
   * nothing was touched. The token is revoked in the same write, so a
   * heartbeat already in flight — its timestamp taken before the
   * release — cannot extend what was just released. Nothing else
   * changes shape: the item becomes claimable at once through the
   * ordinary expired-lease path, the re-claim counts as a further
   * attempt (so a tool batch is never re-executed), and a late commit
   * under this token is fenced. Correctness never depends on it — a
   * holder that dies before releasing is the crash path, one lease
   * later.
   */
  releaseItem(ref: WorkItemRef, token: LeaseToken): Promise<boolean>;

  /**
   * Appends a cancel ControlEntry to the log — nothing else. Workers
   * check behind the tail at boundaries; seq order scopes which run the
   * cancel addresses (one landing after a run's terminal message
   * addresses a run that no longer exists and is ignored). An archived
   * session rejects the write with ArchivedError.
   */
  requestCancel(ref: SessionRef): Promise<void>;

  // --- write paths — one transaction each ---

  /**
   * The api's write path. Branches inside its transaction: no open item
   * → the message becomes an entry and an inference item starts a run;
   * open item → the message parks as a pending input. Whether a parked
   * input steers or follows up is decided by which boundary drains it,
   * never by the message itself. An archived session rejects intake with
   * ArchivedError.
   */
  intake(ref: SessionRef, message: UserMessage): Promise<IntakeResult>;

  /**
   * The driver's write path: append the step's output, drain any
   * consumed inputs, and resolve the claimed item — cause and
   * consequence in one transaction. Fenced symmetrically with
   * heartbeat: the commit must carry the claim's token within a live
   * lease — a stale token OR an expired lease throws, even if no one
   * has reclaimed the item (strict expiry, 2026-08-12). Late work
   * is discarded, never merged: after expiry the item's fate belongs
   * to its next claimer. Re-committing a done item resolves
   * idempotently (crash-after-commit recovery).
   *
   * The result says whether the commit left the session idle — no open
   * item — read inside the same transaction: an end_run that chained
   * parked inputs into a new run, like any next item, is not idle. A
   * re-commit answers with the session as it is now. The driver pauses
   * an idle session's sandbox on it (driver/pause-sandbox.ts).
   *
   * Each appended assistant message that carries usage is recorded as a
   * tokens UsageEvent in the same transaction — one per message, never
   * one without its message — and the item the commit closes as a
   * runtime UsageEvent: its id, its createdAt and finishedAt, the
   * duration, and the session's pinned resources with DEFAULT_RESOURCES
   * filling in what the config leaves out. The result hands back the
   * events this commit recorded, so the host can deliver them at once. A
   * re-commit records nothing and returns none: the first commit's
   * events are already stored, and claimUsage offers them.
   */
  commitStep(req: CommitStepRequest): Promise<CommitStepResult>;

  // --- usage delivery — the outbox commitStep fills ---

  /**
   * Lease up to `limit` undelivered usage events that are due, oldest
   * due first; empty = nothing to deliver. Cross-tenant, like
   * claimItem, and SKIP LOCKED in spirit: concurrent claimers never
   * get the same event while its lease runs. The lease is the event's
   * next due time moved to now + leaseMs, so a claimer that dies
   * holding one hands it back by expiry, with nothing to release.
   *
   * An event is first due USAGE_HANDOFF_MS after the commit that
   * recorded it: until then it is the committer's to deliver (see
   * CommitStepResult.usage), and nobody else is offered it.
   *
   * Delivery is at least once by design — a lease can expire under a
   * slow delivery and the event go out twice. The receiver dedupes on
   * eventId; there is no token, because a duplicate costs nothing.
   */
  claimUsage(req: { limit: number; leaseMs: number }): Promise<UsageClaim[]>;
  /** The receiver accepted the event: it is never offered again. Repeating
   *  it is a no-op; an unknown or foreign ref is ignored. */
  markUsageDelivered(ref: UsageEventRef): Promise<void>;
  /** A delivery failed: count the attempt, and make the event due again
   *  at `retryAt`. A delivered event is left alone, so a failure that
   *  loses the race to another claimer's success cannot revive it. */
  deferUsage(ref: UsageEventRef, retryAt: Date): Promise<void>;

  // P4 adds reaper operations (lease expiry, interrupted-result synthesis).
}

/**
 * Thrown by commitStep when the fence rejects the write — a stale token
 * or an expired lease. A typed class because the driver must tell this
 * apart from infrastructure failure: fenced means the item's fate belongs
 * to another claim, so the correct response is to drop the step's work
 * and claim again; anything else means the commit's outcome is unknown.
 */
export class FencedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FencedError";
  }
}

export type ArchivedResourceKind = "agent" | "session";

/** What each kind is called in the message; the wording belongs to the
 *  kind, not to the factory that names it. */
const ARCHIVED_LABEL: Record<ArchivedResourceKind, string> = {
  agent: "agent config",
  session: "session",
};

/**
 * Thrown when a mutation or new reference targets any archived resource.
 * One type is deliberate: agent configs and sessions share
 * the same terminal verdict and callers normally need one catch path. The
 * resourceKind/resourceId pair preserves specific identity when it matters.
 * Terminal, unlike VersionConflictError or SessionNotIdleError: no retry can
 * ever succeed.
 *
 * The thrower names the kind — the factories, never a shape test on the
 * ref. A Session row is structurally a SessionRef AND carries its agent
 * config id, so inferring the kind would misread the whole-row-as-ref
 * calls the api makes (store.intake(session, …)); every throw site
 * already knows which resource it read.
 */
export class ArchivedError extends Error {
  readonly namespace: string;
  readonly resourceId: string;
  readonly resourceKind: ArchivedResourceKind;

  private constructor(kind: ArchivedResourceKind, namespace: string, resourceId: string) {
    super(`${ARCHIVED_LABEL[kind]} ${namespace}/${resourceId} is archived`);
    this.name = "ArchivedError";
    this.namespace = namespace;
    this.resourceId = resourceId;
    this.resourceKind = kind;
  }

  static forAgentConfig(ref: AgentConfigRef): ArchivedError {
    return new ArchivedError("agent", ref.namespace, ref.agentConfigId);
  }

  static forSession(ref: SessionRef): ArchivedError {
    return new ArchivedError("session", ref.namespace, ref.sessionId);
  }
}

/** Thrown when archive is requested while the session has an open item. */
export class SessionNotIdleError extends Error {
  readonly namespace: string;
  readonly sessionId: string;

  constructor(ref: SessionRef) {
    super(`session ${ref.namespace}/${ref.sessionId} is not idle`);
    this.name = "SessionNotIdleError";
    this.namespace = ref.namespace;
    this.sessionId = ref.sessionId;
  }
}

/** Thrown when an agent-config update's expected version is stale. */
export class VersionConflictError extends Error {
  constructor(
    readonly expectedVersion: number,
    readonly actualVersion: number,
  ) {
    super(
      `agent config version ${actualVersion} does not match expected version ${expectedVersion}`,
    );
    this.name = "VersionConflictError";
  }
}

/**
 * Thrown when an agent config would name two skills that share a name.
 * Names are not unique across a namespace's skills, but they must be
 * within one agent: the name is what the agent is told a skill is called
 * and the folder its files are put in.
 */
export class DuplicateSkillNameError extends Error {
  constructor(
    readonly skillName: string,
    /** The two skills, in the order the config lists them. */
    readonly skillIds: readonly [string, string],
  ) {
    super(
      `skills ${skillIds[0]} and ${skillIds[1]} are both named ${skillName}: ` +
        "an agent config's skills need different names",
    );
    this.name = "DuplicateSkillNameError";
  }
}

/** Minted by the store per claim; opaque to callers, checked by equality. */
export type LeaseToken = string;

/** claimItem's result: the leased item plus its fencing credential. */
export interface Claim {
  item: WorkItem;
  token: LeaseToken;
}

export interface CommitStepRequest {
  // Named itemRef, not item: Claim.item is the full row, and reusing the
  // name for a ref would make the claim/commit pair lie about its shape.
  itemRef: WorkItemRef;
  /** The claim's credential — itemRef addresses, the token authorizes. */
  token: LeaseToken;
  /** Payloads — the store mints envelopes. Drained steering precedes step output. */
  append: AgentMessage[];
  /** Pending rows whose messages are in `append` — deleted in the same transaction. */
  consumeInputs?: InputId[];
  /**
   * The claimed item's consequence. A next item continues the run; end_run
   * ends it as the atomic NON-creation of one. Its status is the driver's
   * verdict — the engine's RunEndStatus plus "error", a surfaced provider
   * failure the driver chose not to retry. The status is NOT stored (the
   * tail shape re-derives it); it drives the commit's branch: with pending
   * inputs present, end_run auto-chains a new run in the same transaction,
   * except "cancelled", which parks them for the next intake.
   */
  next:
    | { kind: "inference" }
    | { kind: "execute_tools" }
    | { kind: "end_run"; status: RunEndStatus | "error" };
}

export interface CommitStepResult {
  /** No open item once the commit landed: the run ended and nothing
   *  chained, so the session waits on its next intake. */
  idle: boolean;
  /** The usage events this commit recorded: a tokens event per appended
   *  assistant message that carries usage, in log order, then the
   *  closed item's runtime event. Empty for a re-commit, which records
   *  nothing. */
  usage: UsageEvent[];
}

/** How long a usage event stays the committing host's to deliver before
 *  claimUsage offers it to any claimer — the committer's head start,
 *  which makes the post-commit delivery and the retry sweep take turns
 *  rather than race. A minute: a delivery takes a request, and an event
 *  whose committer died is late by no more than this. */
export const USAGE_HANDOFF_MS = 60_000;

/** claimUsage's result: one leased event, and how many deliveries of it
 *  have failed so far — the retry policy's backoff input. */
export interface UsageClaim {
  event: UsageEvent;
  attempts: number;
}
