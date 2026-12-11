// apps/worker/src/main.ts — the runDriver host from the ratified P3
// service split, and the only file that touches process.env or the
// network. Pure composition: pg store, one AI SDK inference adapter per
// model-provider key (providers.ts), E2B sandboxes, the Infisical
// secret store when one is configured, the skills directory when one
// is, the four workspace tools —
// handed to FUNKY_CONCURRENCY drivers run side by side, each returning
// only on drain. The loop knows nothing of its siblings: what makes N
// of them safe is the store (one open item per session, SKIP LOCKED
// claims), so N drivers in one process are N workers sharing a pool.
// One signal handler, SIGTERM → drain: every driver stops claiming, a
// held step gets FUNKY_DRAIN_MS to commit, else it is aborted and its
// lease released, and the process exits once the last has returned.
// SIGKILL remains the crash story it always was — the drain only makes
// a planned removal (a scale-down, a deploy) cost one poll instead of a
// lease — and the handler is installed once, so a second SIGTERM, like
// anything else, is a crash. Restart policy still belongs to the
// container. With FUNKY_USAGE_WEBHOOK_URL set, the usage each commit
// records is POSTed right after it, and a sweep beside the drivers
// retries what wasn't taken — on boot too, so events a dead worker left
// behind go out from the next one. The sweep stops with the drain. The
// e2e suite forks this exact file — what it proves is
// what a container runs.

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  createSandboxTools,
  createUsageDelivery,
  type DriverDeps,
  ensureSandbox,
  installSkills,
  pauseSessionSandbox,
  resolveCredentials,
  resolveSkills,
  runDriver,
  type SandboxSkill,
  sandboxToolSpecs,
} from "@funky/agent";
import {
  createDirectorySkillArchives,
  createGcsSkillArchives,
  createE2bProvider,
  createHttpUsageSink,
  createInfisicalSecretProvider,
  createPgStore,
  type StoreDb,
} from "@funky/adapters";
import { loadConfig } from "./config";
import { keyedProviders, wireProviders } from "./providers";

const cfg = loadConfig();

const pool = new Pool({ connectionString: cfg.databaseUrl, max: cfg.dbPoolMax });
const store = createPgStore(drizzle({ client: pool }) as unknown as StoreDb);
// One TTL for create and connect alike: a revive (every run after the
// first, since a run's end pauses the sandbox) gets the same time as a
// fresh sandbox, not the SDK's 5-minute default.
const sandboxes = createE2bProvider({ apiKey: cfg.e2bApiKey, timeoutMs: cfg.sandboxTimeoutMs });
// Where credentials' keys come from: the store the api's /v1/secrets
// writes to. None configured fails only the runs whose config has
// credentials.
const secrets = cfg.infisical ? createInfisicalSecretProvider(cfg.infisical) : null;
// Where sessions' skills are read from: the bucket the api's /v1/skills
// writes to, or its directory, mounted here as well. None configured
// fails only the runs of sessions that have skills.
const skillArchives = cfg.skillsBucket
  ? createGcsSkillArchives({ bucket: cfg.skillsBucket })
  : cfg.skillsDir
    ? createDirectorySkillArchives({ dir: cfg.skillsDir })
    : null;
const skillStorage = cfg.skillsBucket ? `gs://${cfg.skillsBucket}` : (cfg.skillsDir ?? "off");
// The registry the driver routes each claim's `inference.provider` on:
// its keys are the providers this worker serves, nothing more.
const providers = wireProviders(cfg.providerKeys);
// A config that names its own key (`inference.apiKeySecret`) runs on an
// adapter bound to that key, read from the same secret store and kept
// for a minute (providers.ts KEY_TTL_MS).
const resolveKeyedProvider = keyedProviders(secrets);
// The usage webhook, when one is configured. Off, commits still record
// their usage in the store, and nothing leaves the worker.
const usage = cfg.usageWebhook
  ? createUsageDelivery(store, createHttpUsageSink(cfg.usageWebhook), {
      onError: (message, error) => console.error(`worker: ${message}:`, error),
    })
  : null;

const deps: DriverDeps = {
  store,
  providers,
  resolveKeyedProvider,
  // A key read the driver rides out, logged like a bind's below.
  onKeyRetry: (ref, error, retryInMs) =>
    console.error(
      `worker: reading the inference key of session ${ref.sessionId} failed, retrying in ${retryInMs}ms:`,
      error,
    ),
  toolSpecs: sandboxToolSpecs,
  // Ensure-on-claim: the loop calls this only for an execute_tools item
  // that will actually execute. The sandbox comes from the agent config
  // version the session pinned at create — immutable, so a later edit
  // cannot reshape a running session's world. Its credentials' keys are
  // read only when a sandbox is created, so a key put or deleted later
  // reaches the session's next sandbox, not the one it has. The
  // session's skills are read then too, before the create, and unpacked
  // into the new sandbox before it is bound (driver/sandbox-skills.ts).
  bindTools: async (ref) => {
    const session = await store.getSession(ref);
    if (!session) throw new Error(`worker: unknown session ${ref.sessionId}`);
    const config = await store.getAgentConfig({
      namespace: session.namespace,
      agentConfigId: session.agentConfigId,
      version: session.agentConfigVersion,
    });
    if (!config) throw new Error(`worker: session ${ref.sessionId} has no agent config`);
    let skills: SandboxSkill[] = [];
    const sandbox = await ensureSandbox(
      store,
      sandboxes,
      ref,
      async () => {
        const [credentials, resolved] = await Promise.all([
          resolveCredentials(secrets, session.namespace, config.credentials),
          resolveSkills(store, skillArchives, session),
        ]);
        skills = resolved;
        return {
          timeoutMs: cfg.sandboxTimeoutMs,
          network: config.network,
          packages: config.packages,
          setupCommands: config.setupCommands,
          resources: config.resources,
          credentials,
        };
      },
      (created) => installSkills(created, skills),
    );
    return createSandboxTools(sandbox);
  },
  // A run's end pauses its sandbox at once instead of at the TTL, which
  // stays as the backstop — so a failure here only costs the idle time.
  pauseSandbox: (ref) =>
    pauseSessionSandbox(store, sandboxes, ref).catch((error) =>
      console.error(`worker: pausing the sandbox of session ${ref.sessionId} failed:`, error),
    ),
  // Sent right after the commit and not awaited; what this misses, the
  // sweep below retries.
  ...(usage ? { deliverUsage: (events) => usage.deliver(events) } : {}),
  // A bind failure the driver rides out: logged to stderr, so an outage
  // of the sandbox provider or the secret store shows while it lasts.
  onBindRetry: (ref, error, retryInMs) =>
    console.error(
      `worker: sandbox bind for session ${ref.sessionId} failed; retrying in ${retryInMs}ms:`,
      error,
    ),
};

const drain = new AbortController();
process.once("SIGTERM", () => {
  console.log(`worker: SIGTERM — draining (a held step has ${cfg.drainMs}ms to commit)`);
  drain.abort();
});

console.log(
  `worker: claiming (providers=${[...providers.keys()].join(",")} ` +
    `concurrency=${cfg.concurrency} lease=${cfg.leaseMs}ms ` +
    `idlePoll=${cfg.idlePollMs}ms drain=${cfg.drainMs}ms bindTimeout=${cfg.bindTimeoutMs}ms ` +
    `secrets=${secrets ? "infisical" : "off"} usageWebhook=${usage ? "on" : "off"} ` +
    `skills=${skillStorage})`,
);
// N drivers over one store and one drain signal: each counts the drain
// budget down on its own from the shared signal and awaits its own
// release, so all of them are back before the exit below. A driver's
// failure (a store error outside the fence, or a provider refusing this
// worker's credentials: ProviderConfigError) rejects the whole, and the
// process exits over its siblings — the crash path, as it was with one.
// The usage sweep never rejects and returns on the drain, so it neither
// crashes the worker nor holds its exit.
await Promise.all([
  ...Array.from({ length: cfg.concurrency }, () =>
    runDriver(deps, {
      leaseMs: cfg.leaseMs,
      idlePollMs: cfg.idlePollMs,
      drain: drain.signal,
      drainMs: cfg.drainMs,
      bindTimeoutMs: cfg.bindTimeoutMs,
    }),
  ),
  usage?.sweep(drain.signal),
]);
console.log("worker: drained — exiting");
// Explicit: an abandoned step (a tool deaf to its abort signal) or the
// pool's open sockets would otherwise keep the event loop alive.
process.exit(0);
