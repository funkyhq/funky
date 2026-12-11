// apps/api/src/config.ts
// The single place env is parsed (main.ts is the only caller): zod,
// fail-fast via process.exit(1) — never boot half-configured. Auth is
// required by default; disabling it is an explicit, loudly-warned dev
// override, never an omission. The secret store is optional, and whole
// or absent: an Infisical identity is all of its variables or none.
// Skill storage is optional too: one directory, or none.
import { z } from "zod";

/** Blank reads as unset: compose forwards an unset variable as "". */
const unsetIfBlank = <T extends z.ZodType>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    schema.optional(),
  );

/** What a bucket's name may be, loosely: enough to refuse a path or a
 *  gs:// URL at boot instead of on the first upload. */
const BUCKET_NAME = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;
const NOT_A_BUCKET_NAME = "must be a bucket's name, like my-skills (no gs://, no path)";

/** The secret store's identity: set together, or not at all. */
const INFISICAL_IDENTITY = [
  "INFISICAL_CLIENT_ID",
  "INFISICAL_CLIENT_SECRET",
  "INFISICAL_PROJECT_ID",
  "INFISICAL_ENVIRONMENT",
] as const;

const EnvSchema = z
  .object({
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DB_POOL_MAX: z.coerce.number().int().min(1).default(10),
    FUNKY_AUTH: z.enum(["enabled", "disabled"]).default("enabled"),
    FUNKY_AUTH_TOKEN: z.string().min(16, "FUNKY_AUTH_TOKEN must be ≥16 chars").optional(),
    /** The secret store behind /v1/secrets (README "Secrets"): an
     *  Infisical Cloud machine identity. */
    INFISICAL_CLIENT_ID: unsetIfBlank(z.string()),
    INFISICAL_CLIENT_SECRET: unsetIfBlank(z.string()),
    INFISICAL_PROJECT_ID: unsetIfBlank(z.string()),
    INFISICAL_ENVIRONMENT: unsetIfBlank(z.string()),
    /** The directory /v1/skills keeps uploaded skill archives in. It
     *  must already exist: a mount that isn't there should fail an
     *  upload, not be quietly replaced by a local directory. */
    FUNKY_SKILLS_DIR: unsetIfBlank(z.string()),
    /** Or the Google Cloud Storage bucket to keep them in (README
     *  "Skills"). It must already exist too. */
    FUNKY_SKILLS_BUCKET: unsetIfBlank(z.string().regex(BUCKET_NAME, NOT_A_BUCKET_NAME)),
  })
  .refine((e) => e.FUNKY_AUTH === "disabled" || e.FUNKY_AUTH_TOKEN !== undefined, {
    message:
      "FUNKY_AUTH_TOKEN is required. Set it in the environment, " +
      "or set FUNKY_AUTH=disabled for local development (NOT for anything reachable).",
  })
  // Part of an identity is a mistake, not a choice: refuse to boot
  // rather than run with secrets quietly off.
  .superRefine((e, ctx) => {
    const missing = INFISICAL_IDENTITY.filter((key) => e[key] === undefined);
    if (missing.length === INFISICAL_IDENTITY.length) return;
    for (const key of missing) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `required with the rest of the Infisical identity (${INFISICAL_IDENTITY.join(", ")})`,
      });
    }
  })
  // Two storages would leave each archive in one of them, by which
  // process wrote it.
  .superRefine((e, ctx) => {
    if (e.FUNKY_SKILLS_DIR === undefined || e.FUNKY_SKILLS_BUCKET === undefined) return;
    ctx.addIssue({
      code: "custom",
      path: ["FUNKY_SKILLS_BUCKET"],
      message: "set this or FUNKY_SKILLS_DIR, not both",
    });
  });

/** An Infisical Cloud machine identity, signed in with Universal Auth. */
export type InfisicalConfig = {
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: string;
};

export type Config = {
  databaseUrl: string;
  port: number;
  dbPoolMax: number;
  /** null = auth explicitly disabled (dev only) */
  authToken: string | null;
  /** null = no secret store configured; /v1/secrets says so */
  infisical: InfisicalConfig | null;
  /** Skill storage: a directory, or a bucket, never both. Both null =
   *  none configured; /v1/skills says so. */
  skillsDir: string | null;
  skillsBucket: string | null;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".") || "env"}: ${i.message}`)
      .join("\n");
    console.error(`api: invalid configuration:\n${issues}`);
    process.exit(1);
  }
  const e = parsed.data;
  if (e.FUNKY_AUTH === "disabled") {
    console.warn("⚠️  FUNKY_AUTH=disabled — the API accepts unauthenticated requests. Dev only.");
  }
  return {
    databaseUrl: e.DATABASE_URL,
    port: e.PORT,
    dbPoolMax: e.DB_POOL_MAX,
    authToken: e.FUNKY_AUTH === "disabled" ? null : e.FUNKY_AUTH_TOKEN!,
    infisical:
      e.INFISICAL_CLIENT_ID === undefined
        ? null
        : {
            clientId: e.INFISICAL_CLIENT_ID,
            clientSecret: e.INFISICAL_CLIENT_SECRET!,
            projectId: e.INFISICAL_PROJECT_ID!,
            environment: e.INFISICAL_ENVIRONMENT!,
          },
    skillsDir: e.FUNKY_SKILLS_DIR ?? null,
    skillsBucket: e.FUNKY_SKILLS_BUCKET ?? null,
  };
}
