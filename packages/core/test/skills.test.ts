import { describe, expect, it } from "vitest";
import { SkillArchiveDigest } from "../src/skills";

describe("SkillArchiveDigest", () => {
  const digest = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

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
