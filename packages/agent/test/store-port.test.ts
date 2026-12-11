import { describe, expect, it } from "vitest";
import { ArchivedError, SessionNotIdleError, SkillNameTakenError } from "../src";

describe("Store port errors", () => {
  it("identifies the namespace and kind of an archived agent config", () => {
    expect(
      ArchivedError.forAgentConfig({ namespace: "tenant-a", agentConfigId: "ac1" }),
    ).toMatchObject({
      name: "ArchivedError",
      namespace: "tenant-a",
      resourceId: "ac1",
      resourceKind: "agent",
      message: "agent config tenant-a/ac1 is archived",
    });
  });

  it("identifies terminal and running session conflicts", () => {
    expect(ArchivedError.forSession({ namespace: "tenant-a", sessionId: "s1" })).toMatchObject({
      name: "ArchivedError",
      namespace: "tenant-a",
      resourceId: "s1",
      resourceKind: "session",
      message: "session tenant-a/s1 is archived",
    });
    expect(new SessionNotIdleError({ namespace: "tenant-b", sessionId: "s2" })).toMatchObject({
      name: "SessionNotIdleError",
      namespace: "tenant-b",
      sessionId: "s2",
      message: "session tenant-b/s2 is not idle",
    });
  });

  it("names the skill holding a taken skill name", () => {
    expect(
      new SkillNameTakenError({ namespace: "tenant-a", skillId: "sk1" }, "linear-report"),
    ).toMatchObject({
      name: "SkillNameTakenError",
      namespace: "tenant-a",
      skillName: "linear-report",
      skillId: "sk1",
      message: "skill name linear-report is taken in namespace tenant-a by skill sk1",
    });
  });
});
