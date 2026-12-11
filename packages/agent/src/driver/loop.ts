// The driver — the claim → step → commit loop, and the Store port's
// second caller (intake is the api's write path; commitStep is ours).
// Two exports, mechanism and policy: runStep is one claim → at most one
// commit, the unit the driver tests exercise directly; runDriver is the
// production shell a worker process hosts — claim, step, repeat — until
// the process dies or the host's drain signal fires (below).
//
// The rule the durability story rests on: an interrupted step is never
// committed. A dying worker — SIGKILL, OOM, node loss — commits nothing
// mid-step; the lease expires and the next claimer resumes from the
// unchanged log — re-running an inference item, but never an
// execute_tools item: attempt > 1 marks the dead claimer, and the
// re-claim commits interrupted results instead of re-executing side
// effects (tools are at-most-once across claims). FencedError on
// commit is the same rule from the other side: the item's fate belongs
// to another claim now — drop the work, claim again. The heartbeat
// losing (or failing to reach) the lease aborts the in-flight provider
// stream and tool calls, bounding a zombie's side effects and spend.
//
// Drain is the crash path made cheap, not a second story. A scale-down
// or a deploy delivers SIGTERM a fixed few seconds before SIGKILL
// (Cloud Run: 10s), and the platform picks the instance, busy or not.
// Once the drain signal fires the loop claims nothing more, and a held
// claim — from claimItem through the sandbox bind to commit — gets what
// is left of drainMs, counted from the signal, to finish on its own;
// past that the step is aborted and the lease released
// (Store.releaseItem: expiry moved to now, token revoked), so the next
// poll of any live worker resumes the session at once instead of after
// the lease. The re-claim sees a released item exactly as a dead
// claimer's, so everything above still holds; and a drain that never
// completes — SIGKILL first, a store the release cannot reach — IS the
// crash path, which is therefore exercised on every unplanned death and
// on every drain that runs out of time. The aborted work is abandoned,
// not awaited: a tool that ignores its signal keeps its promise open,
// and the host exits over it.
//
// Cancellation is checked at step boundaries, never mid-step:
// requestCancel appends a control entry and the log's order scopes
// which run it addresses (see cancelRequested). At the claim boundary a
// pending cancel skips the step entirely; at the commit boundary it
// ends the run whatever the step produced. v1 cancel latency is
// therefore one step.

import type {
  AgentMessage,
  AssistantMessage,
  InferenceConfig,
  ProviderEvent,
  SessionEntry,
  SessionRef,
  ToolCall,
  ToolSpec,
  UsageEvent,
  WorkItemRef,
} from "@funky/core";
import { buildContext } from "../engine/build-context";
import {
  errorResult,
  executeTools,
  interruptedResult,
  type ToolUpdate,
} from "../engine/execute-tools";
import { inference } from "../engine/inference";
import { type Action, nextAction } from "../engine/next-action";
import type { Tool } from "../engine/tool";
import { InferenceKeyError, type InferenceProvider } from "../ports/inference-provider";
import { ProviderConfigError } from "../ports/provider-config-error";
import { SandboxProvisionError } from "../ports/sandbox-provider";
import {
  type Claim,
  type CommitStepRequest,
  type CommitStepResult,
  FencedError,
  type LeaseToken,
  type Store,
} from "../ports/store";
import { readSkillCatalog, withSkillCatalog } from "./skill-catalog";

/** What one step needs. Executables are not here: runStep receives the
 *  bound map as an argument, because binding is the loop's job. */
export interface StepDeps {
  store: Store;
  /** The inference adapters this worker wired, keyed by the id a
   *  config's `inference.provider` names. Resolved per claim, so
   *  sessions on one worker run on different vendors; the keys are the
   *  whole of what this worker serves (see unservedProvider). */
  providers: ReadonlyMap<string, InferenceProvider>;
  /** The adapter for a config that names its own key
   *  (`inference.apiKeySecret`): the host reads the key from the
   *  namespace's secret store and binds the provider's adapter to it.
   *  Such a config never runs on `providers`, whose adapters hold the
   *  worker's keys. An InferenceKeyError is the session's trouble — no
   *  such key, no secret store, no such provider — and the step commits
   *  it, ending the run as "error". A ProviderConfigError is the
   *  worker's and takes the crash path. Any other rejection is taken as
   *  passing — the secret store down, a rate limit — and retried, with
   *  backoff, for as long as the step holds its lease (see
   *  keyedProvider). Absent = this worker serves no such config, and
   *  the run ends saying so. */
  resolveKeyedProvider?: (
    namespace: string,
    inference: InferenceConfig,
  ) => Promise<InferenceProvider>;
  /** Told of each key read about to be retried, and how long until the
   *  retry — the host's to log, as onBindRetry is. */
  onKeyRetry?: (ref: SessionRef, error: unknown, retryInMs: number) => void;
  /** Static tool declarations for the inference branch. Declaring tools
   *  never needs a sandbox, so an inference-only turn never pays for
   *  one — the ensure-on-claim half of the ratified lifecycle. */
  toolSpecs: ToolSpec[];
  /** Decoration taps forwarded to the engine steps. Fire-and-forget. */
  onDelta?: (event: ProviderEvent) => void;
  onUpdate?: (update: ToolUpdate) => void;
  /** Told of a commit that left the session idle — the run over, nothing
   *  chained — so the host can pause the session's sandbox now rather
   *  than at its TTL (see driver/pause-sandbox.ts). Not awaited: the
   *  next claim never waits on it, and a failure is the host's to log —
   *  the driver drops it, the TTL being the backstop. */
  pauseSandbox?: (ref: SessionRef) => Promise<void>;
  /** Told of the usage events a commit recorded — one per committed
   *  assistant message that carries usage, and one for the item it
   *  closed — so the host can send them
   *  at once (see driver/deliver-usage.ts). Not awaited, like
   *  pauseSandbox: the next claim never waits on a receiver, and an
   *  event this call never delivers stays in the store's outbox for the
   *  host's retry sweep. Absent = usage goes nowhere but the store. */
  deliverUsage?: (events: UsageEvent[]) => Promise<void>;
}

export interface DriverDeps extends StepDeps {
  /** Bind the executables for a claim whose item is execute_tools:
   *  ensure the sandbox, bind the tools, hand the map to runStep. The
   *  composition root closes this over ensureSandbox +
   *  createSandboxTools; tests hand back a fixed map. A
   *  SandboxProvisionError is the session's trouble — its pinned
   *  sandbox can never be made — and runStep commits it, ending the run
   *  as "error". A ProviderConfigError is the worker's — the provider
   *  refused its own credentials — and takes the crash path, so the
   *  misconfiguration shows. Any other rejection is taken as passing —
   *  the sandbox provider or the secret store down, a rate limit — and
   *  the bind is retried, with backoff, under the claim's lease (see
   *  bindHeld): the batch waits, and the worker's other claims never
   *  notice. */
  bindTools(ref: SessionRef): Promise<Map<string, Tool>>;
  /** Told of each bind failure about to be retried, and how long until
   *  the retry — the host's to log, so an outage is visible while the
   *  driver rides it out. */
  onBindRetry?: (ref: SessionRef, error: unknown, retryInMs: number) => void;
}

export interface DriverOptions {
  /** Lease duration per claim; each heartbeat extends by this. Default 60s. */
  leaseMs?: number;
  /** Delay between empty claim attempts. Default 1s. Poll-only until a
   *  Notifier port exists. */
  idlePollMs?: number;
  /** Narrow claims to one session (the driver-per-sandbox topology). */
  session?: SessionRef;
  /** The host's drain signal (SIGTERM). Once it fires the loop claims
   *  nothing more, a held claim gets `drainMs` to commit before it is
   *  aborted and released, and runDriver returns. Without one the loop
   *  ends only with the process. */
  drain?: AbortSignal;
  /** How long a held claim may keep running after the drain fires.
   *  Default 7s: inside Cloud Run's fixed 10s SIGTERM→SIGKILL window,
   *  with room for the release's round trip and the exit. */
  drainMs?: number;
  /** How long the sandbox bind may take before the claim is handed
   *  back, as the drain hands one back: released, so the re-claim
   *  interrupts the batch and the model decides whether to call again.
   *  Default 10 minutes — room for a package template build, and for
   *  the retries of a bind that keeps failing. */
  bindTimeoutMs?: number;
  /** The wait before a failed bind's first retry, doubled for each one
   *  after it; every wait is held to 1ms–30s. Default 1s. */
  bindRetryMs?: number;
}

/**
 * Claim and run work items until the process dies or the drain signal
 * fires — there is no other exit, by design. Store failures outside the
 * fence propagate; restart policy belongs to the host (in the cloud:
 * the container restarting). Returns only by draining, holding nothing.
 */
export async function runDriver(deps: DriverDeps, opts: DriverOptions = {}): Promise<void> {
  const leaseMs = opts.leaseMs ?? 60_000;
  const idlePollMs = opts.idlePollMs ?? 1_000;
  const bind: BindPolicy = {
    timeoutMs: opts.bindTimeoutMs ?? 10 * 60_000,
    retryMs: opts.bindRetryMs ?? 1_000,
  };
  const drain = watchDrain(opts.drain, opts.drainMs ?? 7_000);
  try {
    while (!drain.fired) {
      const claim = await deps.store.claimItem({ leaseMs, session: opts.session });
      if (claim) await runOrRelease(deps, claim, leaseMs, bind, drain);
      else await sleep(idlePollMs, opts.drain);
    }
  } finally {
    drain.stop();
  }
}

/** How long a bind may take, and how soon a failed one is retried. */
interface BindPolicy {
  timeoutMs: number;
  /** The first retry's wait; doubled per retry up to BIND_RETRY_CAP_MS. */
  retryMs: number;
}

/** The longest wait between two tries of a failing bind. */
const BIND_RETRY_CAP_MS = 30_000;

/**
 * Run one claim to its own end — or, if the drain's deadline comes
 * first, abort it and hand the item back. The release is awaited, so
 * the loop never returns with one still in flight; the aborted step is
 * not: a sandbox command ignores its signal and may never settle, and
 * the host exits over it. A release the store cannot serve is
 * swallowed — the lease then expires on its own, which is the crash
 * path.
 */
async function runOrRelease(
  deps: DriverDeps,
  claim: Claim,
  leaseMs: number,
  bind: BindPolicy,
  drain: DrainWatch,
): Promise<void> {
  const abort = new AbortController();
  const step = runClaim(deps, claim, leaseMs, bind, abort.signal);
  step.catch(() => {}); // if abandoned below, a late failure has no one to report to
  if ((await stepOrDeadline(step, drain.expired)) === "stepped") return;
  abort.abort();
  await deps.store.releaseItem(claim.item, claim.token).catch(() => {});
}

/**
 * Wait for the step or the deadline, whichever comes first, and leave
 * nothing behind. The deadline is a signal and not a promise because of
 * what Promise.race leaves behind: a reaction on each promise it was
 * given, kept until that promise settles. On a healthy worker the
 * deadline never settles, so racing one long-lived deadline promise
 * retained a reaction per claim for the life of the process — measured
 * at ~450 bytes a claim, 45 MiB over 100k claims, all returned the
 * moment the drain fired. A listener on a signal can be removed, and
 * is, however the race ends; the per-claim promise it would have
 * resolved then has nothing holding it. Exported for its test.
 */
export async function stepOrDeadline(
  step: Promise<void>,
  expired: AbortSignal,
): Promise<"stepped" | "deadline"> {
  if (expired.aborted) return "deadline";
  let onExpired = (): void => {};
  const deadline = new Promise<"deadline">((resolve) => {
    onExpired = () => resolve("deadline");
  });
  expired.addEventListener("abort", onExpired, { once: true });
  try {
    return await Promise.race([step.then(() => "stepped" as const), deadline]);
  } finally {
    expired.removeEventListener("abort", onExpired);
  }
}

/** One claim, bind included: ensure-on-claim, then the step. */
async function runClaim(
  deps: DriverDeps,
  claim: Claim,
  leaseMs: number,
  bind: BindPolicy,
  abort: AbortSignal,
): Promise<void> {
  // Ensure-on-claim: only an execute_tools item that will actually
  // execute pays for a sandbox — a re-claim (attempt > 1) synthesizes
  // interrupted results and needs none.
  let boundTools: BoundTools | undefined;
  if (claim.item.type === "execute_tools" && claim.item.attempt === 1) {
    try {
      boundTools = await bindHeld(deps, claim, leaseMs, bind, abort);
    } catch (err) {
      // Else a ProviderConfigError, the crash path: bindHeld lets nothing
      // else out, every other failure is retried.
      if (!(err instanceof SandboxProvisionError)) throw err;
      boundTools = err; // committed by runStep, not thrown: see BoundTools
    }
    if (abort.aborted) return; // drained during the bind: the claim is being released
    if (boundTools === undefined) {
      // Past the bind deadline, or the lease lost: hand the item back, as
      // the drain does. A release the store cannot serve is swallowed —
      // the lease then expires on its own, the same re-claim later.
      await deps.store.releaseItem(claim.item, claim.token).catch(() => {});
      return;
    }
  }
  await runStep(deps, claim, leaseMs, boundTools, abort);
}

/**
 * The bind under its own heartbeat. A sandbox create — a template build
 * above all — can outlive the lease, and an unbeaten lease expires into
 * another worker's re-claim mid-bind: attempt 2, so the batch is
 * interrupted without ever having run. The keeper stops when the bind
 * settles.
 *
 * A bind that fails for any reason but a SandboxProvisionError or a
 * ProviderConfigError is tried again, after 1s, 2s, 4s… (`bind.retryMs` doubling, capped), still
 * under the keeper and still attempt 1: a sandbox provider's outage, a
 * secret store's rate limit, a template build that lost every round
 * all pass, and the batch runs once they have. Rethrown instead, the
 * failure would take the crash path — the worker exiting over every
 * other claim it holds, and again for each batch while the outage
 * lasts. Those two are rethrown at once: the same request fails the
 * same way every time. A ProviderConfigError does take the crash path,
 * on purpose — retried, a worker started with a key its provider
 * rejects would look healthy while holding every batch to the deadline.
 *
 * Retrying forever would let an outage hold its session forever, so the
 * bind gets `bind.timeoutMs`; past it this returns undefined — the
 * caller releases the claim, and the re-claim interrupts the batch. The
 * retries stop there too, and on the drain, and on a lost lease (the
 * store answering that the claim is no longer this worker's — a beat
 * that throws is not that answer). The try in flight cannot be
 * cancelled and runs on, abandoned: a late sandbox still goes through
 * ensureSandbox's CAS — registered if it is first, so the next call
 * reuses it, killed if a later bind beat it — and a late failure is
 * already handled: the race subscribed to it.
 */
async function bindHeld(
  deps: DriverDeps,
  claim: Claim,
  leaseMs: number,
  bind: BindPolicy,
  abort: AbortSignal,
): Promise<Map<string, Tool> | undefined> {
  const stop = new AbortController();
  const halt = (): void => stop.abort();
  const heartbeat = startHeartbeat(deps.store, claim.item, claim.token, leaseMs, halt, "beat on");
  abort.addEventListener("abort", halt, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), bind.timeoutMs);
  });
  try {
    return await Promise.race([bindRetrying(deps, claim, bind.retryMs, stop.signal), deadline]);
  } finally {
    clearTimeout(timer);
    halt(); // an abandoned retry loop schedules nothing more
    abort.removeEventListener("abort", halt);
    heartbeat.stop();
  }
}

/** bindTools until it succeeds or throws a SandboxProvisionError or a
 *  ProviderConfigError — undefined once `stop` aborts, never any other
 *  failure. */
async function bindRetrying(
  deps: DriverDeps,
  claim: Claim,
  firstRetryMs: number,
  stop: AbortSignal,
): Promise<Map<string, Tool> | undefined> {
  // At least 1ms, so a zero doubles into a backoff rather than a spin.
  let wait = Math.min(Math.max(firstRetryMs, 1), BIND_RETRY_CAP_MS);
  for (; ; wait = Math.min(wait * 2, BIND_RETRY_CAP_MS)) {
    try {
      return await deps.bindTools(claim.item);
    } catch (err) {
      if (err instanceof SandboxProvisionError || err instanceof ProviderConfigError) throw err;
      if (stop.aborted) return undefined;
      try {
        deps.onBindRetry?.(claim.item, err, wait);
      } catch {
        // The host's tap: its failure must not take the crash path.
      }
      await sleep(wait, stop);
      if (stop.aborted) return undefined;
    }
  }
}

/** The drain as the loop sees it: whether the host has asked for one,
 *  and one deadline for everything held — the budget counted from the
 *  moment the signal fired, so a claim already on the wire at that
 *  moment gets only what is left of it. Exported for its test. */
export interface DrainWatch {
  readonly fired: boolean;
  /** Aborts once the budget is spent; never, if the drain never fires.
   *  A signal, not a promise — see stepOrDeadline. */
  readonly expired: AbortSignal;
  /** Cancel a deadline that has not fired yet. */
  stop(): void;
}

export function watchDrain(signal: AbortSignal | undefined, budgetMs: number): DrainWatch {
  const expired = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onFire = (): void => {
    timer = setTimeout(() => expired.abort(), budgetMs);
  };
  if (signal?.aborted) onFire();
  else signal?.addEventListener("abort", onFire, { once: true });
  return {
    get fired() {
      return signal?.aborted ?? false;
    },
    expired: expired.signal,
    stop: () => {
      signal?.removeEventListener("abort", onFire);
      clearTimeout(timer);
    },
  };
}

const EMPTY_TOOLS = new Map<string, Tool>();

/**
 * What the loop's bind hands runStep: the executables, or why there
 * can never be any. A SandboxProvisionError is committed, not thrown —
 * an uncommitted item is re-claimed, and a sandbox the pinned version
 * cannot have would fail the same way on every claim (compare
 * unservedProvider).
 */
export type BoundTools = Map<string, Tool> | SandboxProvisionError;

/**
 * One claim → at most one commit; the tested unit of the driver — the
 * loop above is policy around it. Holds the lease via heartbeats for
 * the step's duration; a lost lease aborts the step, and an interrupted
 * step is dropped, never committed. `boundTools` carries what the loop
 * bound for an execute_tools claim — the executables, or the
 * provisioning failure that ends the run; an inference step never
 * reads it.
 * `abort` is the caller's stop (the drain deadline): the step aborts
 * exactly as on lease loss — dropped, never committed.
 */
export async function runStep(
  deps: StepDeps,
  claim: Claim,
  leaseMs: number,
  boundTools: BoundTools = EMPTY_TOOLS,
  abort?: AbortSignal,
): Promise<void> {
  const { store } = deps;
  // The claimed row is its own ref: a WorkItemRef for the item-addressed
  // writes, and structurally a SessionRef for the session-scoped reads —
  // the claim handed us every scope this step needs.
  const { item, token } = claim;

  // Fires on lease loss, and on the caller's abort — either way "stop
  // working; this step will not commit".
  const step = new AbortController();
  const onAbort = (): void => step.abort();
  if (abort?.aborted) step.abort();
  else abort?.addEventListener("abort", onAbort, { once: true });
  const heartbeat = startHeartbeat(store, item, token, leaseMs, () => step.abort());

  try {
    // The first beat is awaited: no step work — not even reads — happens
    // on a claim whose lease wasn't just revalidated. Without the await,
    // a claim that expired during the loop's sandbox bind could execute
    // a tool before the heartbeat noticed.
    await heartbeat.validated;
    if (step.signal.aborted) return;

    const entries = bySeq(await store.readEntries(item));

    // Claim boundary: a pending cancel ends the run without running the
    // step. Nothing is appended — for an execute_tools item this is the
    // cancel-before-execute path; buildContext synthesizes the interrupted
    // results whenever the log is next read. "cancelled" parks pending
    // inputs for the next intake instead of chaining.
    if (cancelRequested(entries)) {
      const committed = await store.commitStep({
        itemRef: item,
        token,
        append: [],
        next: { kind: "end_run", status: "cancelled" },
      });
      afterCommit(deps, item, committed);
      return;
    }

    let append: AgentMessage[];
    let consumeInputs: string[] | undefined;
    // The last message this step commits — the log's tail once the
    // commit lands, and the shape nextAction dispatches on.
    let tail: AgentMessage;

    if (item.type === "inference") {
      const session = await store.getSession(item);
      if (!session) throw new Error(`driver: claimed item for unknown session ${item.sessionId}`);
      const config = await store.getAgentConfig({
        namespace: session.namespace,
        agentConfigId: session.agentConfigId,
        version: session.agentConfigVersion,
      });
      if (!config) throw new Error(`driver: session ${item.sessionId} has no agent config`);
      // What the session's skills are called and are for, to add to the
      // system prompt below (driver/skill-catalog.ts). No skills, no read.
      const skills = await readSkillCatalog(store, session);
      // Drain-at-inference-prep is what makes these inputs steering: they
      // shape this context, ride in this commit before the step's output,
      // and are consumed by it.
      const pending = await store.pendingInputs(item);
      const steering = pending.map((input) => input.message);
      // `provider` and `apiKeySecret` are read here and nowhere else:
      // they pick the adapter and stop — neither joins the request (see
      // the port). A config naming its own key runs on that key or not
      // at all, never on the worker's. A provider this worker did not
      // wire, or a key that can't be had, fails the step in the commit,
      // not in a throw (see failedInference).
      const provider =
        config.inference.apiKeySecret === undefined
          ? (deps.providers.get(config.inference.provider) ??
            unservedProvider(config.inference, deps.providers))
          : await keyedProvider(deps, item, session.namespace, config.inference, step.signal);
      // The step stopped while the key was being read: dropped, below.
      if (provider === undefined) return;
      const message =
        typeof provider === "string"
          ? failedInference(config.inference, provider)
          : await inference(
              { provider, onDelta: deps.onDelta },
              {
                model: config.inference.model,
                maxTokens: config.inference.maxTokens,
                temperature: config.inference.temperature,
                system: withSkillCatalog(config.systemPrompt, skills),
                context: buildContext(entries, steering),
                tools: deps.toolSpecs,
              },
              step.signal,
            );
      append = [...steering, message];
      consumeInputs = pending.map((input) => input.id);
      tail = message;
    } else {
      // Never-retry extends across claims: attempt > 1 means an earlier
      // claimer died holding this item, and its side effects may have
      // run uncommitted — indistinguishable from not having run at all.
      // The step is not re-executed; every call settles as the same
      // interrupted result buildContext synthesizes for dangling calls,
      // and the model decides recovery from what it can see.
      const calls = tailCalls(entries);
      const results =
        item.attempt > 1
          ? calls.map((call) => interruptedResult(call))
          : boundTools instanceof SandboxProvisionError
            ? calls.map((call) => errorResult(call, `Sandbox unavailable: ${boundTools.message}`))
            : await executeTools(
                { tools: boundTools, onUpdate: deps.onUpdate },
                { calls },
                step.signal,
              );
      append = results;
      // All results share one fate; the last one becomes the tail.
      const last = results[results.length - 1];
      if (!last) throw new Error("driver: executeTools returned no results");
      tail = last;
    }

    // An interrupted step is never committed (see header). The lease
    // will expire and the next claimer resumes from the unchanged log —
    // re-running inference, interrupting a tool batch (attempt > 1).
    if (step.signal.aborted) return;

    // Commit boundary: pick up cancels that landed during the step. Only
    // control entries can land mid-step — our open item bars intake from
    // appending messages — so the context cannot have grown behind us.
    const lastSeq = entries.length > 0 ? entries[entries.length - 1]?.seq : undefined;
    const delta = bySeq(await store.readEntries(item, lastSeq));
    const cancelled = cancelRequested([...entries, ...delta]);
    // An unprovisionable sandbox ends the run rather than handing the
    // results to inference: the session's pinned version would fail the
    // same way on its every later call. The reason is in the results.
    const action: Action =
      boundTools instanceof SandboxProvisionError && !cancelled
        ? { kind: "error" }
        : nextAction(tail, cancelled);

    const committed = await store.commitStep({
      itemRef: item,
      token,
      append,
      consumeInputs,
      next: toNext(action),
    });
    afterCommit(deps, item, committed);
  } catch (err) {
    if (err instanceof FencedError) return; // reclaimed elsewhere — drop, claim again
    throw err;
  } finally {
    heartbeat.stop();
    abort?.removeEventListener("abort", onAbort);
  }
}

/** Hand a landed commit's consequences to the host's taps, without
 *  waiting: an idle session to pauseSandbox, recorded usage to
 *  deliverUsage. */
function afterCommit(deps: StepDeps, ref: SessionRef, committed: CommitStepResult): void {
  if (committed.idle) tap(deps.pauseSandbox, ref);
  if (committed.usage.length > 0) tap(deps.deliverUsage, committed.usage);
}

/** Call a host tap and drop its outcome. */
function tap<T>(fn: ((arg: T) => Promise<void>) | undefined, arg: T): void {
  if (!fn) return;
  try {
    fn(arg).catch(() => {});
  } catch {
    // The host's tap: a synchronous throw must not fail a landed commit.
  }
}

/** The longest wait between two tries of a failing key read. */
const KEY_RETRY_CAP_MS = 30_000;

/**
 * The adapter for a config that names its own key, or why there can
 * never be one: an InferenceKeyError's reason, returned, not thrown,
 * for the step to commit. A ProviderConfigError is rethrown, the crash
 * path.
 * Any other failure is retried after 1s, 2s, 4s… (capped) under the
 * step's heartbeat, as a failing bind is (see bindHeld): the secret
 * store's outage or rate limit passes, and the step runs once it has.
 * Rethrown instead, it would take the crash path — the worker exiting
 * over every other claim it holds. Undefined once `signal` aborts (the
 * lease lost, the drain's deadline): the step is dropped, and the
 * re-claim reads the key again.
 */
async function keyedProvider(
  deps: StepDeps,
  ref: SessionRef,
  namespace: string,
  inference: InferenceConfig,
  signal: AbortSignal,
): Promise<InferenceProvider | string | undefined> {
  if (!deps.resolveKeyedProvider) {
    return `inference.apiKeySecret names ${inference.apiKeySecret}, and this worker reads no keys from a secret store`;
  }
  for (let wait = 1_000; ; wait = Math.min(wait * 2, KEY_RETRY_CAP_MS)) {
    try {
      return await deps.resolveKeyedProvider(namespace, inference);
    } catch (err) {
      if (err instanceof InferenceKeyError) return err.message;
      if (err instanceof ProviderConfigError) throw err;
      if (signal.aborted) return undefined;
      try {
        deps.onKeyRetry?.(ref, err, wait);
      } catch {
        // The host's tap: its failure must not take the crash path.
      }
      await sleep(wait, signal);
      if (signal.aborted) return undefined;
    }
  }
}

/** Why a provider this worker didn't wire can't serve the config. */
function unservedProvider(
  inference: InferenceConfig,
  providers: ReadonlyMap<string, InferenceProvider>,
): string {
  const served = [...providers.keys()].sort().join(", ") || "none";
  return `no inference provider "${inference.provider}" on this worker (it serves: ${served})`;
}

/**
 * The step's outcome for a config no adapter can serve: an
 * error-stopped message, committed, so the run ends "error" with the
 * reason in the log. Not a throw — an uncommitted item is re-claimed on
 * lease expiry by workers with the same env, and would cycle forever.
 */
function failedInference(inference: InferenceConfig, reason: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    model: inference.model,
    stopReason: "error",
    errorMessage: reason,
  };
}

/**
 * Does a cancel address the run of the currently open item? A tail
 * read, not a history walk — a theorem of the one-open-item invariant:
 * while an item is open, message entries have exactly one writer, the
 * transaction that created that item (intake's started branch requires
 * no open item; commitStep requires holding the lease). So everything
 * after the log's last message entry can only be cancels and decoration
 * (custom, compaction); a trailing cancel necessarily landed during
 * this run, and a cancel behind the last message entry was already
 * answered or addressed a run that is over.
 *
 * Precondition: call only while holding the session's open item — the
 * claim IS the run-liveness bit this function would otherwise have to
 * re-derive. Consumers without a claim (a UI, the reaper, the verdict
 * fold) need that derivation; it gets built with them.
 *
 * Best-effort edge, inherent to log-order scoping: a cancel that
 * commits between the driver's boundary read and its commitStep lands
 * behind the next batch and is not seen; re-cancelling works.
 */
export function cancelRequested(entries: SessionEntry[]): boolean {
  const ordered = bySeq(entries);
  for (let i = ordered.length - 1; i >= 0; i--) {
    const entry = ordered[i];
    if (entry?.type === "control") return true;
    if (entry?.type === "message") return false;
  }
  return false;
}

/** The calls an execute_tools item exists to run: the log tail's. */
function tailCalls(entries: SessionEntry[]): ToolCall[] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "message") continue;
    if (entry.message.role === "assistant") {
      const calls = entry.message.content.filter((part) => part.type === "toolCall");
      if (calls.length > 0) return calls;
    }
    break;
  }
  throw new Error("driver: execute_tools item but no tool calls at the log tail");
}

function toNext(action: Action): CommitStepRequest["next"] {
  switch (action.kind) {
    case "inference":
      return { kind: "inference" };
    case "execute_tools":
      return { kind: "execute_tools" };
    case "end_run":
      return { kind: "end_run", status: action.status };
    case "error":
      // v1 retry policy: none. The failure — a provider's, or a sandbox
      // that cannot be provisioned — is committed, the messages in
      // `append` say why, and the run ends as "error".
      return { kind: "end_run", status: "error" };
  }
}

/**
 * Extend the lease immediately and then every leaseMs / 3 until
 * stopped. The first beat is an entry-time revalidation runStep AWAITS
 * (`validated`) before doing any work: it catches a lease lost since
 * the claim — above all during the loop's sandbox bind, whose own
 * keeper only beats — so a step whose lease is already gone drops
 * before executing a single tool. A heartbeat that throws gets
 * the lost-lease response: abort the step and let the lease decide —
 * if it was actually alive, the item simply expires into a re-claim
 * (inference re-runs; a tool batch interrupts). Wasted work, never
 * wrong work.
 *
 * The bind's keeper passes `onThrow: "beat on"`: a beat that throws
 * there says nothing about the lease, and taking it as lost would end
 * the bind's retries over one store hiccup. It beats again a period
 * later; only the store answering false stops it. Should the lease
 * expire meanwhile, runStep's first beat catches it.
 */
function startHeartbeat(
  store: Store,
  ref: WorkItemRef,
  token: LeaseToken,
  leaseMs: number,
  onLost: () => void,
  onThrow: "lost" | "beat on" = "lost",
): { validated: Promise<void>; stop: () => void } {
  const period = Math.max(1, Math.floor(leaseMs / 3));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const beat = async (): Promise<void> => {
    let alive = false;
    try {
      alive = await store.heartbeat(ref, token);
    } catch {
      alive = onThrow === "beat on";
    }
    if (stopped) return;
    if (!alive) {
      onLost();
      return;
    }
    timer = setTimeout(() => void beat(), period);
  };
  return {
    validated: beat(),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

function bySeq(entries: SessionEntry[]): SessionEntry[] {
  return [...entries].sort((a, b) => a.seq - b.seq);
}

/** Sleep, cut short by the signal: an idle worker leaves on the drain
 *  rather than one poll later. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
