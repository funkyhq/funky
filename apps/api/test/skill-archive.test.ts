// apps/api/test/skill-archive.test.ts
// What an upload must be to count as a skill, and what is read from it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { packTar } from "modern-tar";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SKILL_BYTES, readSkillArchive, SkillArchiveError } from "../src/skill-archive";

const SKILL_MD = `---
name: linear-report
description: Report progress to Linear. Use when a task came from a Linear issue.
---

# Linear report

Run scripts/report.sh with the issue id.
`;

type Entry = {
  name: string;
  body?: string | Uint8Array;
  type?: "file" | "directory" | "symlink" | "link" | "fifo";
  linkname?: string;
};

/** A tar of these entries, in order, not yet gzipped. */
async function tarOf(entries: Entry[]): Promise<Buffer> {
  return Buffer.from(
    await packTar(
      entries.map(({ name, body = "", type = "file", linkname }) => {
        const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
        return {
          header: {
            name,
            type,
            size: type === "file" ? bytes.byteLength : 0,
            ...(linkname === undefined ? {} : { linkname }),
          },
          ...(type === "file" ? { body: bytes } : {}),
        };
      }),
    ),
  );
}

/** A skill archive of these entries. */
const archiveOf = async (entries: Entry[]) => gzipSync(await tarOf(entries));

/** An archive holding only this SKILL.md. */
const withSkillMd = (skillMd: string | Uint8Array) =>
  archiveOf([{ name: "SKILL.md", body: skillMd }]);

/** The reason an archive is refused. */
async function problem(archive: Uint8Array): Promise<string> {
  const error = await readSkillArchive(archive).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SkillArchiveError);
  return (error as Error).message;
}

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readSkillArchive", () => {
  it("reads the name and description from what `tar -czf` makes of a skill's folder", async () => {
    // The documented upload, made by the system's own tar: GNU tar in CI,
    // bsdtar on a Mac, which differ in headers, `./` prefixes and extras.
    const dir = mkdtempSync(join(tmpdir(), "funky-skill-"));
    made.push(dir);
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "references", "empty"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), SKILL_MD);
    writeFileSync(join(dir, "scripts", "report.sh"), "#!/bin/sh\necho reported\n", { mode: 0o755 });
    // Longer than a tar header's 100-character name field.
    writeFileSync(join(dir, "references", `${"long-".repeat(30)}name.md`), "# reference\n");
    writeFileSync(
      join(dir, "logo.png"),
      Uint8Array.from({ length: 512 }, (_, i) => i % 256),
    );

    const archive = execFileSync("tar", ["-czf", "-", "-C", dir, "."]);

    await expect(readSkillArchive(archive)).resolves.toEqual({
      name: "linear-report",
      description: "Report progress to Linear. Use when a task came from a Linear issue.",
    });
  });

  it("takes entries with or without a leading ./, and folders, at any depth", async () => {
    const info = { name: "linear-report", description: expect.any(String) };
    await expect(
      readSkillArchive(
        await archiveOf([
          { name: "SKILL.md", body: SKILL_MD },
          { name: "scripts/", type: "directory" },
          { name: "scripts/report.sh", body: "echo" },
        ]),
      ),
    ).resolves.toEqual(info);
    await expect(
      readSkillArchive(
        await archiveOf([
          { name: "./", type: "directory" },
          { name: "./scripts/deep/er/report.sh", body: "echo" },
          { name: "./SKILL.md", body: SKILL_MD },
        ]),
      ),
    ).resolves.toEqual(info);
  });

  it("takes names that only look like a way out of the folder", async () => {
    await expect(
      readSkillArchive(
        await archiveOf([
          { name: "SKILL.md", body: SKILL_MD },
          { name: "..hidden" },
          { name: "notes..md" },
          { name: "a/...b/c" },
          { name: "._SKILL.md", body: "what a Mac's tar adds" },
        ]),
      ),
    ).resolves.toMatchObject({ name: "linear-report" });
  });

  it("reads the frontmatter as YAML: quoted, folded, literal, CRLF, with other keys beside", async () => {
    const cases: [skillMd: string, description: string][] = [
      ["---\nname: \"pdf\"\ndescription: 'Fill PDF forms: fast.'\n---\n", "Fill PDF forms: fast."],
      [
        "---\nname: pdf\ndescription: >\n  Fill PDF forms.\n  Use when a PDF has fields.\n---\nbody",
        "Fill PDF forms. Use when a PDF has fields.",
      ],
      [
        "---\nname: pdf\ndescription: |\n  Fill PDF forms.\n  Use when a PDF has fields.\n---\n",
        "Fill PDF forms.\nUse when a PDF has fields.",
      ],
      ["---\r\nname: pdf\r\ndescription: Fill PDF forms.\r\n---\r\nbody\r\n", "Fill PDF forms."],
      [
        "---\nlicense: MIT\nname: pdf\nmetadata:\n  author: someone\ndescription: Fill PDF forms.\nallowed-tools: Read\n---",
        "Fill PDF forms.",
      ],
      ["﻿---\nname: pdf\ndescription: Fill PDF forms.\n---\n", "Fill PDF forms."],
      // A --- inside the body is not the frontmatter's end twice over.
      [
        "---\nname: pdf\ndescription: Fill PDF forms.\n---\n\n---\nname: other\n---\n",
        "Fill PDF forms.",
      ],
    ];
    for (const [skillMd, description] of cases) {
      await expect(readSkillArchive(await withSkillMd(skillMd))).resolves.toEqual({
        name: "pdf",
        description,
      });
    }
  });

  it("refuses what is not a gzipped tar", async () => {
    const tar = await tarOf([{ name: "SKILL.md", body: SKILL_MD }]);

    expect(await problem(new Uint8Array())).toMatch(/not gzip/);
    expect(await problem(new TextEncoder().encode("PK\u0003\u0004 a zip"))).toMatch(/not gzip/);
    expect(await problem(tar)).toMatch(/not gzip/);
    expect(await problem(gzipSync("plain text, gzipped ".repeat(100)))).toMatch(
      /not a readable tar/,
    );
    expect(await problem(gzipSync(tar.subarray(0, 700)))).toMatch(/not a readable tar/);
    // gzip itself cut short.
    expect(await problem(gzipSync(tar).subarray(0, 40))).toMatch(/not gzip/);
  });

  it("refuses an archive that unpacks past the limit, however small it is packed", async () => {
    const bomb = await archiveOf([
      { name: "SKILL.md", body: SKILL_MD },
      { name: "zeros.bin", body: new Uint8Array(MAX_SKILL_BYTES) },
    ]);
    expect(bomb.byteLength).toBeLessThan(1024 * 1024);

    expect(await problem(bomb)).toBe("the archive unpacks to more than 30 MiB");
  });

  it("takes an archive that unpacks to just under the limit", async () => {
    const big = await archiveOf([
      { name: "SKILL.md", body: SKILL_MD },
      { name: "zeros.bin", body: new Uint8Array(MAX_SKILL_BYTES - 64 * 1024) },
    ]);

    await expect(readSkillArchive(big)).resolves.toMatchObject({ name: "linear-report" });
  });

  it("refuses anything but plain files and folders", async () => {
    const skill: Entry = { name: "SKILL.md", body: SKILL_MD };

    expect(
      await problem(
        await archiveOf([skill, { name: "passwd", type: "symlink", linkname: "/etc/passwd" }]),
      ),
    ).toBe("passwd is a symlink: a skill holds only plain files and folders");
    expect(
      await problem(
        await archiveOf([skill, { name: "copy.md", type: "link", linkname: "SKILL.md" }]),
      ),
    ).toBe("copy.md is a link: a skill holds only plain files and folders");
    expect(await problem(await archiveOf([skill, { name: "pipe", type: "fifo" }]))).toBe(
      "pipe is a fifo: a skill holds only plain files and folders",
    );
    // A SKILL.md that is itself a link is no SKILL.md.
    expect(
      await problem(
        await archiveOf([{ name: "SKILL.md", type: "symlink", linkname: "/etc/passwd" }]),
      ),
    ).toMatch(/SKILL\.md is a symlink/);
  });

  it("refuses a path that leaves the folder the skill is unpacked into", async () => {
    const skill: Entry = { name: "SKILL.md", body: SKILL_MD };

    for (const name of [
      "../escaped",
      "./../escaped",
      "scripts/../../escaped",
      "scripts/..",
      "..",
      "/etc/cron.d/escaped",
    ]) {
      expect(await problem(await archiveOf([skill, { name }]))).toBe(
        `${name} is a path outside the skill's folder`,
      );
    }
    expect(
      await problem(await archiveOf([skill, { name: "../escaped/", type: "directory" }])),
    ).toMatch(/outside the skill's folder/);
  });

  it("refuses an archive with no SKILL.md at its top level", async () => {
    const none = "the archive has no SKILL.md at its top level";

    expect(await problem(await archiveOf([]))).toBe(none);
    expect(await problem(await archiveOf([{ name: "README.md", body: SKILL_MD }]))).toBe(none);
    // The name is exact, as the agent will look for it.
    expect(await problem(await archiveOf([{ name: "skill.md", body: SKILL_MD }]))).toBe(none);
    expect(await problem(await archiveOf([{ name: "SKILL.md/", type: "directory" }]))).toBe(none);
    expect(await problem(await archiveOf([{ name: "a/b/SKILL.md", body: SKILL_MD }]))).toBe(none);
  });

  it("says so when the folder itself was archived instead of its contents", async () => {
    expect(
      await problem(
        await archiveOf([
          { name: "linear-report/", type: "directory" },
          { name: "linear-report/SKILL.md", body: SKILL_MD },
        ]),
      ),
    ).toBe(
      "the archive has no SKILL.md at its top level, only linear-report/SKILL.md: " +
        "archive the folder's contents, not the folder (tar -czf skill.tar.gz -C <folder> .)",
    );
  });

  it("refuses a SKILL.md without frontmatter it can read", async () => {
    const noFrontmatter =
      "SKILL.md must start with frontmatter: a --- line, name and description, a --- line";

    for (const skillMd of [
      "",
      "# Linear report\n",
      "\n---\nname: pdf\ndescription: d\n---\n",
      "---\nname: pdf\ndescription: d\n",
      "--- name: pdf\ndescription: d\n---\n",
      "---\nname: pdf\ndescription: d\n--- trailing\n",
    ]) {
      expect(await problem(await withSkillMd(skillMd)), JSON.stringify(skillMd)).toBe(
        noFrontmatter,
      );
    }
    expect(await problem(await withSkillMd("---\nname: [unclosed\n---\n"))).toBe(
      "SKILL.md's frontmatter is not valid YAML",
    );
    expect(
      await problem(await withSkillMd(Uint8Array.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe]))),
    ).toBe("SKILL.md is not UTF-8 text");
  });

  it("refuses a missing, mistyped or invalid name or description, saying which", async () => {
    const cases: [frontmatter: string, reason: string][] = [
      ["", "SKILL.md's frontmatter has no name"],
      ["just a sentence", "SKILL.md's frontmatter has no name"],
      ["- name: pdf", "SKILL.md's frontmatter has no name"],
      ["description: d", "SKILL.md's frontmatter has no name"],
      ["name:\ndescription: d", "SKILL.md's frontmatter has no name"],
      ["name: pdf", "SKILL.md's frontmatter has no description"],
      ["name: 42\ndescription: d", "SKILL.md's name must be text"],
      ["name: pdf\ndescription: [a, b]", "SKILL.md's description must be text"],
      ["name: pdf\ndescription: true", "SKILL.md's description must be text"],
      [
        "name: PDF Forms\ndescription: d",
        "SKILL.md's name: lowercase letters, digits and single hyphens, with no hyphen at either end",
      ],
      [`name: ${"a".repeat(65)}\ndescription: d`, "SKILL.md's name: at most 64 characters"],
      ['name: pdf\ndescription: "  "', "SKILL.md's description: must not be blank"],
      [
        `name: pdf\ndescription: ${"d".repeat(1025)}`,
        "SKILL.md's description: at most 1024 characters",
      ],
    ];
    for (const [frontmatter, reason] of cases) {
      const skillMd = `---\n${frontmatter === "" ? "" : `${frontmatter}\n`}---\nbody\n`;
      expect(await problem(await withSkillMd(skillMd)), JSON.stringify(frontmatter)).toBe(reason);
    }
  });

  it("uses the top-level SKILL.md, whatever other SKILL.md files lie deeper", async () => {
    await expect(
      readSkillArchive(
        await archiveOf([
          {
            name: "examples/SKILL.md",
            body: "---\nname: example\ndescription: not this one\n---\n",
          },
          { name: "SKILL.md", body: SKILL_MD },
        ]),
      ),
    ).resolves.toMatchObject({ name: "linear-report" });
  });
});
