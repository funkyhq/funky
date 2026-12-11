// Tell the agent which skills it has. The files are in its sandbox
// (driver/sandbox-skills.ts), but an agent only knows what its prompt
// says, so each inference step adds a catalog to the agent config's
// system prompt: every skill's name, its description, and where its
// SKILL.md is. That is all the agent is given up front. The
// instructions stay in the file, and the agent reads them with its own
// tools when a task calls for the skill, so a skill costs a few lines
// of every prompt and its whole body only where it is used.
//
// The catalog comes from the store, not the sandbox: the first
// inference step of a session runs before any sandbox exists. It is
// built from the versions the session holds, which never change, so a
// session's system prompt is the same on every step and a provider's
// prompt cache keeps working.

import type { SessionSkills } from "@funky/core";
import type { Store } from "../ports/store";
import { SKILLS_DIR } from "./sandbox-skills";

/** What the agent is told about one skill. */
export interface CatalogSkill {
  name: string;
  description: string;
}

/**
 * Read the name and description of each of a session's skills, at the
 * version the session holds and in its order. One read per skill, and
 * none for a session without skills.
 */
export async function readSkillCatalog(
  store: Pick<Store, "getSkill">,
  session: { namespace: string; sessionId: string; skills: SessionSkills },
): Promise<CatalogSkill[]> {
  return Promise.all(
    session.skills.map(async ({ skillId, version }) => {
      const skill = await store.getSkill({ namespace: session.namespace, skillId, version });
      // A session's skills were checked when its agent config was
      // written, and a skill is never deleted.
      if (skill === undefined) {
        throw new Error(
          `driver: session ${session.sessionId} holds skill ${skillId} at version ${version}, which is not in the store`,
        );
      }
      return { name: skill.name, description: skill.description };
    }),
  );
}

const INTRODUCTION = `You have skills. A skill is a folder of instructions, scripts and reference files for one kind of task, and each skill listed below is already in your workspace.

When a task matches a skill's description, first read the SKILL.md file at that skill's location, then follow it. The description only says when the skill applies; what to do is in the file.

Each location is the path of a file, relative to the directory your commands start in. A path inside a SKILL.md is relative to that skill's own folder.`;

/**
 * The system prompt with the skills catalog after it. No skills is the
 * prompt as it is.
 */
export function withSkillCatalog(systemPrompt: string, skills: readonly CatalogSkill[]): string {
  if (skills.length === 0) return systemPrompt;
  const entries = skills.map(
    ({ name, description }) =>
      `<skill>\n<name>${name}</name>\n<description>${description}</description>\n` +
      `<location>${SKILLS_DIR}/${name}/SKILL.md</location>\n</skill>`,
  );
  const catalog = `${INTRODUCTION}\n\n<available_skills>\n${entries.join("\n")}\n</available_skills>`;
  return systemPrompt.trim() === "" ? catalog : `${systemPrompt}\n\n${catalog}`;
}
