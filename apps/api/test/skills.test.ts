// The skills routes over the real store (PGlite) and the directory
// archive adapter in a temp dir. The store and the adapter meet their
// contracts in their own conformance runs (packages/adapters); what an
// archive must be is skill-archive.test.ts. Here, the routes: an upload
// becoming a skill or a version of one, what is stored where and in
// what order, the wire shapes, namespace scoping, and the answer when
// no skill storage is configured.
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { packTar } from "modern-tar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDirectorySkillArchives, createPgStore, type StoreDb } from "@funky/adapters";
import type { SkillArchives, Store } from "@funky/agent";
import { migrateStore } from "../../../packages/adapters/test/migrate-store";
import { buildApp } from "../src/app";
import { MAX_SKILL_BYTES } from "../src/skill-archive";
import { type App, get, makeApp } from "./helpers";

let client: PGlite;
let store: Store;
let dir: string;
let archives: SkillArchives;
let app: App;

const appWith = (skillArchives: SkillArchives | null) =>
  buildApp({ store, secrets: null, skillArchives, authToken: null, ping: async () => ({}) });

beforeAll(async () => {
  client = new PGlite();
  await migrateStore(client);
  store = createPgStore(drizzle({ client }) as unknown as StoreDb);
  dir = mkdtempSync(join(tmpdir(), "funky-skills-routes-"));
  archives = createDirectorySkillArchives({ dir });
  app = appWith(archives);
});

afterAll(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A skill archive: SKILL.md with this name and description, and one
 *  more file whose text makes two archives of one skill differ. */
async function archiveOf(
  name: string,
  description = `What ${name} does. Use when it is needed.`,
  script = "echo hi\n",
): Promise<Uint8Array<ArrayBuffer>> {
  const files = {
    "SKILL.md": `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    "scripts/run.sh": script,
  };
  const tar = await packTar(
    Object.entries(files).map(([path, text]) => {
      const body = new TextEncoder().encode(text);
      return { header: { name: path, type: "file" as const, size: body.byteLength }, body };
    }),
  );
  return new Uint8Array(gzipSync(tar));
}

/** POST raw bytes, the way an upload arrives. */
const upload = (target: App, path: string, body: Uint8Array<ArrayBuffer>) =>
  target.request(path, {
    method: "POST",
    headers: { "content-type": "application/gzip" },
    body,
  });

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Every archive file in the directory, across namespaces. */
const storedArchives = () =>
  readdirSync(dir).flatMap((namespace) => readdirSync(join(dir, namespace)));

/** Upload a new skill and return its wire resource. */
async function create(name: string, namespace = "default") {
  const res = await upload(app, `/v1/skills?namespace=${namespace}`, await archiveOf(name));
  expect(res.status).toBe(201);
  return res.json();
}

describe("POST /v1/skills", () => {
  it("makes a skill at version 1 from the archive, named by its SKILL.md, 201", async () => {
    const archive = await archiveOf("linear-report", "Report progress to Linear.");
    const res = await upload(app, "/v1/skills", archive);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({
      id: expect.any(String),
      namespace: "default",
      name: "linear-report",
      description: "Report progress to Linear.",
      archive: sha256(archive),
      version: 1,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    // The bytes that were sent are the bytes that are kept.
    const stored = await archives.get({ namespace: "default", digest: body.archive });
    expect(Buffer.from(stored!).equals(archive)).toBe(true);
    expect(await (await get(app, `/v1/skills/${body.id}`)).json()).toEqual(body);
  });

  it("makes a second skill when the name is already in use: names are not unique", async () => {
    const first = await create("twice");
    const second = await create("twice");
    expect(second.id).not.toBe(first.id);
    expect(second.version).toBe(1);
  });

  it("answers 400 with the reason, and keeps nothing, when the body is not a skill", async () => {
    const before = storedArchives().length;
    const listed = (await (await get(app, "/v1/skills?limit=100")).json()).data.length;

    const notGzip = await upload(app, "/v1/skills", new TextEncoder().encode("not an archive"));
    expect(notGzip.status).toBe(400);
    const body = await notGzip.json();
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toMatch(/gzip/);

    const badName = await upload(app, "/v1/skills", await archiveOf("Not_A_Name"));
    expect(badName.status).toBe(400);
    expect((await badName.json()).error.message).toMatch(/name/);

    const empty = await app.request("/v1/skills", { method: "POST" });
    expect(empty.status).toBe(400);

    expect(storedArchives().length).toBe(before);
    expect((await (await get(app, "/v1/skills?limit=100")).json()).data.length).toBe(listed);
  });

  it("answers 413 to a body over the size limit", async () => {
    const res = await upload(app, "/v1/skills", new Uint8Array(MAX_SKILL_BYTES + 1));
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toBe("a skill archive is at most 30 MiB");
  });

  it("rejects a malformed namespace with 400", async () => {
    const res = await upload(app, "/v1/skills?namespace=a/b", await archiveOf("scoped"));
    expect(res.status).toBe(400);
  });

  it("answers 500 and makes no skill when the archive can't be stored", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken = appWith(createDirectorySkillArchives({ dir: join(dir, "not-mounted") }));
      const res = await upload(broken, "/v1/skills?namespace=unstored", await archiveOf("lost"));
      expect(res.status).toBe(500);
      expect((await res.json()).error.type).toBe("api_error");
      expect(await store.listSkills({ namespace: "unstored", limit: 10 })).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });
});

describe("POST /v1/skills/:id", () => {
  it("adds the next version, 200, and leaves the earlier one readable", async () => {
    const v1 = await create("versioned");
    const next = await archiveOf("versioned", "A new description.", "echo two\n");
    const res = await upload(app, `/v1/skills/${v1.id}`, next);
    expect(res.status).toBe(200);
    const v2 = await res.json();
    expect(v2).toEqual({
      ...v1,
      description: "A new description.",
      archive: sha256(next),
      version: 2,
      updatedAt: expect.any(String),
    });
    expect(v2.archive).not.toBe(v1.archive);

    expect(await (await get(app, `/v1/skills/${v1.id}`)).json()).toEqual(v2);
    const old = await (await get(app, `/v1/skills/${v1.id}?version=1`)).json();
    expect(old).toMatchObject({ version: 1, description: v1.description, archive: v1.archive });
    // Both versions' bytes are still there.
    for (const digest of [v1.archive, v2.archive]) {
      expect(await archives.get({ namespace: "default", digest })).toBeDefined();
    }
  });

  it("adds a version even when the archive is the one already stored", async () => {
    const archive = await archiveOf("same-bytes");
    const v1 = await (await upload(app, "/v1/skills", archive)).json();
    const v2 = await (await upload(app, `/v1/skills/${v1.id}`, archive)).json();
    expect(v2).toMatchObject({ version: 2, archive: v1.archive });
  });

  it("answers 409 and adds no version when SKILL.md names another skill", async () => {
    const skill = await create("keeps-its-name");
    const before = storedArchives().length;
    const res = await upload(app, `/v1/skills/${skill.id}`, await archiveOf("another-name"));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error.type).toBe("conflict_error");
    expect(body.error.message).toContain("keeps-its-name");
    expect(body.error.message).toContain("another-name");
    expect((await (await get(app, `/v1/skills/${skill.id}`)).json()).version).toBe(1);
    expect(storedArchives().length).toBe(before);
  });

  it("answers 400 and adds no version when the body is not a skill", async () => {
    const skill = await create("stays-at-one");
    const res = await upload(app, `/v1/skills/${skill.id}`, new TextEncoder().encode("nope"));
    expect(res.status).toBe(400);
    expect((await (await get(app, `/v1/skills/${skill.id}`)).json()).version).toBe(1);
  });

  it("answers 404, and stores nothing, for an unknown id or another namespace's skill", async () => {
    const skill = await create("mine", "acme");
    const before = storedArchives().length;
    const archive = await archiveOf("mine", "Other bytes.", "echo other\n");

    const unknown = await upload(app, "/v1/skills/skill_nope?namespace=acme", archive);
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error.message).toBe("no skill skill_nope");

    const foreign = await upload(app, `/v1/skills/${skill.id}?namespace=other`, archive);
    expect(foreign.status).toBe(404);

    expect(storedArchives().length).toBe(before);
    expect((await (await get(app, `/v1/skills/${skill.id}?namespace=acme`)).json()).version).toBe(
      1,
    );
  });

  it("answers 413 to a body over the size limit", async () => {
    const skill = await create("bounded");
    const res = await upload(app, `/v1/skills/${skill.id}`, new Uint8Array(MAX_SKILL_BYTES + 1));
    expect(res.status).toBe(413);
  });
});

describe("GET /v1/skills/:id", () => {
  it("answers 404 for an unknown id", async () => {
    const res = await get(app, "/v1/skills/skill_nope");
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.type).toBe("not_found_error");
    expect(body.error.message).toBe("no skill skill_nope");
  });

  it("answers 404 for a version the skill never had, saying which", async () => {
    const skill = await create("one-version");
    const res = await get(app, `/v1/skills/${skill.id}?version=2`);
    expect(res.status).toBe(404);
    expect((await res.json()).error.message).toBe(`no skill ${skill.id} at version 2`);
  });

  it("rejects a version that is not a positive integer with 400", async () => {
    const skill = await create("strict-version");
    for (const version of ["0", "-1", "1.5", "latest", "01", "99999999999"]) {
      const res = await get(app, `/v1/skills/${skill.id}?version=${version}`);
      expect(res.status, version).toBe(400);
    }
  });

  it("does not read across namespaces", async () => {
    const skill = await create("private", "acme");
    expect((await get(app, `/v1/skills/${skill.id}?namespace=acme`)).status).toBe(200);
    expect((await get(app, `/v1/skills/${skill.id}?namespace=other`)).status).toBe(404);
    expect((await get(app, `/v1/skills/${skill.id}`)).status).toBe(404);
  });
});

describe("GET /v1/skills", () => {
  it("pages a namespace's skills newest first, each at its latest version", async () => {
    const ns = "paging";
    const a = await create("skill-a", ns);
    const b = await create("skill-b", ns);
    const c = await create("skill-c", ns);
    const a2 = await (
      await upload(app, `/v1/skills/${a.id}?namespace=${ns}`, await archiveOf("skill-a", "Second."))
    ).json();

    const first = await (await get(app, `/v1/skills?namespace=${ns}&limit=2`)).json();
    expect(first).toEqual({ data: [c, b], hasMore: true, lastId: b.id });

    const second = await (
      await get(app, `/v1/skills?namespace=${ns}&limit=2&after=${first.lastId}`)
    ).json();
    expect(second).toEqual({ data: [a2], hasMore: false, lastId: a.id });
  });

  it("answers an empty page for a namespace with no skills", async () => {
    const res = await get(app, "/v1/skills?namespace=nobody");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [], hasMore: false });
  });

  it("rejects an unknown cursor and an out-of-range limit with 400", async () => {
    const cursor = await get(app, "/v1/skills?after=skill_nope");
    expect(cursor.status).toBe(400);
    expect((await cursor.json()).error.message).toMatch(/unknown cursor/);
    expect((await get(app, "/v1/skills?limit=0")).status).toBe(400);
    expect((await get(app, "/v1/skills?limit=101")).status).toBe(400);
  });
});

describe("with no skill storage configured", () => {
  it("answers every skills route with a 404 that says so", async () => {
    const off = makeApp();
    const responses = [
      await get(off, "/v1/skills"),
      await get(off, "/v1/skills/skill_1"),
      await upload(off, "/v1/skills", await archiveOf("unkept")),
      await upload(off, "/v1/skills/skill_1", await archiveOf("unkept")),
    ];
    for (const res of responses) {
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.error.type).toBe("not_found_error");
      expect(body.error.message).toBe(
        "no skill storage configured: set FUNKY_SKILLS_DIR or FUNKY_SKILLS_BUCKET",
      );
    }
  });
});
