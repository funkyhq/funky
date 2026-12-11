// apps/api/src/main.ts — the api's composition root from the ratified P3
// service split, and the only file that touches process.env or the
// network. Stateless by construction: every row lives in the Store, so
// SIGKILL is the shutdown story — no drain path, no signal handlers;
// restart policy belongs to the container. (The worker drains, but only
// to hand a held claim back sooner; the api holds nothing.)
import { serve } from "@hono/node-server";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  createDirectorySkillArchives,
  createGcsSkillArchives,
  createInfisicalSecretProvider,
  createPgStore,
  type StoreDb,
} from "@funky/adapters";
import { buildApp } from "./app";
import { loadConfig } from "./config";

const cfg = loadConfig();

const pool = new Pool({ connectionString: cfg.databaseUrl, max: cfg.dbPoolMax });
const store = createPgStore(drizzle({ client: pool }) as unknown as StoreDb);
// Secret values go to Infisical, never to Postgres.
const secrets = cfg.infisical ? createInfisicalSecretProvider(cfg.infisical) : null;
// Skill archives go to a bucket or a directory, never to Postgres: the
// rows there name them by digest.
const skillArchives = cfg.skillsBucket
  ? createGcsSkillArchives({ bucket: cfg.skillsBucket })
  : cfg.skillsDir
    ? createDirectorySkillArchives({ dir: cfg.skillsDir })
    : null;
const skillStorage = cfg.skillsBucket ? `gs://${cfg.skillsBucket}` : (cfg.skillsDir ?? "off");

const app = buildApp({
  store,
  secrets,
  skillArchives,
  authToken: cfg.authToken,
  ping: () => pool.query("SELECT 1"),
});

serve({ fetch: app.fetch, port: cfg.port }, (info) => {
  console.log(
    `api: listening on :${info.port} (auth ${cfg.authToken ? "enabled" : "DISABLED"}, ` +
      `secret store ${secrets ? "Infisical" : "off"}, ` +
      `skill storage ${skillStorage})`,
  );
});
