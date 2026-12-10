import { z } from "zod";

/**
 * The skill vocabulary. A skill is a folder of files an agent can load on
 * demand: a SKILL.md saying what it is for and how to use it, and
 * whatever scripts and references that file points at. A user uploads
 * one as an archive, and agent configs refer to it by id.
 *
 * The vocabulary arrives with what interprets it. This file starts with
 * the one thing the SkillArchives port speaks, the address of an
 * archive; the skill's own row joins it with the Store methods that
 * keep one.
 */

// What an uploaded archive is filed under: the SHA-256 of its bytes, as
// 64 lowercase hex digits. The bytes name themselves, so a stored archive
// can never change under a reference to it, and the same upload sent
// twice is one archive.
export const SkillArchiveDigest = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "a SHA-256 digest: 64 lowercase hex digits");
export type SkillArchiveDigest = z.infer<typeof SkillArchiveDigest>;
