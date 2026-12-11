import { z } from "zod";
import {
  Credentials,
  NetworkPolicy,
  Packages,
  Resources,
  SecretName,
  SetupCommands,
} from "./environment";
import { JsonValue, Usage, UserMessage } from "./messages";
import { InferenceConfig } from "./inference";
import { AgentSkills, SessionSkills } from "./skills";

/**
 * The Store port's vocabulary — the rows and results both sides of the
 * port speak. The api consumes the intake half (configs, sessions,
 * IntakeResult); the driver consumes the claim half (WorkItem,
 * PendingInput); store adapters implement all of it.
 *
 * The engine imports none of this: it speaks messages and entries only.
 * nextAction's cancelRequested input is computed by the driver at each
 * boundary from the log's control entries — no import edge.
 *
 * Request shapes (Create*Request, after InferenceRequest and
 * StreamRequest) become stored rows verbatim, plus store-minted envelope
 * fields (id/createdAt, updatedAt on mutable configs, and version on agent
 * configs).
 * Two rules keep every row one-shaped:
 * - Rows store decisions, not rules: a default that is RESOLVED at
 *   creation time is materialized into the stored row (a session's
 *   agentConfigVersion → the latest at create), so a later change can
 *   never reinterpret an old row. Where absence itself is the fact (no
 *   sampling override, no metadata), absence is stored as absence.
 * - null never appears in structured vocabulary. Absence has one
 *   spelling — the TS-native one that composes with `?.`, `??`, and
 *   spread defaults. (Opaque JsonValue payloads are the caller's
 *   business and may contain anything JSON can.)
 *
 * Ids are opaque strings minted by the store. The aliases document which
 * id space a signature means; upgrading them to branded types later is a
 * change on this file only.
 */

export type ConfigId = string;
export type SessionId = string;
export type TaskId = string;
export type ItemId = string;
export type InputId = string;

// --- namespace ---

// The tenancy boundary, driven by the managed service's trusted gateway
// (an OSS deployment runs single-tenant). Ownership is exactly-one and
// lives as a fact on the three ownable row types — decided at create and
// immutable. Every create requires that ownership explicitly; resolving
// a default is the api gateway's job (DEFAULT_NAMESPACE below), never
// the store's.
// In this vocabulary, entries and pending inputs carry no namespace —
// theirs rides on the SessionRef that addresses them (adapters still
// store a copy as the partition key). Work items DO carry it here: a
// claim is the one read that starts from nothing, so the claimed row
// itself must hand the driver the scope its later refs carry. The
// driver only echoes that namespace back into refs — tenancy decisions
// stay at the api's gateway. The store guarantees a session and its
// configs share one namespace, and scopes every reference by the
// namespace it carries; a foreign row is "unknown" — indistinguishable
// from nonexistent, so nothing leaks.
export const DEFAULT_NAMESPACE = "default";

// --- configs ---

// Agent configs are mutable, with a monotonic version used for optional
// optimistic concurrency. Every version is an immutable snapshot of both
// the behavior (inference, system prompt) and the sandbox (network,
// packages, credentials, setup commands, resources), and of which skills
// the agent has. A session PINS one concrete version at creation, so a
// later edit cannot reshape a run already under way.
//
// Archive is the one terminal transition: it retires a config without
// deleting it. The row stays readable, and an agent config's versions stay
// resolvable; sessions that already pinned a version keep running. What
// stops is further update and use by a new session. There is no unarchive,
// so nothing here spells one.

/** A namespace-scoped reference to an agent config. */
export const AgentConfigRef = z.object({
  namespace: z.string().min(1),
  agentConfigId: z.string().min(1),
});
export type AgentConfigRef = z.infer<typeof AgentConfigRef>;

/** An agent config version number. Versions count up from 1, and the
 *  ceiling is the store's: the column is a Postgres integer (int4), so a
 *  larger value is refused here as a bad request instead of failing the
 *  query as "out of range". */
export const AgentConfigVersionNumber = z.number().int().min(1).max(2_147_483_647);

/** A namespace-scoped reference to one immutable agent config version. */
export const AgentConfigVersionRef = AgentConfigRef.extend({
  version: AgentConfigVersionNumber,
});
export type AgentConfigVersionRef = z.infer<typeof AgentConfigVersionRef>;

/** Lists one namespace's agent configs with keyset pagination. */
export const ListAgentConfigsRequest = z.object({
  namespace: z.string().min(1),
  limit: z.number().int().min(1),
  after: z.string().min(1).optional(),
});
export type ListAgentConfigsRequest = z.infer<typeof ListAgentConfigsRequest>;

export const CreateAgentConfigRequest = z.object({
  namespace: z.string().min(1),
  inference: InferenceConfig,
  systemPrompt: z.string(),
  network: NetworkPolicy,
  packages: Packages,
  credentials: Credentials,
  setupCommands: SetupCommands,
  resources: Resources,
  // The skills the agent can load (core/skills.ts). Left out, it has
  // none: unlike the fields above this one may be omitted, so a client
  // written before skills existed still creates a config.
  skills: AgentSkills.optional(),
  metadata: JsonValue.optional(),
});
export type CreateAgentConfigRequest = z.infer<typeof CreateAgentConfigRequest>;

export const UpdateAgentConfigRequest = z.object({
  inference: InferenceConfig.optional(),
  systemPrompt: z.string().optional(),
  network: NetworkPolicy.optional(),
  packages: Packages.optional(),
  credentials: Credentials.optional(),
  setupCommands: SetupCommands.optional(),
  resources: Resources.optional(),
  // The whole list, as credentials are: what is sent replaces what was
  // there, and [] takes every skill away.
  skills: AgentSkills.optional(),
  metadata: JsonValue.optional(),
  // Optional optimistic-concurrency precondition: version 3 updates only if 3 is current.
  version: AgentConfigVersionNumber.optional(),
});
export type UpdateAgentConfigRequest = z.infer<typeof UpdateAgentConfigRequest>;

export const AgentConfig = AgentConfigRef.extend({
  ...CreateAgentConfigRequest.omit({ namespace: true }).shape,
  // Materialized: a create that names no skills is stored as [], so a
  // row has one spelling for "none". Each entry is as it was written: one
  // without a version stays without, because following the latest is
  // the decision.
  skills: AgentSkills,
  version: AgentConfigVersionNumber,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  // When the config was archived; absent means active. Absence is the
  // fact itself (no archive happened), so it is stored as absence — and
  // "archived" is a state with no exit, never a flag to toggle back.
  archivedAt: z.iso.datetime().optional(),
});
export type AgentConfig = z.infer<typeof AgentConfig>;

// --- sessions ---

/** A namespace-scoped reference to a session. */
export const SessionRef = z.object({
  namespace: z.string().min(1),
  sessionId: z.string().min(1),
});
export type SessionRef = z.infer<typeof SessionRef>;

/** Lists one namespace's sessions with keyset pagination. */
export const ListSessionsRequest = z.object({
  namespace: z.string().min(1),
  limit: z.number().int().min(1),
  after: z.string().min(1).optional(),
  // The default list leaves archived rows out: archived history grows
  // without bound, and a caller asking for its sessions means the rest. The
  // terminal rows are an explicit opt-in; retrieval by id is unaffected.
  includeArchived: z.boolean().optional(),
});
export type ListSessionsRequest = z.infer<typeof ListSessionsRequest>;

/** Counts one namespace's active sessions: the ones with an open work
 *  item. See Store.countActiveSessions for what active and idle mean. */
export const CountActiveSessionsRequest = z.object({
  namespace: z.string().min(1),
  // A session to leave out of the count: the one the caller is about to
  // send a message to. If it is already active the message only queues
  // behind its run, so it must not count against a limit on new runs.
  exclude: z.string().min(1).optional(),
});
export type CountActiveSessionsRequest = z.infer<typeof CountActiveSessionsRequest>;

export const CreateSessionRequest = z.object({
  namespace: z.string().min(1),
  agentConfigId: z.string(),
  // Omit to pin the latest version at creation time.
  agentConfigVersion: AgentConfigVersionNumber.optional(),
  metadata: JsonValue.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

// The row is its own ref, like WorkItem: the key comes first, and the
// request's fields ride in verbatim minus namespace, which the key
// already carries — every field declared exactly once.
export const Session = SessionRef.extend({
  ...CreateSessionRequest.omit({ namespace: true }).shape,
  // Materialized from the request or the agent config's latest version.
  // The pinned version carries the session's sandbox (network, packages).
  agentConfigVersion: AgentConfigVersionNumber,
  // Materialized from the pinned config version's skills, each settled
  // to one version of the skill at creation (core SessionSkill). [] when
  // the config names none.
  skills: SessionSkills,
  // The session's one workspace, registered by the driver's first
  // execute_tools claim (Store.bindSandbox); absent until then.
  sandboxId: z.string().optional(),
  createdAt: z.iso.datetime(),
  // Archive is terminal: the session remains readable but accepts no new
  // client writes. Absence, rather than null, means not archived.
  archivedAt: z.iso.datetime().optional(),
});
export type Session = z.infer<typeof Session>;

// --- tasks ---

// A task is a piece of work handed to an agent config: its content
// becomes the first message of a new session. Today a task starts the
// moment it is created — the session, its first entry, and its first
// item are born in the same transaction — so every task has a session.
// A task is still its own row, not an alias for that session, because
// deferral will let one wait before it starts, and a task cancelled while
// waiting never gets a session at all.
//
// The session it starts is an ordinary session: follow-up messages,
// cancel, and archive all work on it as they do on any other.

/** A namespace-scoped reference to a task. */
export const TaskRef = z.object({
  namespace: z.string().min(1),
  taskId: z.string().min(1),
});
export type TaskRef = z.infer<typeof TaskRef>;

/** Lists one namespace's tasks with keyset pagination, newest first. */
export const ListTasksRequest = z.object({
  namespace: z.string().min(1),
  limit: z.number().int().min(1),
  after: z.string().min(1).optional(),
});
export type ListTasksRequest = z.infer<typeof ListTasksRequest>;

export const CreateTaskRequest = z.object({
  namespace: z.string().min(1),
  agentConfigId: z.string(),
  // Omit to pin the latest version at creation time.
  agentConfigVersion: AgentConfigVersionNumber.optional(),
  // The first message's content, stored on the task as well as logged:
  // a task that waits to start must still say what it is.
  content: UserMessage.shape.content,
  metadata: JsonValue.optional(),
});
export type CreateTaskRequest = z.infer<typeof CreateTaskRequest>;

// The row is its own ref, like Session. The pin is the task's decision,
// made when it is created, not when its session starts.
export const Task = TaskRef.extend({
  ...CreateTaskRequest.omit({ namespace: true }).shape,
  agentConfigVersion: AgentConfigVersionNumber,
  // The session the task started.
  sessionId: z.string().min(1),
  createdAt: z.iso.datetime(),
});
export type Task = z.infer<typeof Task>;

// --- work items ---

export const ItemType = z.enum(["inference", "execute_tools"]);
export type ItemType = z.infer<typeof ItemType>;

export const ItemStatus = z.enum(["ready", "leased", "done"]);
export type ItemStatus = z.infer<typeof ItemStatus>;

/**
 * A reference to a work item — the full path to the row: namespace,
 * parent session, item.
 */
export const WorkItemRef = SessionRef.extend({
  itemId: z.string().min(1),
});
export type WorkItemRef = z.infer<typeof WorkItemRef>;

export const WorkItem = WorkItemRef.extend({
  type: ItemType,
  status: ItemStatus,
  // Times claimed (claimItem increments; 0 = never claimed). attempt > 1
  // means an earlier claimer died holding this item — its side effects
  // may have run uncommitted, so the driver never re-executes tools on a
  // re-claim; it synthesizes interrupted results instead.
  attempt: z.number().int().min(0),
});
export type WorkItem = z.infer<typeof WorkItem>;

// What is a run? The work one user message sets off, as a chain of work
// items. It starts when a message reaches a session with no open item:
// intake (or createTask) logs the message and opens an inference item
// in one transaction. Each commitStep closes the claimed item and opens
// the next one at the same instant, and the run ends when a commit
// closes an item and opens none (end_run: completed, max_tokens,
// cancelled or error). A crash ends no run: the open item waits for a
// re-claim. Messages that queued during the run start the next one in
// the ending commit itself — unless it was cancelled.

// A session's usage, summed: the tokens of every assistant message that
// carries usage (as EntryUsage; `input` includes the cache reads and
// writes, and the reasoning breakdown is left to the per-message read),
// and the seconds its runs have taken, each from its start to its end.
// Idle time between runs is not counted; a run still going counts up to
// now.
export const UsageSummary = z.object({
  tokens: Usage.omit({ reasoning: true }),
  runtimeSeconds: z.number().nonnegative(),
});
export type UsageSummary = z.infer<typeof UsageSummary>;

// --- usage events ---

// A quantity Funky used, as a row of its own, recorded by the commit
// that used it — the unit a metering system outside Funky is told about
// (the worker's usage webhook). Two kinds:
// - "tokens": one assistant message's usage, recorded by the commit that
//   logs the message.
// - "runtime": one work item's span, recorded by the commit that closes
//   it, with the sandbox size the session's pinned config asks for.
// Quantities only: what the provider reported or the clock measured,
// never a price — pricing stays the receiver's, as it stays display-time
// inside Funky (messages.ts Usage). `eventId` is minted by the store and
// never reused, so a receiver that keys on it counts each message or
// item once however often it is told.

/** A reference to a usage event: the full path to the row. */
export const UsageEventRef = SessionRef.extend({
  eventId: z.string().min(1),
});
export type UsageEventRef = z.infer<typeof UsageEventRef>;

export const TokenUsageEvent = UsageEventRef.extend({
  kind: z.literal("tokens"),
  // The assistant message's entry in the session's log.
  entryId: z.string().min(1),
  // The session's pinned `inference.provider`, and the model the
  // message names.
  provider: z.string(),
  model: z.string(),
  // The session's pinned `inference.apiKeySecret`: the name of the
  // namespace's key the call was made with. Absent = the worker's key.
  apiKeySecret: SecretName.optional(),
  usage: Usage,
  // The message entry's timestamp: when the usage was committed, not
  // when it was delivered.
  createdAt: z.iso.datetime(),
});
export type TokenUsageEvent = z.infer<typeof TokenUsageEvent>;

export const RuntimeUsageEvent = UsageEventRef.extend({
  kind: z.literal("runtime"),
  // The work item the commit closed.
  itemId: z.string().min(1),
  // The item's span: created (queued) to finished (committed). A run's
  // items meet end to end, so its events' spans tile the run.
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  // finishedAt − createdAt, never negative: the two instants can come
  // from different hosts' clocks (the api's intake, a worker's commit).
  durationMs: z.number().int().nonnegative(),
  // The session's pinned config's resources, DEFAULT_RESOURCES filling
  // in a field it leaves out: the size asked for, whether or not the
  // item ever touched a sandbox.
  resources: z.object({
    cpuCount: z.number().int().min(1),
    memoryMB: z.number().int().min(1),
  }),
});
export type RuntimeUsageEvent = z.infer<typeof RuntimeUsageEvent>;

export const UsageEvent = z.discriminatedUnion("kind", [TokenUsageEvent, RuntimeUsageEvent]);
export type UsageEvent = z.infer<typeof UsageEvent>;

// --- pending inputs ---

// A user message that arrived while a run was active (or parked by a
// cancelled run's terminal commit). Whether it steers or follows up is
// decided by which boundary drains it — inference prep vs terminal
// commit — never by the message itself.
export const PendingInput = z.object({
  id: z.string(),
  sessionId: z.string(),
  message: UserMessage,
  arrivedAt: z.iso.datetime(),
});
export type PendingInput = z.infer<typeof PendingInput>;

// --- intake ---

// intake()'s in-transaction branch: no open item → a new run starts, the
// message its input and an inference item its first step; open item → the
// message queues as a pending input.
export const IntakeResult = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("started"),
    itemId: z.string(),
  }),
  z.object({
    kind: z.literal("queued"),
    inputId: z.string(),
  }),
]);
export type IntakeResult = z.infer<typeof IntakeResult>;
