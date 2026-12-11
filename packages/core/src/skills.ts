import { z } from "zod";

/**
 * The skill vocabulary. A skill is a folder of files an agent can load on
 * demand: a SKILL.md saying what it is for and how to use it, and
 * whatever scripts and references that file points at. A user uploads
 * one as an archive, and agent configs refer to it by id.
 *
 * A skill is two things kept in two places. Its row, in the Store, says
 * what it is: a name, a description, and which archive holds its files.
 * The archive itself lives behind the SkillArchives port, filed by its
 * digest. The split follows who reads what: inference needs only names
 * and descriptions, before any sandbox exists; the files are read once,
 * when a sandbox is created.
 *
 * A skill has versions, like an agent config: an upload to an existing
 * skill adds one, and every version stays readable, because a session
 * keeps the versions it started with.
 */

// What an uploaded archive is filed under: the SHA-256 of its bytes, as
// 64 lowercase hex digits. The bytes name themselves, so a stored archive
// can never change under a reference to it, and the same upload sent
// twice is one archive.
export const SkillArchiveDigest = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "a SHA-256 digest: 64 lowercase hex digits");
export type SkillArchiveDigest = z.infer<typeof SkillArchiveDigest>;

// What the agent knows a skill by, and the folder its files land in, so
// it is spelled the way the Agent Skills format spells it
// (agentskills.io/specification): 1 to 64 lowercase letters, digits and
// single hyphens, with no hyphen at either end. A name identifies
// nothing: two skills in a namespace may share one, and a skill is
// referred to by its id. The name belongs to the skill, not to a
// version: a renamed skill is another skill.
export const SkillName = z
  .string()
  .max(64, "at most 64 characters")
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "lowercase letters, digits and single hyphens, with no hyphen at either end",
  );
export type SkillName = z.infer<typeof SkillName>;

// What the skill does and when to use it: the one thing about a skill
// the agent sees before it decides to load it, so it must say something.
// The format's own limit, 1024 characters.
export const SkillDescription = z
  .string()
  .max(1024, "at most 1024 characters")
  .regex(/\S/, "must not be blank");
export type SkillDescription = z.infer<typeof SkillDescription>;

/** A skill version number. Versions count up from 1, and the ceiling is
 *  the store's, as an agent config version's is: a Postgres integer. */
export const SkillVersionNumber = z.number().int().min(1).max(2_147_483_647);

/** A namespace-scoped reference to a skill. */
export const SkillRef = z.object({
  namespace: z.string().min(1),
  skillId: z.string().min(1),
});
export type SkillRef = z.infer<typeof SkillRef>;

/** A namespace-scoped reference to one immutable skill version. */
export const SkillVersionRef = SkillRef.extend({
  version: SkillVersionNumber,
});
export type SkillVersionRef = z.infer<typeof SkillVersionRef>;

// The first upload of a skill. `archive` is the digest SkillArchives.put
// returned for the uploaded files: the caller stores the archive first
// and creates the row second, so a row never names an archive that
// isn't there.
export const CreateSkillRequest = z.object({
  namespace: z.string().min(1),
  name: SkillName,
  description: SkillDescription,
  archive: SkillArchiveDigest,
});
export type CreateSkillRequest = z.infer<typeof CreateSkillRequest>;

// A later upload: the next version. Both fields, always — a version is
// the whole of one upload, and the description is read from the same
// SKILL.md the archive holds, so there is no half of it to carry forward.
export const UpdateSkillRequest = z.object({
  description: SkillDescription,
  archive: SkillArchiveDigest,
});
export type UpdateSkillRequest = z.infer<typeof UpdateSkillRequest>;

// The row is its own ref. `version` is the version this row describes:
// the latest, or the one a SkillVersionRef asked for. createdAt is the
// skill's first upload, updatedAt this version's.
export const Skill = SkillRef.extend({
  ...CreateSkillRequest.omit({ namespace: true }).shape,
  version: SkillVersionNumber,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Skill = z.infer<typeof Skill>;

// How an agent config names a skill it uses: by id, since a name
// identifies nothing. `version` pins one version of the skill. Left
// out, it means the skill's latest: the config follows the skill as new
// versions are uploaded. The namespace is the config's own, so it is not
// repeated here. Strict, so a misspelt `version` is refused rather than
// read as "the latest".
export const AgentSkill = z.strictObject({
  skillId: z.string().min(1),
  version: SkillVersionNumber.optional(),
});
export type AgentSkill = z.infer<typeof AgentSkill>;

// The skills an agent config uses, in the order the agent is told about
// them. A skill is listed once: twice would be two versions of the same
// files under one name. (Two different skills that share a name are
// refused too, by the store, which is where names are known.)
export const AgentSkills = z.array(AgentSkill).superRefine((skills, ctx) => {
  const listed = new Map<string, number>();
  skills.forEach(({ skillId }, i) => {
    const first = listed.get(skillId);
    if (first === undefined) {
      listed.set(skillId, i);
    } else {
      ctx.addIssue({
        code: "custom",
        path: [i, "skillId"],
        message: `${skillId} is already listed at skills.${first}`,
      });
    }
  });
});
export type AgentSkills = z.infer<typeof AgentSkills>;

// A skill as a session holds it: always one version. The session's
// agent config names skills with a version or without (AgentSkill); when
// the session is created each is settled to a number, the latest for an
// entry without one, and the session keeps that number for good. A
// version uploaded later reaches new sessions, never this one.
export const SessionSkill = z.strictObject({
  skillId: z.string().min(1),
  version: SkillVersionNumber,
});
export type SessionSkill = z.infer<typeof SessionSkill>;

/** A session's skills, in its agent config's order. */
export const SessionSkills = z.array(SessionSkill);
export type SessionSkills = z.infer<typeof SessionSkills>;

/** Lists one namespace's skills with keyset pagination, newest first. */
export const ListSkillsRequest = z.object({
  namespace: z.string().min(1),
  limit: z.number().int().min(1),
  after: z.string().min(1).optional(),
});
export type ListSkillsRequest = z.infer<typeof ListSkillsRequest>;
