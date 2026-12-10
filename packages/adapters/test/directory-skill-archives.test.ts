// The directory SkillArchives: the conformance suite over a fresh
// directory per test, plus what only this adapter has — a real folder
// whose contents, and whose absence, it has to get right.

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createDirectorySkillArchives } from "../src/skills/directory";
import { describeSkillArchivesConformance } from "./skill-archives-conformance";

const made: string[] = [];

/** A fresh, empty directory, removed after the test. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "funky-skill-archives-"));
  made.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

const bytes = (text: string) => new TextEncoder().encode(text);
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Every file under `dir`, as paths relative to it, sorted. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

describeSkillArchivesConformance("directory", async () =>
  createDirectorySkillArchives({ dir: await tempDir() }),
);

describe("createDirectorySkillArchives", () => {
  test("keeps an archive at <SHA-256 of the namespace>/<digest>, and nothing else", async () => {
    const dir = await tempDir();
    const archives = createDirectorySkillArchives({ dir });

    const digest = await archives.put("default", bytes("a skill"));

    expect(await filesUnder(dir)).toEqual([join(sha256("default"), digest)]);
    expect(await readFile(join(dir, sha256("default"), digest), "utf8")).toBe("a skill");
  });

  test("reads from one instance what another wrote to the same directory", async () => {
    // The api and the worker: two processes, one mounted directory.
    const dir = await tempDir();
    const digest = await createDirectorySkillArchives({ dir }).put("default", bytes("a skill"));

    const got = await createDirectorySkillArchives({ dir }).get({ namespace: "default", digest });
    expect(got && Buffer.from(got).toString()).toBe("a skill");
  });

  test("writes nothing outside its directory, whatever the namespace", async () => {
    const outer = await tempDir();
    const dir = join(outer, "archives");
    await mkdir(dir);
    const archives = createDirectorySkillArchives({ dir });

    for (const namespace of ["..", "../..", "../escaped", "/tmp/escaped", "a/../../escaped"]) {
      await archives.put(namespace, bytes(`the skill of ${namespace}`));
    }

    const written = await filesUnder(outer);
    expect(written).toHaveLength(5);
    for (const file of written) expect(file.startsWith(`archives/`)).toBe(true);
  });

  test("does not serve a file a dead writer left half written", async () => {
    const dir = await tempDir();
    const archives = createDirectorySkillArchives({ dir });
    const digest = await archives.put("default", bytes("a skill"));
    const half = bytes("half of another ski");
    await writeFile(join(dir, sha256("default"), ".partial-left-behind"), half);

    await expect(
      archives.get({ namespace: "default", digest: sha256(bytes("half of another skill")) }),
    ).resolves.toBeUndefined();
    await expect(archives.get({ namespace: "default", digest })).resolves.toBeDefined();
  });

  test("rejects both calls when its directory does not exist, and does not create it", async () => {
    // A mount that isn't there must not read as "no such archive", nor
    // take uploads onto the container's own disk.
    const outer = await tempDir();
    const dir = join(outer, "not-mounted");
    const archives = createDirectorySkillArchives({ dir });
    const missing = `skill archives: the directory ${dir} does not exist`;

    await expect(archives.put("default", bytes("a skill"))).rejects.toThrow(missing);
    await expect(
      archives.get({ namespace: "default", digest: sha256(bytes("a skill")) }),
    ).rejects.toThrow(missing);
    expect(await readdir(outer)).toEqual([]);
  });

  test("resolves undefined, not an error, in a directory nothing was put in yet", async () => {
    const archives = createDirectorySkillArchives({ dir: await tempDir() });

    await expect(
      archives.get({ namespace: "default", digest: sha256(bytes("a skill")) }),
    ).resolves.toBeUndefined();
  });
});
