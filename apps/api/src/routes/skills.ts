// apps/api/src/routes/skills.ts
// The skills resource — folders of files an agent can load on demand,
// uploaded once and referred to by id. A skill has versions: the first
// upload makes the skill, and each later upload to its id adds one.
//
// An upload's body is the archive itself, not JSON: the gzipped tar of
// the skill folder's contents, SKILL.md at the top level
// (skill-archive.ts). Nothing rides beside it — the skill's name and
// description are read from SKILL.md — so
//
//   tar -czf - -C skills/linear-report . | curl --data-binary @- …/v1/skills
//
// is a whole upload.
//
// A skill is kept in two places, written in this order: the archive
// goes to SkillArchives, then the row naming its digest goes to the
// Store. A row therefore never points at an archive that isn't there;
// an upload that dies in between leaves an archive no row names.
//
// Namespace is part of the request: every route takes ?namespace=,
// the uploads included, since their body is not JSON to carry it
// (common.ts NamespaceQuery).
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { SkillArchives, Store } from "@funky/agent";
import { type Skill, SkillVersionNumber } from "@funky/core";
import { errorResponse } from "../http";
import { MAX_SKILL_BYTES, readSkillArchive, SkillArchiveError } from "../skill-archive";
import { ListQuery, NamespaceQuery, page, validate } from "./common";

/** The slice of the harness Store this resource needs. */
export type SkillStore = Pick<Store, "createSkill" | "getSkill" | "listSkills" | "updateSkill">;

type Env = { Variables: { requestId: string } };

/** Store row → wire resource: the ref's qualified id becomes the
 *  resource's `id`. `archive` rides through — the digest of the upload,
 *  which is how a client tells whether the files it holds are the ones
 *  already stored. */
const wire = ({ skillId, ...rest }: Skill) => ({ id: skillId, ...rest });

// A read can name a version, as an agent config's can: plain decimal
// digits, then core's bounds.
const GetSkillQuery = NamespaceQuery.extend({
  version: z
    .string()
    .regex(/^[1-9][0-9]*$/, "must be a positive integer")
    .transform(Number)
    .pipe(SkillVersionNumber)
    .optional(),
});

const NOT_CONFIGURED = "no skill storage configured: set FUNKY_SKILLS_DIR or FUNKY_SKILLS_BUCKET";

// An upload is held in memory to be checked, so its size is bounded
// before it is read. A packed archive larger than the most a skill may
// unpack to could never pass the check anyway.
const uploadLimit = bodyLimit({
  maxSize: MAX_SKILL_BYTES,
  onError: (c) =>
    errorResponse(
      c,
      413,
      "invalid_request_error",
      `a skill archive is at most ${MAX_SKILL_BYTES / 1024 / 1024} MiB`,
    ),
});

export function skillRoutes(store: SkillStore, archives: SkillArchives | null) {
  const r = new Hono<Env>();

  // Without somewhere to keep archives every route says so, rather than
  // the unknown-route 404 a missing resource would get.
  if (archives === null) {
    r.all("*", (c) => errorResponse(c, 404, "not_found_error", NOT_CONFIGURED));
    return r;
  }

  // upload → a new skill at version 1. Always new: a name is not unique,
  // so a second upload of one name is a second skill.
  r.post("/", validate("query", NamespaceQuery), uploadLimit, async (c) => {
    const { namespace } = c.req.valid("query");
    const archive = new Uint8Array(await c.req.arrayBuffer());
    let info;
    try {
      info = await readSkillArchive(archive);
    } catch (err) {
      if (err instanceof SkillArchiveError) {
        return errorResponse(c, 400, "invalid_request_error", err.message);
      }
      throw err;
    }
    const digest = await archives.put(namespace, archive);
    const ref = await store.createSkill({ namespace, ...info, archive: digest });
    const skill = await store.getSkill(ref);
    if (!skill) throw new Error(`skill ${ref.skillId} missing after create`);
    return c.json(wire(skill), 201);
  });

  // list → one page of this namespace's skills, newest first, each at
  // its latest version. The store is asked for limit + 1 (see page()).
  r.get("/", validate("query", ListQuery), async (c) => {
    const { namespace, limit, after } = c.req.valid("query");
    try {
      const rows = await store.listSkills({ namespace, limit: limit + 1, after });
      return c.json(page(rows.map(wire), limit));
    } catch (err) {
      // A cursor the store can't resolve is the client's mistake.
      if (err instanceof Error && err.message.startsWith("unknown cursor")) {
        return errorResponse(c, 400, "invalid_request_error", err.message);
      }
      throw err;
    }
  });

  r.get("/:id", validate("query", GetSkillQuery), async (c) => {
    const id = c.req.param("id");
    const { namespace, version } = c.req.valid("query");
    const skill = await store.getSkill({ namespace, skillId: id, version });
    if (!skill) {
      // One query can't tell an unknown id from a version it never had,
      // so the message claims neither.
      const at = version === undefined ? "" : ` at version ${version}`;
      return errorResponse(c, 404, "not_found_error", `no skill ${id}${at}`);
    }
    return c.json(wire(skill));
  });

  // upload to an id → the skill's next version. The skill is looked up
  // before anything is stored, so an upload to an unknown id leaves no
  // archive behind.
  r.post("/:id", validate("query", NamespaceQuery), uploadLimit, async (c) => {
    const id = c.req.param("id");
    const { namespace } = c.req.valid("query");
    const current = await store.getSkill({ namespace, skillId: id });
    if (!current) return errorResponse(c, 404, "not_found_error", `no skill ${id}`);

    const archive = new Uint8Array(await c.req.arrayBuffer());
    let info;
    try {
      info = await readSkillArchive(archive);
    } catch (err) {
      if (err instanceof SkillArchiveError) {
        return errorResponse(c, 400, "invalid_request_error", err.message);
      }
      throw err;
    }
    // The name is the skill's, not a version's: agents that use the
    // skill know it, and find its files, by that name.
    if (info.name !== current.name) {
      return errorResponse(
        c,
        409,
        "conflict_error",
        `skill ${id} is named ${current.name}, and this archive's SKILL.md says ${info.name}: ` +
          "a skill's name does not change — upload it as a new skill",
      );
    }
    const digest = await archives.put(namespace, archive);
    const skill = await store.updateSkill(
      { namespace, skillId: id },
      { description: info.description, archive: digest },
    );
    if (skill === undefined) return errorResponse(c, 404, "not_found_error", `no skill ${id}`);
    return c.json(wire(skill));
  });

  return r;
}
