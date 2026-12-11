import { describe, expect, it } from "vitest";
import {
  CreateSkillRequest,
  Skill,
  SkillArchiveDigest,
  SkillDescription,
  SkillName,
  SkillVersionRef,
  UpdateSkillRequest,
} from "../src/skills";

const digest = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

describe("SkillArchiveDigest", () => {
  it("takes a SHA-256 in lowercase hex", () => {
    expect(SkillArchiveDigest.parse(digest)).toBe(digest);
  });

  it("refuses anything else, so a digest is never a path", () => {
    for (const value of [
      "",
      digest.toUpperCase(),
      digest.slice(1),
      `${digest}0`,
      `sha256:${digest}`,
      `../${digest}`,
      `${digest}\n`,
      digest.replace("2", "g"),
    ]) {
      expect(SkillArchiveDigest.safeParse(value).success).toBe(false);
    }
  });
});

describe("SkillName", () => {
  it("takes lowercase letters, digits and single hyphens, up to 64 characters", () => {
    for (const name of ["pdf", "linear-report", "gitlab-mr-2", "7zip", "a", "a".repeat(64)]) {
      expect(SkillName.parse(name)).toBe(name);
    }
  });

  it("refuses what the Agent Skills format refuses, so a name is never a path", () => {
    for (const name of [
      "",
      "Linear-Report",
      "linear_report",
      "linear report",
      "-linear",
      "linear-",
      "linear--report",
      "linear.report",
      "../linear",
      "linear/report",
      "linear-report\n",
      "résumé",
      "a".repeat(65),
    ]) {
      expect(SkillName.safeParse(name).success, JSON.stringify(name)).toBe(false);
    }
  });
});

describe("SkillDescription", () => {
  it("takes any text that says something, up to 1024 characters", () => {
    for (const description of [
      "Report progress to Linear. Use when a task came from a Linear issue.",
      "多言語 ✓\nsecond line",
      "d".repeat(1024),
    ]) {
      expect(SkillDescription.parse(description)).toBe(description);
    }
  });

  it("refuses an empty, blank or overlong one", () => {
    for (const description of ["", " ", "\n\t", "d".repeat(1025)]) {
      expect(SkillDescription.safeParse(description).success).toBe(false);
    }
  });
});

describe("skill requests and rows", () => {
  const create = {
    namespace: "default",
    name: "linear-report",
    description: "Report progress to Linear.",
    archive: digest,
  };

  it("takes a first upload: a name, a description and an archive, in a namespace", () => {
    expect(CreateSkillRequest.parse(create)).toEqual(create);
    for (const field of ["namespace", "name", "description", "archive"] as const) {
      const { [field]: _dropped, ...missing } = create;
      expect(CreateSkillRequest.safeParse(missing).success, field).toBe(false);
    }
    expect(CreateSkillRequest.safeParse({ ...create, namespace: "" }).success).toBe(false);
  });

  it("takes a later upload whole: a description and an archive, never one alone", () => {
    const update = { description: "Report progress and blockers.", archive: digest };
    expect(UpdateSkillRequest.parse(update)).toEqual(update);
    expect(UpdateSkillRequest.safeParse({ description: update.description }).success).toBe(false);
    expect(UpdateSkillRequest.safeParse({ archive: digest }).success).toBe(false);
    // The name is the skill's: an upload cannot carry a new one.
    expect(UpdateSkillRequest.parse({ ...update, name: "renamed" })).toEqual(update);
  });

  it("describes a skill as its ref, its upload and its version", () => {
    const skill = {
      namespace: "default",
      skillId: "sk1",
      name: "linear-report",
      description: "Report progress to Linear.",
      archive: digest,
      version: 2,
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z",
    };
    expect(Skill.parse(skill)).toEqual(skill);
  });

  it("bounds a version at the store's integer", () => {
    const ref = { namespace: "default", skillId: "sk1" };
    expect(SkillVersionRef.parse({ ...ref, version: 2_147_483_647 }).version).toBe(2_147_483_647);
    for (const version of [0, -1, 1.5, 2_147_483_648]) {
      expect(SkillVersionRef.safeParse({ ...ref, version }).success).toBe(false);
    }
  });
});
