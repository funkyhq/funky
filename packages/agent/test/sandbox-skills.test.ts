// A session's skills on their way into its sandbox. resolveSkills over a
// fake store and fake skill storage: each skill read at the version the
// session holds, its files by the digest that version names; what can
// never be had is a SandboxProvisionError (the run ends), and any other
// failure passes through untyped (the driver retries the bind).
// installSkills over a sandbox that is a folder on this machine with a
// real shell, so what is proven is the command itself: the archive
// `tar -czf` makes of a skill's folder ends up as that folder.

import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { Skill, SkillVersionRef } from "@funky/core";
import { installSkills, resolveSkills, SKILLS_DIR } from "../src/driver/sandbox-skills";
import { type Sandbox, SandboxProvisionError } from "../src/ports/sandbox-provider";
import type { SkillArchiveRef, SkillArchives } from "../src/ports/skill-archives";

const digestOf = (n: number) => String(n).repeat(64);
const bytes = (text: string) => new TextEncoder().encode(text);

/** A store holding these skill versions, recording each read. */
function fakeStore(rows: Pick<Skill, "skillId" | "version" | "name" | "archive">[]) {
  const reads: SkillVersionRef[] = [];
  return {
    reads,
    getSkill: async (ref: SkillVersionRef) => {
      reads.push(ref);
      const row = rows.find(
        (each) =>
          ref.namespace === "acme" && each.skillId === ref.skillId && each.version === ref.version,
      );
      if (row === undefined) return undefined;
      return {
        namespace: "acme",
        description: "What it does.",
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
        ...row,
      } satisfies Skill;
    },
  };
}

/** Skill storage holding these archives by digest, in namespace acme. */
function fakeArchives(stored: Record<string, Uint8Array>, failure?: Error) {
  const reads: SkillArchiveRef[] = [];
  const archives: SkillArchives = {
    put: async () => {
      throw new Error("not used");
    },
    get: async (ref) => {
      reads.push(ref);
      if (failure) throw failure;
      return ref.namespace === "acme" ? stored[ref.digest] : undefined;
    },
  };
  return { archives, reads };
}

describe("resolveSkills", () => {
  const REPORT = { skillId: "sk1", version: 2, name: "linear-report", archive: digestOf(2) };
  const REVIEW = { skillId: "sk2", version: 1, name: "code-review", archive: digestOf(1) };

  test("reads each skill at the session's version, and its files by that version's digest", async () => {
    const store = fakeStore([
      { ...REPORT, version: 1, archive: digestOf(9) },
      REPORT,
      REVIEW,
      { ...REVIEW, version: 2, archive: digestOf(8) },
    ]);
    const { archives, reads } = fakeArchives({
      [digestOf(2)]: bytes("report v2"),
      [digestOf(1)]: bytes("review v1"),
      [digestOf(9)]: bytes("report v1"),
      [digestOf(8)]: bytes("review v2"),
    });

    const skills = await resolveSkills(store, archives, {
      namespace: "acme",
      skills: [
        { skillId: "sk1", version: 2 },
        { skillId: "sk2", version: 1 },
      ],
    });
    // In the session's order, each with its own version's files.
    expect(skills).toEqual([
      { name: "linear-report", archive: bytes("report v2") },
      { name: "code-review", archive: bytes("review v1") },
    ]);
    expect(store.reads).toEqual([
      { namespace: "acme", skillId: "sk1", version: 2 },
      { namespace: "acme", skillId: "sk2", version: 1 },
    ]);
    expect(reads).toEqual([
      { namespace: "acme", digest: digestOf(2) },
      { namespace: "acme", digest: digestOf(1) },
    ]);
  });

  test("reads nothing for a session without skills, with or without skill storage", async () => {
    const store = fakeStore([REPORT]);
    const { archives, reads } = fakeArchives({});
    expect(await resolveSkills(store, archives, { namespace: "acme", skills: [] })).toEqual([]);
    expect(await resolveSkills(store, null, { namespace: "acme", skills: [] })).toEqual([]);
    expect(store.reads).toEqual([]);
    expect(reads).toEqual([]);
  });

  test("ends the run when the worker has no skill storage", async () => {
    const store = fakeStore([REPORT]);
    const failure = await resolveSkills(store, null, {
      namespace: "acme",
      skills: [{ skillId: "sk1", version: 2 }],
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProvisionError);
    expect((failure as Error).message).toBe(
      "no skill storage configured: the session's skills need one",
    );
    expect(store.reads).toEqual([]);
  });

  test("ends the run when a skill's files are not in skill storage, naming the skill", async () => {
    const store = fakeStore([REPORT, REVIEW]);
    const { archives } = fakeArchives({ [digestOf(1)]: bytes("review v1") });
    const failure = await resolveSkills(store, archives, {
      namespace: "acme",
      skills: [
        { skillId: "sk2", version: 1 },
        { skillId: "sk1", version: 2 },
      ],
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProvisionError);
    expect((failure as Error).message).toBe(
      "the files of skill linear-report (sk1 at version 2) are not in skill storage",
    );
  });

  test("ends the run when the store has no such skill version", async () => {
    const store = fakeStore([REPORT]);
    const { archives, reads } = fakeArchives({ [digestOf(2)]: bytes("report v2") });
    const failure = await resolveSkills(store, archives, {
      namespace: "acme",
      skills: [{ skillId: "sk1", version: 3 }],
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProvisionError);
    expect((failure as Error).message).toBe("skill sk1 at version 3 is not in the store");
    expect(reads).toEqual([]);
  });

  test("passes any other failure through, for the bind to be retried", async () => {
    const outage = new Error("EIO: i/o error, read");
    const { archives } = fakeArchives({}, outage);
    const failure = await resolveSkills(fakeStore([REPORT]), archives, {
      namespace: "acme",
      skills: [{ skillId: "sk1", version: 2 }],
    }).catch((error: unknown) => error);
    expect(failure).toBe(outage);
    expect(failure).not.toBeInstanceOf(SandboxProvisionError);
  });
});

describe("installSkills", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const tempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    roots.push(dir);
    return dir;
  };

  /** A sandbox that is a folder here: commands run in a real shell with
   *  the folder as the workspace root, and files are written to disk. */
  function localSandbox() {
    const root = tempDir("funky-sandbox-");
    const commands: string[] = [];
    const written: string[] = [];
    const sandbox: Pick<Sandbox, "writeFile" | "run"> = {
      writeFile: async (path, data) => {
        written.push(path);
        const target = path.startsWith("/") ? path : join(root, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, data);
      },
      run: async (command) => {
        commands.push(command);
        const done = spawnSync("sh", ["-c", command], { cwd: root, encoding: "utf8" });
        return { stdout: done.stdout, stderr: done.stderr, exitCode: done.status ?? 1 };
      },
    };
    return { sandbox, root, commands, written };
  }

  /** The archive an upload is: `tar -czf` of the contents of a folder
   *  holding these files. A path ending in .sh is made executable. */
  function archiveOf(files: Record<string, string>): Uint8Array {
    const folder = tempDir("funky-skill-src-");
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), text);
      if (path.endsWith(".sh")) chmodSync(join(folder, path), 0o755);
    }
    return new Uint8Array(execFileSync("tar", ["-czf", "-", "-C", folder, "."]));
  }

  // A name of this run's own: the upload passes through the real /tmp.
  const unique = (name: string) => `${name}-${randomUUID().slice(0, 8)}`;

  test("unpacks each skill into its own folder under the workspace's skills folder", async () => {
    const { sandbox, root } = localSandbox();
    const report = unique("linear-report");
    const review = unique("code-review");
    await installSkills(sandbox, [
      {
        name: report,
        archive: archiveOf({
          "SKILL.md": "---\nname: linear-report\n---\n# Report\n",
          "scripts/report.sh": "#!/bin/sh\necho reported\n",
          "references/fields.md": "# Fields\n",
        }),
      },
      { name: review, archive: archiveOf({ "SKILL.md": "# Review\n" }) },
    ]);

    const at = (...parts: string[]) => join(root, SKILLS_DIR, ...parts);
    expect(readFileSync(at(report, "SKILL.md"), "utf8")).toContain("# Report");
    expect(readFileSync(at(report, "references", "fields.md"), "utf8")).toBe("# Fields\n");
    expect(readFileSync(at(review, "SKILL.md"), "utf8")).toBe("# Review\n");
    // A script stays runnable, which is why the archive is unpacked in
    // the sandbox and not written file by file.
    expect(statSync(at(report, "scripts", "report.sh")).mode & 0o111).not.toBe(0);
    expect(execFileSync(at(report, "scripts", "report.sh"), { encoding: "utf8" })).toBe(
      "reported\n",
    );
    // The uploads are gone once unpacked.
    for (const name of [report, review]) {
      expect(existsSync(`/tmp/funky-skill-${name}.tar.gz`)).toBe(false);
    }
  });

  test("replaces a folder already there, leaving nothing of the old one", async () => {
    const { sandbox, root } = localSandbox();
    const name = unique("linear-report");
    await installSkills(sandbox, [
      { name, archive: archiveOf({ "SKILL.md": "old", "old-only.md": "x" }) },
    ]);
    await installSkills(sandbox, [{ name, archive: archiveOf({ "SKILL.md": "new" }) }]);
    expect(readFileSync(join(root, SKILLS_DIR, name, "SKILL.md"), "utf8")).toBe("new");
    expect(existsSync(join(root, SKILLS_DIR, name, "old-only.md"))).toBe(false);
  });

  test("does nothing for no skills", async () => {
    const { sandbox, commands, written } = localSandbox();
    await installSkills(sandbox, []);
    expect(commands).toEqual([]);
    expect(written).toEqual([]);
  });

  test("ends the run when an archive will not unpack, with what tar said", async () => {
    const { sandbox, root } = localSandbox();
    const name = unique("broken");
    const failure = await installSkills(sandbox, [
      { name, archive: bytes("not a gzipped tar") },
    ]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxProvisionError);
    expect((failure as Error).message).toMatch(
      new RegExp(`^skill ${name} could not be unpacked \\(exit [1-9][0-9]*\\): .+`),
    );
    rmSync(`/tmp/funky-skill-${name}.tar.gz`, { force: true });
    expect(existsSync(join(root, SKILLS_DIR, name, "SKILL.md"))).toBe(false);
  });

  test("never puts a name that is not a skill name into a command", async () => {
    const { sandbox, commands, written } = localSandbox();
    for (const name of ["x; touch pwned", "../escape", "a b", "$(id)", "UPPER", "", "ok\n"]) {
      const failure = await installSkills(sandbox, [
        { name, archive: archiveOf({ "SKILL.md": "x" }) },
      ]).catch((error: unknown) => error);
      expect(failure, JSON.stringify(name)).toBeInstanceOf(SandboxProvisionError);
    }
    expect(commands).toEqual([]);
    expect(written).toEqual([]);
  });

  test("passes a sandbox failure through, for the bind to be retried", async () => {
    const unreachable = new Error("sandbox unreachable");
    const failure = await installSkills(
      {
        writeFile: async () => {},
        run: async () => {
          throw unreachable;
        },
      },
      [{ name: "linear-report", archive: bytes("x") }],
    ).catch((error: unknown) => error);
    expect(failure).toBe(unreachable);
  });
});
