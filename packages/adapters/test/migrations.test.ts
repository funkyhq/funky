// Shipped migrations are append-only. The migrator records each migration
// by its folder name and never reads a recorded one again, so an edit to a
// shipped file reaches no existing database: `migrate` reports the schema
// current, and the new code then fails against the old schema. Databases
// exist that were created from these files, so a schema change is a new
// migration beside them (migrations/README.md).
//
// Each migration is pinned here by the SHA-256 of its SQL — the hash the
// migrator itself records in __drizzle_migrations — in the PR that adds it;
// from then on it is frozen.
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrations } from "./migrate-store";

const SHIPPED: Record<string, string> = {
  "20260820000000_init": "74a514e227d93b2ce90ca1e1792176aa7e330fd0381c1775c159ddf08b385c63",
  "20261026180444_add_agent_config_setup_commands":
    "7f315fbe305d053e1f37c3086918fac4ca8f31b707f4e781b415e00109739f3b",
  "20261027225858_add_tasks": "506fc1f62cceec5019bf73e7f7ec7621e67ba327a30a67be53a10466515555be",
  "20261027233451_add_tasks_list_scan":
    "b9f5180374a4329f6f87d756afc469793aeebb7433699b765713d61e2ceba81c",
  "20261103212230_add_work_item_finished_at":
    "ede72e6082a55ff71a7a752d3b5f364cc885b047e2cca9628b946007db26fd81",
  "20261105195729_add_agent_config_resources":
    "78a3911f821c913f94507d7acdde4d2883cc4f733c369cf28d6b506f2168ac22",
  "20261110182151_add_usage_events":
    "65b2860356a19c6de83b6ec920f64ac9d673237d7504525c48800be5e78b3937",
  "20261110223950_add_usage_event_kind":
    "99085ccc8ce8171c122916245df13483b808c3f09b8a142ed5f933c7fe279b35",
  "20261117180604_rename_sessions_unarchived_list_scan":
    "f00e903f1c74e18688eeb25281912641c093f51db55abe170935afd883328ea8",
  "20261207181500_add_usage_event_api_key_secret":
    "4ddd8854bb0d8f816e9a839d6c936ff00b9cfaf792878588c40302c0208a964c",
  "20261211000059_add_skills": "18ed05e5c40d6ade2ec7871c2e64e3127ac6f1b2ddfa95d8b5e0d9a88deeaaf0",
  "20261211005948_add_agent_config_skills":
    "b736bd0041b7ecdf924a4d74eb94372e8d6d7d8180bdc7a0ead4b35d4904cd89",
  "20261211011419_add_session_skills":
    "9d87f4b5a2e50f48c0e81a33ef3ff59af352f58971e4e6c9f24a03dda61384f1",
};

const hashes = new Map(migrations.map((m) => [m.name, m.hash]));

describe("shipped migrations", () => {
  it.each(Object.entries(SHIPPED))("%s is unchanged", (name, pinned) => {
    expect(hashes.has(name), `${name} was removed or renamed`).toBe(true);
    expect(
      hashes.get(name),
      `${name} changed after it shipped: revert it, and make the change a new migration (migrations/README.md)`,
    ).toBe(pinned);
  });

  it("pins every migration, each named for the order it applies in", () => {
    for (const { name, hash } of migrations) {
      expect(name, "a migration folder is <yyyyMMddHHmmss>_<snake_case_name>").toMatch(
        /^\d{14}_[a-z0-9_]+$/,
      );
      expect(
        SHIPPED[name],
        `${name} is not pinned: add "${name}": "${hash}" to the end of SHIPPED`,
      ).toBeDefined();
    }
    // SHIPPED is in shipping order — the order deployed databases applied them in.
    expect(
      migrations.map((m) => m.name),
      "a new migration must sort after every shipped one: rename it for the current UTC time",
    ).toEqual(Object.keys(SHIPPED));
  });
});

describe("20261026180444_add_agent_config_setup_commands", () => {
  // One database for both tests, booted once: PGlite takes seconds to
  // start on a CI runner. It is at the init, holding one agent config
  // version saved then, when the migration runs.
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    const at = (name: string) => migrations.find((m) => m.name === name)!;
    for (const chunk of at("20260820000000_init").sql) await db.exec(chunk);
    await db.exec(`
      INSERT INTO agent_configs VALUES ('default', 'a1', 1, now(), NULL);
      INSERT INTO agent_config_versions
        (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, updated_at)
        VALUES ('default', 'a1', 1, '{}', 's', '{}', '{}', '[]', now());
    `);
    for (const chunk of at("20261026180444_add_agent_config_setup_commands").sql) {
      await db.exec(chunk);
    }
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it("gives versions saved before it no setup commands", async () => {
    const { rows } = await db.query("SELECT setup_commands FROM agent_config_versions");
    expect(rows).toEqual([{ setup_commands: [] }]);
  });

  it("leaves no default behind: a write without setup commands is refused", async () => {
    await expect(
      db.exec(`
        INSERT INTO agent_config_versions
          (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, updated_at)
          VALUES ('default', 'a1', 2, '{}', 's', '{}', '{}', '[]', now());
      `),
    ).rejects.toThrow(/setup_commands/);
  });
});

describe("20261105195729_add_agent_config_resources", () => {
  // As above: one database, booted once, at the migration before this one
  // and holding one agent config version saved there.
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    const at = migrations.findIndex((m) => m.name === "20261105195729_add_agent_config_resources");
    for (const migration of migrations.slice(0, at)) {
      for (const chunk of migration.sql) await db.exec(chunk);
    }
    await db.exec(`
      INSERT INTO agent_configs VALUES ('default', 'a1', 1, now(), NULL);
      INSERT INTO agent_config_versions
        (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, setup_commands, updated_at)
        VALUES ('default', 'a1', 1, '{}', 's', '{}', '{}', '[]', '[]', now());
    `);
    for (const chunk of migrations[at]!.sql) await db.exec(chunk);
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it("gives versions saved before it the provider's default size", async () => {
    const { rows } = await db.query("SELECT resources FROM agent_config_versions");
    expect(rows).toEqual([{ resources: {} }]);
  });

  it("leaves no default behind: a write without resources is refused", async () => {
    await expect(
      db.exec(`
        INSERT INTO agent_config_versions
          (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, setup_commands, updated_at)
          VALUES ('default', 'a1', 2, '{}', 's', '{}', '{}', '[]', '[]', now());
      `),
    ).rejects.toThrow(/resources/);
  });
});

describe("20261211005948_add_agent_config_skills", () => {
  // As above: one database, booted once, at the migration before this one
  // and holding one agent config version saved there.
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    const at = migrations.findIndex((m) => m.name === "20261211005948_add_agent_config_skills");
    for (const migration of migrations.slice(0, at)) {
      for (const chunk of migration.sql) await db.exec(chunk);
    }
    await db.exec(`
      INSERT INTO agent_configs VALUES ('default', 'a1', 1, now(), NULL);
      INSERT INTO agent_config_versions
        (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, setup_commands, resources, updated_at)
        VALUES ('default', 'a1', 1, '{}', 's', '{}', '{}', '[]', '[]', '{}', now());
    `);
    for (const chunk of migrations[at]!.sql) await db.exec(chunk);
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it("gives versions saved before it no skills", async () => {
    const { rows } = await db.query("SELECT skills FROM agent_config_versions");
    expect(rows).toEqual([{ skills: [] }]);
  });

  it("leaves no default behind: a write without skills is refused", async () => {
    await expect(
      db.exec(`
        INSERT INTO agent_config_versions
          (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, setup_commands, resources, updated_at)
          VALUES ('default', 'a1', 2, '{}', 's', '{}', '{}', '[]', '[]', '{}', now());
      `),
    ).rejects.toThrow(/skills/);
  });
});

describe("20261211011419_add_session_skills", () => {
  // As above: one database, booted once, at the migration before this one
  // and holding one session created there.
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    const at = migrations.findIndex((m) => m.name === "20261211011419_add_session_skills");
    for (const migration of migrations.slice(0, at)) {
      for (const chunk of migration.sql) await db.exec(chunk);
    }
    await db.exec(`
      INSERT INTO agent_configs VALUES ('default', 'a1', 1, now(), NULL);
      INSERT INTO agent_config_versions
        (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, setup_commands, resources, skills, updated_at)
        VALUES ('default', 'a1', 1, '{}', 's', '{}', '{}', '[]', '[]', '{}', '[]', now());
      INSERT INTO sessions (namespace, id, agent_config_id, agent_config_version, created_at)
        VALUES ('default', 's1', 'a1', 1, now());
    `);
    for (const chunk of migrations[at]!.sql) await db.exec(chunk);
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it("gives sessions created before it no skills", async () => {
    const { rows } = await db.query("SELECT id, skills FROM sessions");
    expect(rows).toEqual([{ id: "s1", skills: [] }]);
  });

  it("leaves no default behind: a write without skills is refused", async () => {
    await expect(
      db.exec(`
        INSERT INTO sessions (namespace, id, agent_config_id, agent_config_version, created_at)
          VALUES ('default', 's2', 'a1', 1, now());
      `),
    ).rejects.toThrow(/skills/);
  });
});

describe("20261110223950_add_usage_event_kind", () => {
  // As above: one database, booted once, at the migration before this one
  // and holding one usage event recorded there.
  let db: PGlite;
  beforeAll(async () => {
    db = new PGlite();
    const at = migrations.findIndex((m) => m.name === "20261110223950_add_usage_event_kind");
    for (const migration of migrations.slice(0, at)) {
      for (const chunk of migration.sql) await db.exec(chunk);
    }
    await db.exec(`
      INSERT INTO agent_configs VALUES ('default', 'a1', 1, now(), NULL);
      INSERT INTO agent_config_versions
        (namespace, agent_config_id, version, inference, system_prompt, network, packages, credentials, setup_commands, resources, updated_at)
        VALUES ('default', 'a1', 1, '{}', 's', '{}', '{}', '[]', '[]', '{}', now());
      INSERT INTO sessions (namespace, id, agent_config_id, agent_config_version, created_at)
        VALUES ('default', 's1', 'a1', 1, now());
      INSERT INTO usage_events
        (namespace, session_id, id, entry_id, provider, model, usage, created_at, next_attempt_at)
        VALUES ('default', 's1', 'e1', 'entry1', 'anthropic', 'm', '{}', now(), now());
    `);
    for (const chunk of migrations[at]!.sql) await db.exec(chunk);
  }, 60_000);
  afterAll(async () => {
    await db?.close();
  });

  it("makes events recorded before it tokens events", async () => {
    const { rows } = await db.query("SELECT id, kind FROM usage_events");
    expect(rows).toEqual([{ id: "e1", kind: "tokens" }]);
  });

  it("leaves no default behind: a write without a kind is refused", async () => {
    await expect(
      db.exec(`
        INSERT INTO usage_events
          (namespace, session_id, id, entry_id, provider, model, usage, created_at, next_attempt_at)
          VALUES ('default', 's1', 'e2', 'entry2', 'anthropic', 'm', '{}', now(), now());
      `),
    ).rejects.toThrow(/kind/);
  });

  it("refuses an event missing its kind's fields", async () => {
    await expect(
      db.exec(`
        INSERT INTO usage_events (namespace, session_id, id, kind, created_at, next_attempt_at)
          VALUES ('default', 's1', 'e3', 'runtime', now(), now());
      `),
    ).rejects.toThrow(/usage_events_kind_fields/);
    await expect(
      db.exec(`
        INSERT INTO usage_events (namespace, session_id, id, kind, created_at, next_attempt_at)
          VALUES ('default', 's1', 'e4', 'tokens', now(), now());
      `),
    ).rejects.toThrow(/usage_events_kind_fields/);
  });
});
