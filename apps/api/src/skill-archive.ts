// apps/api/src/skill-archive.ts
// Reads an uploaded skill: checks the archive is one a sandbox can
// unpack, and takes the skill's name and description from its SKILL.md.
//
// A skill is uploaded as the gzipped tar of its folder's contents:
//
//   tar -czf skill.tar.gz -C skills/linear-report .
//
// SKILL.md sits at the top level, beside whatever scripts and references
// it points at. The name and description are not sent beside the
// archive: they are read out of SKILL.md's frontmatter, the same lines
// the agent reads when it loads the skill, so what a skill's row says
// and what its file says cannot drift apart.
//
// The bytes are stored as uploaded and unpacked later, into a sandbox.
// So everything here is a refusal, never a repair: an archive
// that would unpack to something other than plain files under the
// skill's own folder is turned away at upload, with a reason the
// uploader can act on, rather than failing a run later.

import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { unpackTar } from "modern-tar";
import { parse as parseYaml } from "yaml";
import { SkillDescription, SkillName } from "@funky/core";

/** The most a skill may unpack to, tar headers included: 30 MiB. The
 *  bound is on the unpacked size because that is what a sandbox's disk
 *  and this process's memory hold; a few KiB of gzip can unpack to
 *  gigabytes. */
export const MAX_SKILL_BYTES = 30 * 1024 * 1024;

/** Why an upload is not a skill. The message is written for the
 *  uploader: it says what is wrong with the archive, and nothing else. */
export class SkillArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillArchiveError";
  }
}

/** What an archive's SKILL.md says the skill is. */
export interface SkillArchiveInfo {
  name: SkillName;
  description: SkillDescription;
}

const gunzipAsync = promisify(gunzip);

/**
 * Check an uploaded archive and read its SKILL.md. Resolves the skill's
 * name and description, or rejects with SkillArchiveError when the
 * archive
 * - is not a gzipped tar, or unpacks to more than MAX_SKILL_BYTES;
 * - holds anything but plain files and folders (a symlink, a hard
 *   link, a device): those could point outside the skill's folder;
 * - holds a path that leaves the folder it is unpacked into (absolute,
 *   or through `..`);
 * - has no SKILL.md at its top level, or one whose frontmatter lacks a
 *   valid name or description (core SkillName, SkillDescription).
 */
export async function readSkillArchive(archive: Uint8Array): Promise<SkillArchiveInfo> {
  const tar = await gunzipAsync(archive, { maxOutputLength: MAX_SKILL_BYTES }).catch(
    (error: unknown) => {
      throw new SkillArchiveError(
        hasCode(error, "ERR_BUFFER_TOO_LARGE")
          ? `the archive unpacks to more than ${MAX_SKILL_BYTES / 1024 / 1024} MiB`
          : "the archive is not gzip: upload a gzipped tar (tar -czf)",
      );
    },
  );

  // Strict: a bad checksum or a tar cut short is refused, not read as far
  // as it goes.
  const entries = await unpackTar(tar, { strict: true }).catch(() => {
    throw new SkillArchiveError(
      "the archive is not a readable tar: upload a gzipped tar (tar -czf)",
    );
  });

  let skillMd: Uint8Array | undefined;
  // A SKILL.md one folder down: the sign of an archive of the folder
  // itself instead of its contents.
  let nested: string | undefined;
  for (const { header, data } of entries) {
    const { name, type = "file" } = header;
    const path = name.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    if (type !== "file" && type !== "directory") {
      throw new SkillArchiveError(
        `${name} is a ${type}: a skill holds only plain files and folders`,
      );
    }
    if (name.startsWith("/") || path.split("/").includes("..")) {
      throw new SkillArchiveError(`${name} is a path outside the skill's folder`);
    }
    if (type !== "file") continue;
    if (path === "SKILL.md") skillMd = data ?? new Uint8Array();
    else if (/^[^/]+\/SKILL\.md$/.test(path)) nested ??= path;
  }

  if (skillMd === undefined) {
    throw new SkillArchiveError(
      nested === undefined
        ? "the archive has no SKILL.md at its top level"
        : `the archive has no SKILL.md at its top level, only ${nested}: ` +
            "archive the folder's contents, not the folder (tar -czf skill.tar.gz -C <folder> .)",
    );
  }
  return readSkillMd(skillMd);
}

/** A SKILL.md's frontmatter: the YAML between its first line, `---`,
 *  and the next line that is `---`. */
const FRONTMATTER = /^---[ \t]*\r?\n((?:[\s\S]*?\r?\n)?)---[ \t]*(?:\r?\n|$)/;

function readSkillMd(bytes: Uint8Array): SkillArchiveInfo {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SkillArchiveError("SKILL.md is not UTF-8 text");
  }
  const block = FRONTMATTER.exec(text)?.[1];
  if (block === undefined) {
    throw new SkillArchiveError(
      "SKILL.md must start with frontmatter: a --- line, name and description, a --- line",
    );
  }
  let frontmatter: unknown;
  try {
    frontmatter = parseYaml(block);
  } catch {
    throw new SkillArchiveError("SKILL.md's frontmatter is not valid YAML");
  }
  const fields: Record<string, unknown> =
    typeof frontmatter === "object" && frontmatter !== null && !Array.isArray(frontmatter)
      ? (frontmatter as Record<string, unknown>)
      : {};

  return {
    name: field(fields, "name", SkillName),
    // A folded or literal YAML block ends in a line break that is the
    // syntax's, not the author's.
    description: field(fields, "description", SkillDescription, (value) =>
      typeof value === "string" ? value.trim() : value,
    ),
  };
}

function field(
  fields: Record<string, unknown>,
  key: string,
  schema: typeof SkillName | typeof SkillDescription,
  prepare: (value: unknown) => unknown = (value) => value,
): string {
  if (fields[key] === undefined || fields[key] === null) {
    throw new SkillArchiveError(`SKILL.md's frontmatter has no ${key}`);
  }
  if (typeof fields[key] !== "string") {
    throw new SkillArchiveError(`SKILL.md's ${key} must be text`);
  }
  const parsed = schema.safeParse(prepare(fields[key]));
  if (!parsed.success) {
    throw new SkillArchiveError(`SKILL.md's ${key}: ${parsed.error.issues[0]?.message}`);
  }
  return parsed.data;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}
