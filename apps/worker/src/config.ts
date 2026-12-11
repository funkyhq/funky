// apps/worker/src/config.ts
// The single place env is parsed (main.ts is the only caller): zod,
// fail-fast via process.exit(1) — never boot half-configured. Every
// secret is required, with one shape of choice: this worker exists to
// run real steps against a real vendor and a real sandbox, and which
// vendors is the deployment's call — any of the table in providers.ts,
// at least one. A keyless variant would claim items it cannot serve.
// The secret store is the exception, optional and whole or absent: an
// Infisical identity is all of its variables or none, as for the api.
// The usage webhook is the other, the same way: a URL and its signing
// secret, both or neither — and neither, the default, sends nothing.
// Skill storage is optional too: one directory, the one the api writes
// uploaded skills to, or none.
import { z } from "zod";
import { VENDORS } from "./providers";

/** An integer knob with a floor and a default. Blank reads as unset —
 *  the rule the provider keys already follow, since compose forwards an
 *  unset variable as "" — where coercion alone would read it as 0: a
 *  boot failure under a floor of 1, a silent zero budget under a floor
 *  of 0. */
const intKnob = (min: number, fallback: number) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(min).default(fallback),
  );

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  E2B_API_KEY: z.string().min(1, "E2B_API_KEY is required"),
  // Lease duration per claim; each heartbeat extends by the same amount.
  FUNKY_LEASE_MS: intKnob(100, 60_000),
  // Delay between empty claim attempts — poll-only until a Notifier port exists.
  FUNKY_IDLE_POLL_MS: intKnob(10, 1_000),
  // Drain budget: how long a held step may keep running after SIGTERM
  // before it is aborted and its lease released. Cloud Run (and compose)
  // send SIGKILL 10s after SIGTERM; the default leaves 3s for the
  // release's round trip and the exit.
  FUNKY_DRAIN_MS: intKnob(0, 7_000),
  // How long a sandbox bind (create, or a package template build) may
  // take before the claim is handed back for a re-claim.
  FUNKY_BIND_TIMEOUT_MS: intKnob(1_000, 10 * 60_000),
  // TTL before a session's sandbox auto-pauses (revived on the next
  // connect). A run's end pauses it at once; this is the backstop for a
  // pause that never happened (driver/pause-sandbox.ts).
  FUNKY_SANDBOX_TIMEOUT_MS: intKnob(10_000, 30 * 60_000),
  // Drivers this worker hosts — claim loops run side by side in one
  // process over one pool and one drain, so the steps it runs at once;
  // `--scale worker=N` multiplies it. A step is a stream in flight (a
  // model, a sandbox), not CPU, so tens fit a small container; what they
  // share and queue on is the pool below, and each polls when idle.
  FUNKY_CONCURRENCY: intKnob(1, 1),
  DB_POOL_MAX: intKnob(1, 10),
  // The directory uploaded skills are kept in: the api's own
  // FUNKY_SKILLS_DIR, mounted here too. Blank reads as unset.
  FUNKY_SKILLS_DIR: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().optional(),
  ),
  // Or the bucket they are kept in: the api's own FUNKY_SKILLS_BUCKET.
  // The pattern is loose: enough to refuse a path or a gs:// URL at boot
  // instead of on the first session with skills.
  FUNKY_SKILLS_BUCKET: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/,
        "must be a bucket's name, like my-skills (no gs://, no path)",
      )
      .optional(),
  ),
});

/** An Infisical Cloud machine identity, signed in with Universal Auth. */
export type InfisicalConfig = {
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: string;
};

/** The identity's variables, by field (README "Secrets"): the api's four. */
const INFISICAL_IDENTITY = {
  clientId: "INFISICAL_CLIENT_ID",
  clientSecret: "INFISICAL_CLIENT_SECRET",
  projectId: "INFISICAL_PROJECT_ID",
  environment: "INFISICAL_ENVIRONMENT",
} satisfies Record<keyof InfisicalConfig, string>;

/** Where usage events are POSTed, and the key that signs them. */
export type UsageWebhookConfig = {
  url: string;
  secret: string;
};

export type Config = {
  databaseUrl: string;
  /** Model-provider keys by vendor id (providers.ts), the set ones only;
   *  never empty. main.ts wires one inference adapter per entry. */
  providerKeys: ReadonlyMap<string, string>;
  e2bApiKey: string;
  leaseMs: number;
  idlePollMs: number;
  drainMs: number;
  bindTimeoutMs: number;
  sandboxTimeoutMs: number;
  /** Drivers main.ts hosts, each one claim loop. At least 1. */
  concurrency: number;
  dbPoolMax: number;
  /** Where credentials' keys are read from when a sandbox is created.
   *  null = no secret store: a config with credentials fails its runs,
   *  saying so. */
  infisical: InfisicalConfig | null;
  /** Where each usage event is sent (README "Usage webhook"). null = off:
   *  events are still recorded in the store, and nothing is sent. */
  usageWebhook: UsageWebhookConfig | null;
  /** Where a session's skills are read from when its sandbox is
   *  created. null = no skill storage: a session with skills fails its
   *  runs, saying so. A directory or a bucket, never both. */
  skillsDir: string | null;
  skillsBucket: string | null;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  const providerKeys = readProviderKeys(env);
  const infisical = readInfisical(env);
  const unset = Object.entries(INFISICAL_IDENTITY).filter(([field]) => !(field in infisical));
  const webhookUrl = env.FUNKY_USAGE_WEBHOOK_URL?.trim() || undefined;
  // Blank reads as unset; a set secret is the key verbatim, never trimmed.
  const webhookSecret = env.FUNKY_USAGE_WEBHOOK_SECRET?.trim()
    ? env.FUNKY_USAGE_WEBHOOK_SECRET
    : undefined;

  // Report everything wrong at once, so one restart fixes it all.
  const issues: string[] = [];
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push(`${issue.path.join(".") || "env"}: ${issue.message}`);
    }
  }
  if (providerKeys.size === 0) {
    const accepted = VENDORS.map((vendor) => vendor.envKey).join(", ");
    issues.push(`env: set a key for at least one model provider (${accepted})`);
  }
  // Part of an identity is a mistake, not a choice: refuse to boot rather
  // than run with credentials failing for want of a store. Checked here,
  // not in the schema, so it is reported with the rest.
  if (unset.length > 0 && unset.length < Object.keys(INFISICAL_IDENTITY).length) {
    const identity = Object.values(INFISICAL_IDENTITY).join(", ");
    for (const [, key] of unset) {
      issues.push(`${key}: required with the rest of the Infisical identity (${identity})`);
    }
  }
  // Usage records are billing data: never send one unsigned, and never
  // hold a secret with nowhere to send — either half alone is a mistake.
  if (webhookUrl !== undefined && !isHttpUrl(webhookUrl)) {
    issues.push("FUNKY_USAGE_WEBHOOK_URL: must be an http:// or https:// URL");
  }
  if (webhookUrl !== undefined && webhookSecret === undefined) {
    issues.push("FUNKY_USAGE_WEBHOOK_SECRET: required with FUNKY_USAGE_WEBHOOK_URL");
  }
  if (webhookSecret !== undefined && webhookUrl === undefined) {
    issues.push("FUNKY_USAGE_WEBHOOK_URL: required with FUNKY_USAGE_WEBHOOK_SECRET");
  }
  // Two storages: the api writes to one of them, and which is a guess.
  if (parsed.success && parsed.data.FUNKY_SKILLS_DIR && parsed.data.FUNKY_SKILLS_BUCKET) {
    issues.push("FUNKY_SKILLS_BUCKET: set this or FUNKY_SKILLS_DIR, not both");
  }
  // A non-empty list already implies `!parsed.success` when the schema
  // failed; the check is repeated so `parsed` narrows to its data below.
  if (!parsed.success || issues.length > 0) {
    const listed = issues.map((issue) => `  - ${issue}`).join("\n");
    console.error(`worker: invalid configuration:\n${listed}`);
    process.exit(1);
  }

  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL,
    providerKeys,
    e2bApiKey: e.E2B_API_KEY,
    leaseMs: e.FUNKY_LEASE_MS,
    idlePollMs: e.FUNKY_IDLE_POLL_MS,
    drainMs: e.FUNKY_DRAIN_MS,
    bindTimeoutMs: e.FUNKY_BIND_TIMEOUT_MS,
    sandboxTimeoutMs: e.FUNKY_SANDBOX_TIMEOUT_MS,
    concurrency: e.FUNKY_CONCURRENCY,
    dbPoolMax: e.DB_POOL_MAX,
    // Every field is set when none is unset.
    infisical: unset.length === 0 ? (infisical as InfisicalConfig) : null,
    // Both are set when either is, or the checks above refused to boot.
    usageWebhook:
      webhookUrl !== undefined && webhookSecret !== undefined
        ? { url: webhookUrl, secret: webhookSecret }
        : null,
    skillsDir: e.FUNKY_SKILLS_DIR ?? null,
    skillsBucket: e.FUNKY_SKILLS_BUCKET ?? null,
  };
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** The Infisical identity's variables that are set, by field. Blank
 *  reads as unset, as for the provider keys. */
function readInfisical(env: NodeJS.ProcessEnv): Partial<InfisicalConfig> {
  return Object.fromEntries(
    Object.entries(INFISICAL_IDENTITY).flatMap(([field, key]) => {
      const value = env[key];
      return value?.trim() ? [[field, value]] : [];
    }),
  );
}

/** The vendor keys that are set, by vendor id. Empty or blank reads as
 *  unset: .env.example ships the vars empty, and compose forwards an
 *  unset one as "". */
function readProviderKeys(env: NodeJS.ProcessEnv): Map<string, string> {
  const keys = new Map<string, string>();
  for (const vendor of VENDORS) {
    const value = env[vendor.envKey]?.trim();
    if (value) keys.set(vendor.id, value);
  }
  return keys;
}
