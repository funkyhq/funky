// The GCS SkillArchives: the conformance suite over a stand-in for the
// storage API, plus what only this adapter has — the requests it sends,
// what it makes of the answers, and where its access token comes from.
//
// The stand-in answers the way this file's author read the API's
// documentation. gcs-live.test.ts runs the same suite against the real
// service or an emulator.

import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { createGcsSkillArchives } from "../src/skills/gcs";
import { describeSkillArchivesConformance } from "./skill-archives-conformance";

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

const TOKEN = "test-token";
const METADATA_HOST = "metadata.google.internal";

interface Seen {
  method: string;
  url: URL;
  headers: Headers;
}

/** The storage JSON API, as far as the adapter uses it: buckets of
 *  objects, an upload that can be create-only, a download, a listing. */
function fakeGcs(bucketNames: string[] = ["archives"]) {
  const buckets = new Map(bucketNames.map((name) => [name, new Map<string, Uint8Array>()]));
  const seen: Seen[] = [];
  /** Answers to give instead of the real ones, in order. */
  const forced: Response[] = [];
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const notFound = (what: string) => json(404, { error: { code: 404, message: what } });

  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const method = init.method ?? "GET";
    if (url.hostname === METADATA_HOST) throw new Error("the metadata server was asked");
    seen.push({ method, url, headers });
    // An upload is stored only once all of it has arrived, like the real one.
    const body = init.body === undefined ? undefined : new Uint8Array(init.body as ArrayBuffer);
    if (forced.length > 0) return forced.shift()!;
    if (headers.get("authorization") !== `Bearer ${TOKEN}`) {
      return json(401, { error: { code: 401, message: "Invalid Credentials" } });
    }

    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    if (upload && method === "POST") {
      const objects = buckets.get(decodeURIComponent(upload[1]!));
      if (!objects) return notFound("The specified bucket does not exist.");
      const name = url.searchParams.get("name")!;
      if (url.searchParams.get("ifGenerationMatch") === "0" && objects.has(name)) {
        return json(412, { error: { code: 412, message: "conditionNotMet" } });
      }
      await Promise.resolve();
      objects.set(name, body!.slice());
      return json(200, { kind: "storage#object", name });
    }
    const object = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
    if (object && method === "GET" && url.searchParams.get("alt") === "media") {
      const objects = buckets.get(decodeURIComponent(object[1]!));
      if (!objects) return notFound("The specified bucket does not exist.");
      const stored = objects.get(decodeURIComponent(object[2]!));
      if (!stored) return notFound(`No such object: ${object[1]}/${object[2]}`);
      return new Response(stored.slice());
    }
    const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    if (listing && method === "GET") {
      if (!buckets.has(decodeURIComponent(listing[1]!))) {
        return notFound("The specified bucket does not exist.");
      }
      return json(200, { kind: "storage#objects" });
    }
    return json(400, { error: { code: 400, message: `not part of the fake: ${method} ${url}` } });
  }) as typeof globalThis.fetch;

  return { fetch, buckets, seen, forced };
}

const archivesOver = (gcs: ReturnType<typeof fakeGcs>, bucket = "archives") =>
  createGcsSkillArchives({ bucket, fetch: gcs.fetch, accessToken: async () => TOKEN });

describeSkillArchivesConformance("gcs (stand-in)", async () => archivesOver(fakeGcs()));

describe("createGcsSkillArchives", () => {
  test("keeps an archive as the object <SHA-256 of the namespace>/<digest>, and nothing else", async () => {
    const gcs = fakeGcs();
    const digest = await archivesOver(gcs).put("default", bytes("a skill"));

    const objects = gcs.buckets.get("archives")!;
    expect([...objects.keys()]).toEqual([`${sha256("default")}/${digest}`]);
    expect(Buffer.from(objects.get(`${sha256("default")}/${digest}`)!).toString()).toBe("a skill");
  });

  test("uploads create-only, as opaque bytes, to the storage API", async () => {
    const gcs = fakeGcs();
    await archivesOver(gcs).put("default", bytes("a skill"));

    const [upload] = gcs.seen;
    expect(gcs.seen).toHaveLength(1);
    expect(upload!.method).toBe("POST");
    expect(upload!.url.origin + upload!.url.pathname).toBe(
      "https://storage.googleapis.com/upload/storage/v1/b/archives/o",
    );
    expect(Object.fromEntries(upload!.url.searchParams)).toEqual({
      uploadType: "media",
      ifGenerationMatch: "0",
      name: `${sha256("default")}/${sha256(bytes("a skill"))}`,
    });
    expect(upload!.headers.get("content-type")).toBe("application/octet-stream");
    expect(upload!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("takes the storage's refusal to overwrite as success, and overwrites nothing", async () => {
    const gcs = fakeGcs();
    const archives = archivesOver(gcs);
    const digest = await archives.put("default", bytes("a skill"));
    const name = `${sha256("default")}/${digest}`;
    // Whatever is under the name stays: the writer may not have the
    // permission an overwrite needs.
    const stored = gcs.buckets.get("archives")!.get(name);

    await expect(archives.put("default", bytes("a skill"))).resolves.toBe(digest);
    expect(gcs.buckets.get("archives")!.get(name)).toBe(stored);
  });

  test("names the object in one path segment when it downloads", async () => {
    const gcs = fakeGcs();
    const archives = archivesOver(gcs);
    const digest = await archives.put("default", bytes("a skill"));
    gcs.seen.length = 0;

    await archives.get({ namespace: "default", digest });

    expect(gcs.seen).toHaveLength(1);
    expect(gcs.seen[0]!.url.href).toBe(
      `https://storage.googleapis.com/storage/v1/b/archives/o/${sha256("default")}%2F${digest}?alt=media`,
    );
  });

  test("reads from one instance what another wrote to the same bucket", async () => {
    // The api and the worker: two processes, one bucket.
    const gcs = fakeGcs();
    const digest = await archivesOver(gcs).put("default", bytes("a skill"));

    const got = await archivesOver(gcs).get({ namespace: "default", digest });
    expect(got && Buffer.from(got).toString()).toBe("a skill");
  });

  test("keeps two buckets apart", async () => {
    const gcs = fakeGcs(["archives", "other"]);
    const digest = await archivesOver(gcs, "archives").put("default", bytes("a skill"));

    await expect(
      archivesOver(gcs, "other").get({ namespace: "default", digest }),
    ).resolves.toBeUndefined();
  });

  test("asks nothing for a digest that is not one", async () => {
    const gcs = fakeGcs();

    await expect(
      archivesOver(gcs).get({ namespace: "default", digest: "../other" }),
    ).resolves.toBeUndefined();
    expect(gcs.seen).toHaveLength(0);
  });

  test("resolves undefined, not an error, in a bucket nothing was put in yet", async () => {
    const gcs = fakeGcs();

    await expect(
      archivesOver(gcs).get({ namespace: "default", digest: sha256(bytes("a skill")) }),
    ).resolves.toBeUndefined();
    // The 404, then the listing that says the bucket is there.
    expect(gcs.seen.map((r) => r.url.pathname)).toEqual([
      expect.stringContaining("/storage/v1/b/archives/o/"),
      "/storage/v1/b/archives/o",
    ]);
  });

  test("rejects both calls when its bucket does not exist", async () => {
    // A 404 for the bucket must not read as "no such archive".
    const archives = archivesOver(fakeGcs(), "not-there");
    const missing = "skill archives: the bucket not-there does not exist";

    await expect(archives.put("default", bytes("a skill"))).rejects.toThrow(missing);
    await expect(
      archives.get({ namespace: "default", digest: sha256(bytes("a skill")) }),
    ).rejects.toThrow(missing);
  });

  test.each([
    [401, "Invalid Credentials"],
    [403, "does not have storage.objects.create access"],
    [429, "rateLimitExceeded"],
    [500, "backendError"],
    [503, "Service Unavailable"],
  ])("rejects, and never resolves undefined, when the storage answers %i", async (status, said) => {
    const gcs = fakeGcs();
    const archives = archivesOver(gcs);
    const digest = await archives.put("default", bytes("a skill"));
    const answer = () => new Response(JSON.stringify({ error: { message: said } }), { status });

    gcs.forced.push(answer());
    await expect(archives.put("default", bytes("another skill"))).rejects.toThrow(
      `skill archives: the bucket archives answered ${status} to an upload: `,
    );
    gcs.forced.push(answer());
    await expect(archives.get({ namespace: "default", digest })).rejects.toThrow(
      new RegExp(`answered ${status} to a download: .*${said}`),
    );
    // An object that is not there, and a listing that cannot say why.
    gcs.forced.push(new Response("{}", { status: 404 }), answer());
    await expect(archives.get({ namespace: "default", digest })).rejects.toThrow(
      `answered ${status} to a listing`,
    );
  });

  test("rejects when the storage cannot be reached", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    const archives = createGcsSkillArchives({
      bucket: "archives",
      fetch: down,
      accessToken: async () => TOKEN,
    });

    await expect(archives.put("default", bytes("a skill"))).rejects.toThrow("fetch failed");
    await expect(
      archives.get({ namespace: "default", digest: sha256(bytes("a skill")) }),
    ).rejects.toThrow("fetch failed");
  });

  test("talks to another origin when given one", async () => {
    const gcs = fakeGcs();
    const archives = createGcsSkillArchives({
      bucket: "archives",
      baseUrl: "http://localhost:4443/",
      fetch: gcs.fetch,
      accessToken: async () => TOKEN,
    });

    await archives.put("default", bytes("a skill"));
    expect(gcs.seen[0]!.url.origin).toBe("http://localhost:4443");
    expect(gcs.seen[0]!.url.pathname).toBe("/upload/storage/v1/b/archives/o");
  });
});

describe("the default access token", () => {
  /** A metadata server handing out token-1, token-2, …, each good for
   *  `expiresIn` seconds, in front of the storage stand-in. */
  function withMetadata(expiresIn = 3600) {
    const gcs = fakeGcs();
    const asked: Headers[] = [];
    const used: (string | null)[] = [];
    let release: (() => void) | undefined;
    const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.hostname !== METADATA_HOST) {
        used.push(new Headers(init.headers).get("authorization"));
        return gcs.fetch(input, { ...init, headers: { authorization: `Bearer ${TOKEN}` } });
      }
      expect(url.href).toBe(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      );
      asked.push(new Headers(init.headers));
      const n = asked.length;
      if (release === undefined) await new Promise<void>((resolve) => (release = resolve));
      return new Response(
        JSON.stringify({ access_token: `token-${n}`, expires_in: expiresIn, token_type: "Bearer" }),
      );
    }) as typeof globalThis.fetch;
    let now = 1_000_000;
    const archives = createGcsSkillArchives({ bucket: "archives", fetch, now: () => now });
    return {
      archives,
      asked,
      used,
      /** Let the metadata server answer: now and from here on. */
      answer: () => (release ? release() : (release = () => {})),
      advance: (ms: number) => (now += ms),
    };
  }

  test("comes from the metadata server, and is kept for later requests", async () => {
    const m = withMetadata();
    m.answer();

    await m.archives.put("default", bytes("a skill"));
    await m.archives.put("default", bytes("another skill"));
    await m.archives.get({ namespace: "default", digest: sha256(bytes("a skill")) });

    expect(m.asked).toHaveLength(1);
    expect(m.asked[0]!.get("metadata-flavor")).toBe("Google");
    expect(m.used).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-1"]);
  });

  test("is fetched once for requests that start together", async () => {
    const m = withMetadata();

    const puts = [1, 2, 3].map((i) => m.archives.put("default", bytes(`skill ${i}`)));
    await new Promise((resolve) => setTimeout(resolve, 10));
    m.answer();
    await Promise.all(puts);

    expect(m.asked).toHaveLength(1);
    expect(m.used).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-1"]);
  });

  test("is replaced a minute before it expires, and not sooner", async () => {
    const m = withMetadata(3600);
    m.answer();
    await m.archives.put("default", bytes("skill 1"));

    m.advance(3600_000 - 61_000);
    await m.archives.put("default", bytes("skill 2"));
    expect(m.used.at(-1)).toBe("Bearer token-1");

    m.advance(2_000);
    await m.archives.put("default", bytes("skill 3"));
    expect(m.used.at(-1)).toBe("Bearer token-2");
    expect(m.asked).toHaveLength(2);
  });

  test("is not asked for when a token source is given", async () => {
    // fakeGcs throws if the metadata server is asked.
    const gcs = fakeGcs();
    await expect(archivesOver(gcs).put("default", bytes("a skill"))).resolves.toBeDefined();
  });

  test("rejects with what is missing where there is no metadata server", async () => {
    const offGoogle = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    const archives = createGcsSkillArchives({ bucket: "archives", fetch: offGoogle });

    await expect(archives.put("default", bytes("a skill"))).rejects.toThrow(
      "skill archives: no access token, the metadata server cannot be reached",
    );
  });

  test.each([
    ["an error status", new Response("no service account", { status: 404 }), "answered 404"],
    [
      "no token in the answer",
      new Response("{}"),
      "no access token in the metadata server's answer",
    ],
  ])(
    "rejects on %s from the metadata server, and asks again next time",
    async (_what, bad, said) => {
      const answers = [
        bad,
        new Response(JSON.stringify({ access_token: TOKEN, expires_in: 3600 })),
      ];
      const gcs = fakeGcs();
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
        new URL(String(input)).hostname === METADATA_HOST
          ? answers.shift()!
          : gcs.fetch(input, init)) as typeof globalThis.fetch;
      const archives = createGcsSkillArchives({ bucket: "archives", fetch });

      await expect(archives.put("default", bytes("a skill"))).rejects.toThrow(said);
      await expect(archives.put("default", bytes("a skill"))).resolves.toBeDefined();
    },
  );
});
