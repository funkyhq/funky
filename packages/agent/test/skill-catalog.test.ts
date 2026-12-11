// The skills catalog an inference step adds to the system prompt: what
// it says, and what it is read from. readSkillCatalog over a fake
// store: one read per skill, at the version the session holds.

import { describe, expect, test } from "vitest";
import type { Skill, SkillVersionRef } from "@funky/core";
import { readSkillCatalog, withSkillCatalog } from "../src/driver/skill-catalog";

const REPORT = {
  name: "linear-report",
  description: "Report progress to Linear. Use when a task came from a Linear issue.",
};
const REVIEW = { name: "code-review", description: "Review a diff before it is pushed." };

describe("withSkillCatalog", () => {
  test("leaves the prompt as it is for no skills", () => {
    expect(withSkillCatalog("You are a data analyst.", [])).toBe("You are a data analyst.");
    expect(withSkillCatalog("", [])).toBe("");
  });

  test("adds the catalog after the prompt: each skill's name, description and SKILL.md", () => {
    expect(withSkillCatalog("You are a data analyst.", [REPORT, REVIEW])).toBe(
      `You are a data analyst.

You have skills. A skill is a folder of instructions, scripts and reference files for one kind of task, and each skill listed below is already in your workspace.

When a task matches a skill's description, first read the SKILL.md file at that skill's location, then follow it. The description only says when the skill applies; what to do is in the file.

Each location is the path of a file, relative to the directory your commands start in. A path inside a SKILL.md is relative to that skill's own folder.

<available_skills>
<skill>
<name>linear-report</name>
<description>Report progress to Linear. Use when a task came from a Linear issue.</description>
<location>skills/linear-report/SKILL.md</location>
</skill>
<skill>
<name>code-review</name>
<description>Review a diff before it is pushed.</description>
<location>skills/code-review/SKILL.md</location>
</skill>
</available_skills>`,
    );
  });

  test("is the whole prompt when the agent config's is empty or blank", () => {
    for (const blank of ["", "  \n"]) {
      const prompt = withSkillCatalog(blank, [REPORT]);
      expect(prompt.startsWith("You have skills.")).toBe(true);
      expect(prompt.endsWith("</available_skills>")).toBe(true);
    }
  });

  test("is the same text for the same skills, so a prompt cache holds across steps", () => {
    expect(withSkillCatalog("s", [REPORT, REVIEW])).toBe(withSkillCatalog("s", [REPORT, REVIEW]));
    expect(withSkillCatalog("s", [REVIEW, REPORT])).not.toBe(
      withSkillCatalog("s", [REPORT, REVIEW]),
    );
  });
});

describe("readSkillCatalog", () => {
  function fakeStore(rows: (Pick<Skill, "skillId" | "version"> & typeof REPORT)[]) {
    const reads: SkillVersionRef[] = [];
    return {
      reads,
      getSkill: async (ref: SkillVersionRef) => {
        reads.push(ref);
        const row = rows.find(
          (each) =>
            ref.namespace === "acme" &&
            each.skillId === ref.skillId &&
            each.version === ref.version,
        );
        if (row === undefined) return undefined;
        return {
          namespace: "acme",
          archive: "0".repeat(64),
          createdAt: "2026-12-10T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
          ...row,
        } satisfies Skill;
      },
    };
  }

  test("reads each skill at the version the session holds, in the session's order", async () => {
    const store = fakeStore([
      { skillId: "sk1", version: 1, ...REPORT, description: "An older description." },
      { skillId: "sk1", version: 2, ...REPORT },
      { skillId: "sk2", version: 1, ...REVIEW },
    ]);
    const catalog = await readSkillCatalog(store, {
      namespace: "acme",
      sessionId: "s1",
      skills: [
        { skillId: "sk2", version: 1 },
        { skillId: "sk1", version: 2 },
      ],
    });
    expect(catalog).toEqual([REVIEW, REPORT]);
    expect(store.reads).toEqual([
      { namespace: "acme", skillId: "sk2", version: 1 },
      { namespace: "acme", skillId: "sk1", version: 2 },
    ]);
  });

  test("reads nothing for a session without skills", async () => {
    const store = fakeStore([]);
    expect(
      await readSkillCatalog(store, { namespace: "acme", sessionId: "s1", skills: [] }),
    ).toEqual([]);
    expect(store.reads).toEqual([]);
  });

  test("rejects when the store has lost a skill the session holds, naming both", async () => {
    const store = fakeStore([]);
    await expect(
      readSkillCatalog(store, {
        namespace: "acme",
        sessionId: "s1",
        skills: [{ skillId: "sk1", version: 3 }],
      }),
    ).rejects.toThrow("session s1 holds skill sk1 at version 3, which is not in the store");
  });
});
