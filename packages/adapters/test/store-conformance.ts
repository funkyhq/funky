// The Store conformance suite — the port's jsdoc contract as executable
// tests, written against the interface via a factory. Every adapter and
// every binding runs this identical suite; what it pins is contract, what
// it doesn't pin is implementation freedom.
//
// The harness provides a controllable clock so lease expiry is tested by
// advancing time, never by sleeping.

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type AgentConfigRef,
  type AssistantMessage,
  type CreateAgentConfigRequest,
  type Credential,
  type CreateSessionRequest,
  type CreateSkillRequest,
  DEFAULT_NAMESPACE,
  type RuntimeUsageEvent,
  type SessionRef,
  type SkillRef,
  type UsageEvent,
  type UserMessage,
  type WorkItemRef,
} from "@funky/core";
import {
  ArchivedError,
  type CommitStepRequest,
  DuplicateSkillNameError,
  FencedError,
  SessionNotIdleError,
  type Store,
  USAGE_HANDOFF_MS,
  VersionConflictError,
} from "@funky/agent";

const STRIPE: Credential = {
  type: "injected",
  env: "STRIPE_API_KEY",
  secret: "stripe-live",
  domains: ["api.stripe.com"],
  header: "Authorization",
  value: "Bearer {secret}",
};
const GITHUB: Credential = {
  type: "injected",
  env: "GH_TOKEN",
  secret: "github",
  domains: ["api.github.com"],
  header: "Authorization",
  value: "Bearer {secret}",
};
const MONID_KEY = "monid keys add --key monid_funky_injected --label funky";
const SKILL_FILE = "mkdir -p ~/skills && cat > ~/skills/SKILL.md <<'EOF'\n# Monid\nEOF";

/** The digest a skill archive with these bytes is filed under. */
const archiveOf = (files: string) => createHash("sha256").update(files).digest("hex");

export interface StoreHarness {
  store: Store;
  clock: { advance(ms: number): void };
}

const user = (text: string): UserMessage => ({
  role: "user",
  content: [{ type: "text", text }],
});

const assistant = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  model: "test-model",
  stopReason: "end_turn",
});

export function describeStoreConformance(
  name: string,
  makeHarness: () => Promise<StoreHarness>,
): void {
  describe(`Store conformance: ${name}`, () => {
    let store: Store;
    let clock: StoreHarness["clock"];

    beforeEach(async () => {
      ({ store, clock } = await makeHarness());
    });

    async function newAgent(
      overrides: Partial<CreateAgentConfigRequest> = {},
    ): Promise<AgentConfigRef> {
      return store.createAgentConfig({
        namespace: DEFAULT_NAMESPACE,
        inference: { provider: "fake", model: "m" },
        systemPrompt: "s",
        network: { type: "unrestricted" },
        packages: {},
        credentials: [],
        setupCommands: [],
        resources: {},
        ...overrides,
      });
    }

    async function newSkill(overrides: Partial<CreateSkillRequest> = {}): Promise<SkillRef> {
      return store.createSkill({
        namespace: DEFAULT_NAMESPACE,
        name: "linear-report",
        description: "Report progress to Linear. Use when a task came from a Linear issue.",
        archive: archiveOf("linear-report v1"),
        ...overrides,
      });
    }

    async function newSession(overrides: Partial<CreateSessionRequest> = {}): Promise<SessionRef> {
      // A session and its config always share one namespace, so the
      // override steers both, not just the session.
      const namespace = overrides.namespace ?? DEFAULT_NAMESPACE;
      const agentConfigRef = await newAgent({
        namespace,
        inference: { provider: "fake", model: "scripted" },
      });
      return store.createSession({
        namespace,
        agentConfigId: agentConfigRef.agentConfigId,
        ...overrides,
      });
    }

    /** A session on an existing config, pinning its latest version. */
    function newSessionOn(agentConfigRef: AgentConfigRef): Promise<SessionRef> {
      return store.createSession({
        namespace: agentConfigRef.namespace,
        agentConfigId: agentConfigRef.agentConfigId,
      });
    }

    /** intake must have started a run; returns the claimed item + token.
     *  The claimed row IS its own WorkItemRef — passed on unrebuilt. */
    async function startAndClaim(
      ref: SessionRef,
    ): Promise<{ itemRef: WorkItemRef; token: string }> {
      const result = await store.intake(ref, user("go"));
      expect(result.kind).toBe("started");
      const claim = await store.claimItem({ leaseMs: 60_000, session: ref });
      expect(claim).toBeDefined();
      return { itemRef: claim!.item, token: claim!.token };
    }

    describe("configs", () => {
      it("round-trips an agent config through create and get", async () => {
        const ref = await store.createAgentConfig({
          namespace: DEFAULT_NAMESPACE,
          inference: { provider: "anthropic", model: "claude-sonnet-5", maxTokens: 8192 },
          systemPrompt: "You are helpful.",
          network: { type: "unrestricted" },
          packages: {},
          credentials: [],
          setupCommands: [],
          resources: {},
          metadata: { team: "growth" },
        });
        const config = await store.getAgentConfig(ref);
        expect(config).toMatchObject({
          agentConfigId: ref.agentConfigId,
          namespace: ref.namespace,
          inference: { provider: "anthropic", model: "claude-sonnet-5", maxTokens: 8192 },
          systemPrompt: "You are helpful.",
          metadata: { team: "growth" },
        });
        expect(config?.createdAt).toMatch(/T.*Z$/);
        expect(config?.version).toBe(1);
        expect(await store.getAgentConfig({ ...ref, version: 1 })).toEqual(config);
      });

      it("stores absence as absence — no metadata or sampling keys materialize", async () => {
        const ref = await newAgent();
        const config = await store.getAgentConfig(ref);
        expect(config).toBeDefined();
        expect("metadata" in config!).toBe(false);
        expect("maxTokens" in config!.inference).toBe(false);
        expect("temperature" in config!.inference).toBe(false);
      });

      it("keeps JSON null metadata distinct from absent metadata", async () => {
        const ref = await newAgent({ metadata: null });
        const config = await store.getAgentConfig(ref);
        expect(config).toBeDefined();
        expect("metadata" in config!).toBe(true);
        expect(config!.metadata).toBeNull();
      });

      it("rejects an invalid create request at the boundary", async () => {
        await expect(
          store.createAgentConfig({
            namespace: DEFAULT_NAMESPACE,
            // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
            inference: "claude-sonnet-5" as any,
            systemPrompt: "s",
            network: { type: "unrestricted" },
            packages: {},
            credentials: [],
            setupCommands: [],
            resources: {},
          }),
        ).rejects.toThrow();
      });

      it("partially updates an agent config, preserving omitted fields and its identity", async () => {
        const ref = await newAgent({
          inference: { provider: "anthropic", model: "old-model", maxTokens: 1024 },
          systemPrompt: "old prompt",
          metadata: { team: "growth" },
        });
        const before = await store.getAgentConfig(ref);
        clock.advance(1_000);

        const updated = await store.updateAgentConfig(ref, {
          systemPrompt: "new prompt",
          version: 1,
        });

        expect(updated).toMatchObject({
          agentConfigId: ref.agentConfigId,
          inference: { provider: "anthropic", model: "old-model", maxTokens: 1024 },
          systemPrompt: "new prompt",
          metadata: { team: "growth" },
          namespace: DEFAULT_NAMESPACE,
          version: 2,
          createdAt: before?.createdAt,
        });
        expect(Date.parse(updated!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));
        expect(await store.getAgentConfig(ref)).toEqual(updated);
      });

      it("updates unconditionally when version is omitted", async () => {
        const ref = await newAgent();
        const first = await store.updateAgentConfig(ref, { systemPrompt: "one" });
        const second = await store.updateAgentConfig(ref, {
          inference: { provider: "fake", model: "m2" },
        });
        expect(first?.version).toBe(2);
        expect(second).toMatchObject({ version: 3, systemPrompt: "one" });
      });

      it("serializes concurrent unconditional partial updates", async () => {
        const ref = await newAgent();

        const updates = await Promise.all([
          store.updateAgentConfig(ref, { systemPrompt: "new prompt" }),
          store.updateAgentConfig(ref, { inference: { provider: "fake", model: "m2" } }),
        ]);

        expect(updates.map((config) => config?.version).sort()).toEqual([2, 3]);
        expect(await store.getAgentConfig(ref)).toMatchObject({
          inference: { provider: "fake", model: "m2" },
          systemPrompt: "new prompt",
          version: 3,
        });
      });

      it("treats an update with no mutable fields as a version-checked no-op", async () => {
        const ref = await newAgent();
        const before = await store.getAgentConfig(ref);
        expect(await store.updateAgentConfig(ref, { version: 1 })).toEqual(before);
        expect(await store.updateAgentConfig(ref, {})).toEqual(before);
      });

      it("rejects a stale expected version without changing the config", async () => {
        const ref = await newAgent();
        await store.updateAgentConfig(ref, { systemPrompt: "winner", version: 1 });

        await expect(
          store.updateAgentConfig(ref, { systemPrompt: "stale", version: 1 }),
        ).rejects.toMatchObject({
          name: "VersionConflictError",
          expectedVersion: 1,
          actualVersion: 2,
        });
        expect((await store.getAgentConfig(ref))?.systemPrompt).toBe("winner");
      });

      it("keeps every prior agent version as an immutable snapshot", async () => {
        const ref = await newAgent({
          inference: { provider: "fake", model: "m1" },
          systemPrompt: "v1",
          metadata: { revision: 1 },
        });
        const v1 = await store.getAgentConfig({ ...ref, version: 1 });
        await store.updateAgentConfig(ref, {
          inference: { provider: "fake", model: "m2" },
          systemPrompt: "v2",
          version: 1,
        });
        await store.updateAgentConfig(ref, { metadata: { revision: 3 }, version: 2 });

        expect(await store.getAgentConfig({ ...ref, version: 1 })).toEqual(v1);
        expect(await store.getAgentConfig({ ...ref, version: 2 })).toMatchObject({
          inference: { provider: "fake", model: "m2" },
          systemPrompt: "v2",
          metadata: { revision: 1 },
          version: 2,
        });
        expect(await store.getAgentConfig({ ...ref, version: 3 })).toEqual(
          await store.getAgentConfig(ref),
        );
        expect(await store.getAgentConfig({ ...ref, version: 4 })).toBeUndefined();
        expect(
          await store.getAgentConfig({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: "nope",
            version: 1,
          }),
        ).toBeUndefined();
      });

      it("lets exactly one concurrent update satisfy the same version", async () => {
        const ref = await newAgent();
        const results = await Promise.allSettled([
          store.updateAgentConfig(ref, { systemPrompt: "a", version: 1 }),
          store.updateAgentConfig(ref, { systemPrompt: "b", version: 1 }),
        ]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find((result) => result.status === "rejected");
        expect(rejected).toMatchObject({ reason: expect.any(VersionConflictError) });
        expect((await store.getAgentConfig(ref))?.version).toBe(2);
      });

      it("treats an unknown or foreign update target as absent", async () => {
        const ref = await newAgent({ namespace: "tenant-a" });
        await expect(
          store.updateAgentConfig(
            { namespace: "tenant-a", agentConfigId: "nope" },
            { systemPrompt: "x" },
          ),
        ).resolves.toBeUndefined();
        await expect(
          store.updateAgentConfig(
            { namespace: "tenant-b", agentConfigId: ref.agentConfigId },
            { systemPrompt: "x" },
          ),
        ).resolves.toBeUndefined();
        expect((await store.getAgentConfig(ref))?.systemPrompt).toBe("s");
      });

      it("rejects an invalid update request at the boundary", async () => {
        const ref = await newAgent();
        await expect(
          // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
          store.updateAgentConfig(ref, { version: 0 } as any),
        ).rejects.toThrow();
      });

      it("requires network, packages, credentials, setup commands and resources at agent config create — no default to resolve", async () => {
        const base = {
          namespace: DEFAULT_NAMESPACE,
          inference: { provider: "fake", model: "m" },
          systemPrompt: "s",
        };
        const network = { type: "unrestricted" };
        for (const req of [
          { ...base, packages: {}, credentials: [], setupCommands: [], resources: {} },
          { ...base, network, credentials: [], setupCommands: [], resources: {} },
          { ...base, network, packages: {}, setupCommands: [], resources: {} },
          { ...base, network, packages: {}, credentials: [], resources: {} },
          { ...base, network, packages: {}, credentials: [], setupCommands: [] },
        ]) {
          // biome-ignore lint/suspicious/noExplicitAny: deliberately incomplete
          await expect(store.createAgentConfig(req as any)).rejects.toThrow();
        }
        expect(await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 10 })).toEqual(
          [],
        );
      });

      it("preserves a provided agent environment verbatim", async () => {
        const ref = await newAgent({
          network: { type: "allowlist", domains: ["pypi.org"] },
          packages: { pip: ["pandas==2.2.0"] },
          credentials: [STRIPE, GITHUB],
          setupCommands: [MONID_KEY, SKILL_FILE],
          resources: { cpuCount: 4, memoryMB: 4096 },
        });
        expect(await store.getAgentConfig(ref)).toMatchObject({
          network: { type: "allowlist", domains: ["pypi.org"] },
          packages: { pip: ["pandas==2.2.0"] },
          credentials: [STRIPE, GITHUB],
          setupCommands: [MONID_KEY, SKILL_FILE],
          resources: { cpuCount: 4, memoryMB: 4096 },
        });
      });

      it("versions an environment change and carries it forward when an update omits it", async () => {
        const ref = await newAgent({
          network: { type: "allowlist", domains: ["pypi.org"] },
          packages: { pip: ["pandas==2.2.0"] },
        });
        const v1 = await store.getAgentConfig(ref);

        const v2 = await store.updateAgentConfig(ref, { network: { type: "none" }, version: 1 });
        expect(v2).toMatchObject({
          network: { type: "none" },
          packages: { pip: ["pandas==2.2.0"] },
          systemPrompt: v1?.systemPrompt,
          version: 2,
        });

        const v3 = await store.updateAgentConfig(ref, { packages: { npm: ["zod@4"] } });
        expect(v3).toMatchObject({
          network: { type: "none" },
          packages: { npm: ["zod@4"] },
          version: 3,
        });

        const v4 = await store.updateAgentConfig(ref, { systemPrompt: "behavior only" });
        expect(v4).toMatchObject({
          network: { type: "none" },
          packages: { npm: ["zod@4"] },
          credentials: [],
          version: 4,
        });

        const v5 = await store.updateAgentConfig(ref, { credentials: [GITHUB] });
        expect(v5).toMatchObject({
          network: { type: "none" },
          packages: { npm: ["zod@4"] },
          credentials: [GITHUB],
          version: 5,
        });
        const v6 = await store.updateAgentConfig(ref, { systemPrompt: "behavior again" });
        expect(v6).toMatchObject({ credentials: [GITHUB], setupCommands: [], version: 6 });

        const v7 = await store.updateAgentConfig(ref, { setupCommands: [MONID_KEY] });
        expect(v7).toMatchObject({
          network: { type: "none" },
          packages: { npm: ["zod@4"] },
          credentials: [GITHUB],
          setupCommands: [MONID_KEY],
          version: 7,
        });
        const v8 = await store.updateAgentConfig(ref, { systemPrompt: "behavior once more" });
        expect(v8).toMatchObject({ setupCommands: [MONID_KEY], resources: {}, version: 8 });

        const v9 = await store.updateAgentConfig(ref, { resources: { memoryMB: 4096 } });
        expect(v9).toMatchObject({
          network: { type: "none" },
          packages: { npm: ["zod@4"] },
          credentials: [GITHUB],
          setupCommands: [MONID_KEY],
          resources: { memoryMB: 4096 },
          version: 9,
        });
        const v10 = await store.updateAgentConfig(ref, { systemPrompt: "behavior at last" });
        expect(v10).toMatchObject({ resources: { memoryMB: 4096 }, version: 10 });

        // Every snapshot is whole: a pinned version keeps the world it had.
        expect(await store.getAgentConfig({ ...ref, version: 1 })).toEqual(v1);
        expect(await store.getAgentConfig({ ...ref, version: 2 })).toEqual(v2);
        expect(await store.getAgentConfig({ ...ref, version: 4 })).toEqual(v4);
      });

      it("rejects an invalid agent environment at the boundary", async () => {
        await expect(
          // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
          newAgent({ network: { type: "vpn" } as any }),
        ).rejects.toThrow();
        await expect(
          // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
          newAgent({ credentials: [{ ...GITHUB, type: "unsafe" }] as any }),
        ).rejects.toThrow();
        await expect(newAgent({ setupCommands: [" "] })).rejects.toThrow();
        await expect(newAgent({ resources: { memoryMB: 0 } })).rejects.toThrow();
        const ref = await newAgent();
        await expect(
          // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
          store.updateAgentConfig(ref, { packages: ["numpy"] } as any),
        ).rejects.toThrow();
        await expect(
          store.updateAgentConfig(ref, { credentials: [STRIPE, { ...GITHUB, env: STRIPE.env }] }),
        ).rejects.toThrow();
        await expect(
          // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
          store.updateAgentConfig(ref, { setupCommands: MONID_KEY } as any),
        ).rejects.toThrow();
        await expect(
          // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
          store.updateAgentConfig(ref, { resources: { memoryMb: 4096 } } as any),
        ).rejects.toThrow();
        expect((await store.getAgentConfig(ref))?.version).toBe(1);
      });

      it("returns undefined for unknown or foreign agent config refs", async () => {
        const ref = await newAgent({ namespace: "tenant-a" });
        expect(
          await store.getAgentConfig({ namespace: DEFAULT_NAMESPACE, agentConfigId: "nope" }),
        ).toBeUndefined();
        expect(
          await store.getAgentConfig({ namespace: "tenant-b", agentConfigId: ref.agentConfigId }),
        ).toBeUndefined();
        expect(
          await store.getAgentConfig({
            namespace: "tenant-b",
            agentConfigId: ref.agentConfigId,
            version: 1,
          }),
        ).toBeUndefined();
      });
    });

    describe("a config's skills", () => {
      it("stores a config created without skills as having none", async () => {
        const ref = await newAgent();
        expect((await store.getAgentConfig(ref))?.skills).toEqual([]);
        const [listed] = await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 1 });
        expect(listed?.skills).toEqual([]);
      });

      it("keeps the skills a config names, in order, each as it was written", async () => {
        const report = await newSkill({ name: "linear-report" });
        const review = await newSkill({ name: "code-review" });
        await store.updateSkill(review, {
          description: "Review a diff.",
          archive: archiveOf("code-review v2"),
        });
        // One follows its skill's latest, the other pins a version. The
        // one without a version stays without: it is not resolved here.
        const skills = [{ skillId: review.skillId, version: 1 }, { skillId: report.skillId }];

        const ref = await newAgent({ skills });
        expect((await store.getAgentConfig(ref))?.skills).toEqual(skills);
        expect("version" in (await store.getAgentConfig(ref))!.skills[1]!).toBe(false);
      });

      it("takes any version a skill has, the latest included", async () => {
        const skill = await newSkill();
        await store.updateSkill(skill, { description: "Second.", archive: archiveOf("v2") });
        for (const version of [1, 2]) {
          const ref = await newAgent({ skills: [{ skillId: skill.skillId, version }] });
          expect((await store.getAgentConfig(ref))?.skills).toEqual([
            { skillId: skill.skillId, version },
          ]);
        }
      });

      it("replaces the skills on update, carries them forward when omitted, and [] takes them away", async () => {
        const report = await newSkill({ name: "linear-report" });
        const review = await newSkill({ name: "code-review" });
        const ref = await newAgent({ skills: [{ skillId: report.skillId }] });

        const carried = await store.updateAgentConfig(ref, { systemPrompt: "new prompt" });
        expect(carried).toMatchObject({ version: 2, skills: [{ skillId: report.skillId }] });

        const replaced = await store.updateAgentConfig(ref, {
          skills: [{ skillId: review.skillId, version: 1 }],
        });
        expect(replaced).toMatchObject({
          version: 3,
          systemPrompt: "new prompt",
          skills: [{ skillId: review.skillId, version: 1 }],
        });

        const emptied = await store.updateAgentConfig(ref, { skills: [] });
        expect(emptied).toMatchObject({ version: 4, skills: [] });
        expect(await store.getAgentConfig(ref)).toEqual(emptied);

        // Each version keeps the skills it was written with.
        expect((await store.getAgentConfig({ ...ref, version: 1 }))?.skills).toEqual([
          { skillId: report.skillId },
        ]);
        expect((await store.getAgentConfig({ ...ref, version: 3 }))?.skills).toEqual([
          { skillId: review.skillId, version: 1 },
        ]);
      });

      it("refuses a skill the namespace doesn't have, and a version the skill doesn't have", async () => {
        const skill = await newSkill();
        const foreign = await newSkill({ namespace: "tenant-b" });
        const refused = [
          { skills: [{ skillId: "nope" }], message: "unknown skill: nope" },
          // Another namespace's skill is unknown, exactly like no skill.
          {
            skills: [{ skillId: foreign.skillId }],
            message: `unknown skill: ${foreign.skillId}`,
          },
          {
            skills: [{ skillId: skill.skillId, version: 2 }],
            message: `unknown skill: ${skill.skillId} at version 2`,
          },
          // One bad entry refuses the whole list.
          {
            skills: [{ skillId: skill.skillId }, { skillId: "nope" }],
            message: "unknown skill: nope",
          },
        ];

        const ref = await newAgent({ skills: [{ skillId: skill.skillId }] });
        for (const { skills, message } of refused) {
          await expect(newAgent({ skills })).rejects.toThrow(message);
          await expect(store.updateAgentConfig(ref, { skills })).rejects.toThrow(message);
        }
        // Nothing was written: no config, and no version of the one there.
        expect(
          await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 10 }),
        ).toHaveLength(1);
        expect(await store.getAgentConfig(ref)).toMatchObject({
          version: 1,
          skills: [{ skillId: skill.skillId }],
        });
        // The same id is a skill in its own namespace.
        const there = await newAgent({
          namespace: "tenant-b",
          skills: [{ skillId: foreign.skillId }],
        });
        expect((await store.getAgentConfig(there))?.skills).toEqual([{ skillId: foreign.skillId }]);
      });

      it("refuses two skills that share a name, on create and on update", async () => {
        const first = await newSkill({ name: "linear-report" });
        const second = await newSkill({ name: "linear-report" });
        const other = await newSkill({ name: "code-review" });
        const skills = [
          { skillId: first.skillId },
          { skillId: other.skillId },
          { skillId: second.skillId, version: 1 },
        ];

        const clash = await newAgent({ skills }).catch((error: unknown) => error);
        expect(clash).toBeInstanceOf(DuplicateSkillNameError);
        expect(clash).toMatchObject({
          skillName: "linear-report",
          skillIds: [first.skillId, second.skillId],
        });
        expect((clash as Error).message).toBe(
          `skills ${first.skillId} and ${second.skillId} are both named linear-report: ` +
            "an agent config's skills need different names",
        );
        expect(await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 10 })).toEqual(
          [],
        );

        // Either of the two alone is fine, and so is swapping one for the other.
        const ref = await newAgent({ skills: [{ skillId: first.skillId }] });
        await expect(store.updateAgentConfig(ref, { skills })).rejects.toBeInstanceOf(
          DuplicateSkillNameError,
        );
        expect((await store.getAgentConfig(ref))?.version).toBe(1);
        expect(
          await store.updateAgentConfig(ref, { skills: [{ skillId: second.skillId }] }),
        ).toMatchObject({ version: 2, skills: [{ skillId: second.skillId }] });
      });

      it("refuses a skill listed twice at the boundary", async () => {
        const skill = await newSkill();
        await store.updateSkill(skill, { description: "Second.", archive: archiveOf("v2") });
        const skills = [
          { skillId: skill.skillId, version: 1 },
          { skillId: skill.skillId, version: 2 },
        ];
        await expect(newAgent({ skills })).rejects.toThrow(/already listed/);
        const ref = await newAgent();
        await expect(store.updateAgentConfig(ref, { skills })).rejects.toThrow(/already listed/);
      });

      it("answers for the config before its skills: unknown is absent, archived is archived", async () => {
        const skills = [{ skillId: "nope" }];
        await expect(
          store.updateAgentConfig(
            { namespace: DEFAULT_NAMESPACE, agentConfigId: "nope" },
            { skills },
          ),
        ).resolves.toBeUndefined();

        const ref = await newAgent();
        await store.archiveAgentConfig(ref);
        await expect(store.updateAgentConfig(ref, { skills })).rejects.toBeInstanceOf(
          ArchivedError,
        );
      });

      it("leaves a config's skills alone when a skill gets a new version", async () => {
        const skill = await newSkill();
        const ref = await newAgent({ skills: [{ skillId: skill.skillId }] });
        const before = await store.getAgentConfig(ref);
        await store.updateSkill(skill, { description: "Second.", archive: archiveOf("v2") });
        expect(await store.getAgentConfig(ref)).toEqual(before);
      });
    });

    describe("archiving agent configs", () => {
      it("marks the config archived without touching what it says", async () => {
        const ref = await newAgent({ systemPrompt: "v1" });
        await store.updateAgentConfig(ref, { systemPrompt: "v2" });
        const before = await store.getAgentConfig(ref);
        clock.advance(1_000);

        const archived = await store.archiveAgentConfig(ref);

        // Archiving retires the config; it does not edit it — same version,
        // same payload, same updatedAt, one new fact.
        expect(archived).toMatchObject({ ...before, archivedAt: expect.any(String) });
        expect(await store.getAgentConfig(ref)).toEqual(archived);
      });

      it("stores absence as absence — an unarchived config has no archivedAt key", async () => {
        const config = await store.getAgentConfig(await newAgent());
        expect(config).toBeDefined();
        expect("archivedAt" in config!).toBe(false);
      });

      it("is idempotent — the terminal state has no second transition", async () => {
        const ref = await newAgent();
        const first = await store.archiveAgentConfig(ref);
        clock.advance(1_000);
        const second = await store.archiveAgentConfig(ref);

        expect(second).toEqual(first);
        expect(second?.archivedAt).toBe(first?.archivedAt);
      });

      it("makes the config read-only: every mutation throws ArchivedError", async () => {
        const ref = await newAgent({ systemPrompt: "final" });
        await store.archiveAgentConfig(ref);

        for (const req of [
          { systemPrompt: "after" },
          { inference: { provider: "fake", model: "m2" } },
          { metadata: { note: "after" } },
          { network: { type: "none" } as const },
          { packages: { pip: ["numpy"] } },
          { credentials: [GITHUB] },
          { setupCommands: [MONID_KEY] },
          { resources: { memoryMB: 4096 } },
          { systemPrompt: "after", version: 1 },
        ]) {
          await expect(store.updateAgentConfig(ref, req)).rejects.toMatchObject({
            name: "ArchivedError",
            namespace: ref.namespace,
            resourceId: ref.agentConfigId,
            resourceKind: "agent",
          });
        }
        expect(await store.getAgentConfig(ref)).toMatchObject({
          systemPrompt: "final",
          version: 1,
        });
      });

      it("reports archived before stale — the version is not what the caller can fix", async () => {
        const ref = await newAgent();
        await store.updateAgentConfig(ref, { systemPrompt: "v2" });
        await store.archiveAgentConfig(ref);

        await expect(
          store.updateAgentConfig(ref, { systemPrompt: "x", version: 1 }),
        ).rejects.toBeInstanceOf(ArchivedError);
      });

      it("keeps an empty update a read — it mutates nothing, so nothing is forbidden", async () => {
        const ref = await newAgent();
        const archived = await store.archiveAgentConfig(ref);
        expect(await store.updateAgentConfig(ref, {})).toEqual(archived);
      });

      it("stays readable — get, every version, and the list still answer", async () => {
        const ref = await newAgent({ systemPrompt: "v1" });
        await store.updateAgentConfig(ref, { systemPrompt: "v2" });
        const archived = await store.archiveAgentConfig(ref);

        expect(await store.getAgentConfig(ref)).toEqual(archived);
        expect(
          (await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 10 })).map(
            (c) => c.agentConfigId,
          ),
        ).toContain(ref.agentConfigId);
        // The identity retired, not a snapshot: every version reads back,
        // and each one carries the mark.
        for (const version of [1, 2]) {
          expect(await store.getAgentConfig({ ...ref, version })).toMatchObject({
            version,
            archivedAt: archived?.archivedAt,
          });
        }
      });

      it("refuses a new session naming an archived config, at any version", async () => {
        const agentConfigRef = await newAgent();
        await store.updateAgentConfig(agentConfigRef, { systemPrompt: "v2" });
        await store.archiveAgentConfig(agentConfigRef);

        await expect(
          store.createSession({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
          }),
        ).rejects.toBeInstanceOf(ArchivedError);
        await expect(
          store.createSession({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
            agentConfigVersion: 1,
          }),
        ).rejects.toBeInstanceOf(ArchivedError);
      });

      it("lets sessions that already reference it run on", async () => {
        const agentConfigRef = await newAgent({ systemPrompt: "pinned" });
        const sessionRef = await store.createSession({
          namespace: DEFAULT_NAMESPACE,
          agentConfigId: agentConfigRef.agentConfigId,
        });
        await store.archiveAgentConfig(agentConfigRef);

        // The session still resolves the behavior it pinned, and still runs:
        // archiving stops new references, not existing work.
        const session = await store.getSession(sessionRef);
        expect(
          (
            await store.getAgentConfig({
              ...agentConfigRef,
              version: session!.agentConfigVersion,
            })
          )?.systemPrompt,
        ).toBe("pinned");
        const { itemRef, token } = await startAndClaim(sessionRef);
        await store.commitStep({
          itemRef,
          token,
          append: [assistant("still here")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(await store.readEntries(sessionRef)).toHaveLength(2);
      });

      it("settles a create/archive race one of the two legal ways", async () => {
        const agentConfigRef = await newAgent();

        const [created, archived] = await Promise.allSettled([
          store.createSession({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
          }),
          store.archiveAgentConfig(agentConfigRef),
        ]);

        // The archive always lands: nothing outranks the terminal state.
        expect(archived.status).toBe("fulfilled");
        // The session either committed ahead of it or was refused by it —
        // a third outcome (a deadlock, a session on an archived config)
        // would mean the two writes are not serialized.
        if (created.status === "fulfilled") {
          expect(await store.getSession(created.value)).toBeDefined();
        } else {
          expect(created.reason).toBeInstanceOf(ArchivedError);
        }
        // Whoever won, the door is shut behind them.
        await expect(
          store.createSession({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
          }),
        ).rejects.toBeInstanceOf(ArchivedError);
      });

      it("treats an unknown or foreign archive target as absent", async () => {
        const ref = await newAgent({ namespace: "tenant-a" });
        expect(
          await store.archiveAgentConfig({ namespace: "tenant-a", agentConfigId: "nope" }),
        ).toBeUndefined();
        expect(
          await store.archiveAgentConfig({
            namespace: "tenant-b",
            agentConfigId: ref.agentConfigId,
          }),
        ).toBeUndefined();
        // The foreign archive touched nothing.
        expect(await store.getAgentConfig(ref)).toMatchObject({ namespace: "tenant-a" });
        expect("archivedAt" in (await store.getAgentConfig(ref))!).toBe(false);
      });
    });

    describe("listing configs", () => {
      /** n configs, each a tick newer than the last, oldest id first. */
      async function agentConfigIds(n: number, namespace?: string): Promise<string[]> {
        const ids: string[] = [];
        for (let i = 0; i < n; i++) {
          const ref = await newAgent({
            inference: { provider: "fake", model: `m${i}` },
            ...(namespace === undefined ? {} : { namespace }),
          });
          ids.push(ref.agentConfigId);
          clock.advance(1_000);
        }
        return ids;
      }

      /** Walk the whole list one small page at a time. */
      async function walk(namespace: string, limit: number): Promise<string[]> {
        const ids: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 20; guard++) {
          const page = await store.listAgentConfigs({ namespace, limit, after });
          expect(page.length).toBeLessThanOrEqual(limit);
          if (page.length === 0) return ids;
          ids.push(...page.map((c) => c.agentConfigId));
          after = page[page.length - 1]?.agentConfigId;
        }
        throw new Error("walk did not terminate");
      }

      it("lists a namespace's configs newest first, whole rows", async () => {
        const [oldest, middle, newest] = await agentConfigIds(3);
        const configs = await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(configs.map((c) => c.agentConfigId)).toEqual([newest, middle, oldest]);
        // The same shape a get returns — one row mapping, not two.
        expect(configs[0]).toEqual(
          await store.getAgentConfig({ namespace: DEFAULT_NAMESPACE, agentConfigId: newest! }),
        );
      });

      it("bounds the page at limit and resumes strictly after the cursor", async () => {
        const [oldest, middle, newest] = await agentConfigIds(3);
        const first = await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 2 });
        expect(first.map((c) => c.agentConfigId)).toEqual([newest, middle]);
        const second = await store.listAgentConfigs({
          namespace: DEFAULT_NAMESPACE,
          limit: 2,
          after: middle,
        });
        expect(second.map((c) => c.agentConfigId)).toEqual([oldest]);
        expect(
          await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 2, after: oldest }),
        ).toEqual([]);
      });

      it("pages an unadvanced clock without dropping or duplicating a row", async () => {
        // No clock advance: created_at ties are likely, so this pins the
        // (createdAt, id) key's total order — walking in pages must equal
        // the whole list exactly.
        for (let i = 0; i < 5; i++) {
          await newAgent();
        }
        const whole = await store.listAgentConfigs({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(whole).toHaveLength(5);
        expect(await walk(DEFAULT_NAMESPACE, 2)).toEqual(whole.map((c) => c.agentConfigId));
      });

      it("scopes the list to one namespace — a page walk never crosses the boundary", async () => {
        const a = await agentConfigIds(3, "tenant-a");
        const b = await agentConfigIds(2, "tenant-b");
        expect(await walk("tenant-a", 2)).toEqual([...a].reverse());
        expect(await walk("tenant-b", 2)).toEqual([...b].reverse());
        expect(await store.listAgentConfigs({ namespace: "tenant-c", limit: 10 })).toEqual([]);
      });

      it("rejects a cursor it cannot resolve — a foreign one like a nonexistent one", async () => {
        const [foreign] = await agentConfigIds(1, "tenant-b");
        await expect(
          store.listAgentConfigs({ namespace: "tenant-a", limit: 10, after: "nope" }),
        ).rejects.toThrow("unknown cursor");
        await expect(
          store.listAgentConfigs({ namespace: "tenant-a", limit: 10, after: foreign }),
        ).rejects.toThrow("unknown cursor");
      });
    });

    describe("skills", () => {
      it("round-trips a skill through create and get, at version 1", async () => {
        const ref = await newSkill();
        expect(ref).toEqual({ namespace: DEFAULT_NAMESPACE, skillId: expect.any(String) });

        const skill = await store.getSkill(ref);
        expect(skill).toEqual({
          ...ref,
          name: "linear-report",
          description: "Report progress to Linear. Use when a task came from a Linear issue.",
          archive: archiveOf("linear-report v1"),
          version: 1,
          createdAt: expect.any(String),
          updatedAt: expect.any(String),
        });
        expect(skill?.updatedAt).toBe(skill?.createdAt);
      });

      it("rejects an invalid create request at the boundary", async () => {
        const valid = {
          namespace: DEFAULT_NAMESPACE,
          name: "linear-report",
          description: "Report progress to Linear.",
          archive: archiveOf("linear-report v1"),
        };
        for (const invalid of [
          { ...valid, namespace: "" },
          { ...valid, name: "" },
          { ...valid, name: "Linear-Report" },
          { ...valid, name: "linear_report" },
          { ...valid, name: "-linear" },
          { ...valid, name: "linear--report" },
          { ...valid, name: "a".repeat(65) },
          { ...valid, description: "" },
          { ...valid, description: " \n" },
          { ...valid, description: "d".repeat(1025) },
          { ...valid, archive: "not-a-digest" },
          { ...valid, archive: archiveOf("x").toUpperCase() },
          { namespace: valid.namespace, name: valid.name, description: valid.description },
        ]) {
          await expect(store.createSkill(invalid as CreateSkillRequest)).rejects.toThrow();
        }
        expect(await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 10 })).toEqual([]);
      });

      it("makes a second skill of a name the namespace already has — a name is not an identity", async () => {
        const first = await newSkill();
        const before = await store.getSkill(first);
        clock.advance(1_000);

        const second = await newSkill({
          description: "Another skill by the same name.",
          archive: archiveOf("another"),
        });

        expect(second.skillId).not.toBe(first.skillId);
        expect(await store.getSkill(second)).toMatchObject({
          name: "linear-report",
          description: "Another skill by the same name.",
          archive: archiveOf("another"),
          version: 1,
        });
        // The first is untouched: a create never adds a version to it.
        expect(await store.getSkill(first)).toEqual(before);
        const listed = await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(listed.map((skill) => skill.skillId)).toEqual([second.skillId, first.skillId]);
      });

      it("versions skills that share a name apart", async () => {
        const first = await newSkill();
        const second = await newSkill();

        await store.updateSkill(first, { description: "second", archive: archiveOf("v2") });

        expect((await store.getSkill(first))?.version).toBe(2);
        expect((await store.getSkill(second))?.version).toBe(1);
        expect(await store.getSkill({ ...second, version: 2 })).toBeUndefined();
      });

      it("makes a skill of every concurrent create of one name", async () => {
        const refs = await Promise.all(
          Array.from({ length: 6 }, (_, i) => newSkill({ archive: archiveOf(`racer ${i}`) })),
        );

        expect(new Set(refs.map((ref) => ref.skillId)).size).toBe(6);
        expect(await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 10 })).toHaveLength(6);
      });

      it("keeps one name in two namespaces as two skills", async () => {
        const a = await newSkill({ namespace: "tenant-a", archive: archiveOf("a") });
        const b = await newSkill({ namespace: "tenant-b", archive: archiveOf("b") });

        expect(b.skillId).not.toBe(a.skillId);
        expect((await store.getSkill(a))?.archive).toBe(archiveOf("a"));
        expect((await store.getSkill(b))?.archive).toBe(archiveOf("b"));
      });

      it("adds a version on update, keeping the skill's id, name and createdAt", async () => {
        const ref = await newSkill();
        const first = await store.getSkill(ref);
        clock.advance(60_000);

        const updated = await store.updateSkill(ref, {
          description: "Report progress and blockers to Linear.",
          archive: archiveOf("linear-report v2"),
        });

        expect(updated).toEqual({
          ...ref,
          name: "linear-report",
          description: "Report progress and blockers to Linear.",
          archive: archiveOf("linear-report v2"),
          version: 2,
          createdAt: first?.createdAt,
          updatedAt: expect.any(String),
        });
        // The version's own time, not the skill's.
        expect(
          Date.parse(updated!.updatedAt) - Date.parse(first!.updatedAt),
        ).toBeGreaterThanOrEqual(60_000);
        // A get without a version is the latest.
        expect(await store.getSkill(ref)).toEqual(updated);
      });

      it("keeps every prior skill version as an immutable snapshot", async () => {
        const ref = await newSkill();
        const v1 = await store.getSkill(ref);
        clock.advance(1_000);
        const v2 = await store.updateSkill(ref, {
          description: "second",
          archive: archiveOf("linear-report v2"),
        });
        clock.advance(1_000);
        const v3 = await store.updateSkill(ref, {
          description: "third",
          archive: archiveOf("linear-report v3"),
        });

        expect(await store.getSkill({ ...ref, version: 1 })).toEqual(v1);
        expect(await store.getSkill({ ...ref, version: 2 })).toEqual(v2);
        expect(await store.getSkill({ ...ref, version: 3 })).toEqual(v3);
        expect(await store.getSkill({ ...ref, version: 4 })).toBeUndefined();
        expect([v1?.version, v2?.version, v3?.version]).toEqual([1, 2, 3]);
      });

      it("adds a version for a repeat of the current upload too", async () => {
        const ref = await newSkill();
        const first = await store.getSkill(ref);

        const repeat = await store.updateSkill(ref, {
          description: first!.description,
          archive: first!.archive,
        });

        expect(repeat).toMatchObject({
          version: 2,
          description: first!.description,
          archive: first!.archive,
        });
      });

      it("gives each of several concurrent updates a version of its own", async () => {
        const ref = await newSkill();

        const updated = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            store.updateSkill(ref, {
              description: `upload ${i}`,
              archive: archiveOf(`upload ${i}`),
            }),
          ),
        );

        expect(updated.map((skill) => skill?.version).sort()).toEqual([2, 3, 4, 5, 6, 7]);
        expect((await store.getSkill(ref))?.version).toBe(7);
        // Each version holds exactly the upload that was handed its number.
        for (const skill of updated) {
          expect(await store.getSkill({ ...ref, version: skill!.version })).toEqual(skill);
        }
      });

      it("treats an unknown or foreign update target as absent", async () => {
        const ref = await newSkill({ namespace: "tenant-a" });
        const before = await store.getSkill(ref);
        const upload = { description: "second", archive: archiveOf("v2") };

        expect(
          await store.updateSkill({ namespace: "tenant-a", skillId: "nope" }, upload),
        ).toBeUndefined();
        expect(
          await store.updateSkill({ namespace: "tenant-b", skillId: ref.skillId }, upload),
        ).toBeUndefined();
        expect(await store.getSkill(ref)).toEqual(before);
      });

      it("rejects an invalid update request at the boundary", async () => {
        const ref = await newSkill();
        const before = await store.getSkill(ref);

        for (const invalid of [
          { description: "", archive: archiveOf("v2") },
          { description: "second", archive: "not-a-digest" },
          { description: "second" },
          { archive: archiveOf("v2") },
          {},
        ]) {
          await expect(
            store.updateSkill(ref, invalid as { description: string; archive: string }),
          ).rejects.toThrow();
        }
        expect(await store.getSkill(ref)).toEqual(before);
      });

      it("returns undefined for unknown or foreign skill refs, and rejects a version that is not one", async () => {
        const ref = await newSkill({ namespace: "tenant-a" });

        expect(await store.getSkill({ namespace: "tenant-a", skillId: "nope" })).toBeUndefined();
        expect(
          await store.getSkill({ namespace: "tenant-b", skillId: ref.skillId }),
        ).toBeUndefined();
        expect(
          await store.getSkill({ namespace: "tenant-b", skillId: ref.skillId, version: 1 }),
        ).toBeUndefined();
        for (const version of [0, -1, 1.5, 2_147_483_648]) {
          await expect(store.getSkill({ ...ref, version })).rejects.toThrow();
        }
      });
    });

    describe("listing skills", () => {
      /** n skills, each a tick newer than the last, oldest id first. */
      async function skillIds(n: number, namespace = DEFAULT_NAMESPACE): Promise<string[]> {
        const ids: string[] = [];
        for (let i = 0; i < n; i++) {
          const ref = await store.createSkill({
            namespace,
            name: `skill-${i}`,
            description: `skill ${i}`,
            archive: archiveOf(`skill ${i}`),
          });
          ids.push(ref.skillId);
          clock.advance(1_000);
        }
        return ids;
      }

      /** Walk the whole list one small page at a time. */
      async function walk(namespace: string, limit: number): Promise<string[]> {
        const ids: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 20; guard++) {
          const page = await store.listSkills({ namespace, limit, after });
          expect(page.length).toBeLessThanOrEqual(limit);
          if (page.length === 0) return ids;
          ids.push(...page.map((skill) => skill.skillId));
          after = page[page.length - 1]?.skillId;
        }
        throw new Error("walk did not terminate");
      }

      it("lists a namespace's skills newest first, whole rows", async () => {
        const [oldest, middle, newest] = await skillIds(3);
        const skills = await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(skills.map((skill) => skill.skillId)).toEqual([newest, middle, oldest]);
        // The same shape a get returns — one row mapping, not two.
        expect(skills[0]).toEqual(
          await store.getSkill({ namespace: DEFAULT_NAMESPACE, skillId: newest! }),
        );
      });

      it("lists each skill once, at its latest version, where its creation put it", async () => {
        const [oldest, middle, newest] = await skillIds(3);
        // An upload to the oldest skill changes what its row says, not
        // where it sorts: the order is the skills' creation order.
        const updated = await store.updateSkill(
          { namespace: DEFAULT_NAMESPACE, skillId: oldest! },
          { description: "second", archive: archiveOf("second") },
        );

        const skills = await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(skills.map((skill) => skill.skillId)).toEqual([newest, middle, oldest]);
        expect(skills[2]).toEqual(updated);
        expect(skills[2]?.version).toBe(2);
      });

      it("bounds the page at limit and resumes strictly after the cursor", async () => {
        const [oldest, middle, newest] = await skillIds(3);
        const first = await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 2 });
        expect(first.map((skill) => skill.skillId)).toEqual([newest, middle]);
        const second = await store.listSkills({
          namespace: DEFAULT_NAMESPACE,
          limit: 2,
          after: middle,
        });
        expect(second.map((skill) => skill.skillId)).toEqual([oldest]);
        expect(
          await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 2, after: oldest }),
        ).toEqual([]);
      });

      it("pages an unadvanced clock without dropping or duplicating a row", async () => {
        // No clock advance: created_at ties are likely, so this pins the
        // (createdAt, id) key's total order — walking in pages must equal
        // the whole list exactly.
        for (let i = 0; i < 5; i++) {
          await store.createSkill({
            namespace: DEFAULT_NAMESPACE,
            name: `tied-${i}`,
            description: `tied ${i}`,
            archive: archiveOf(`tied ${i}`),
          });
        }
        const whole = await store.listSkills({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(whole).toHaveLength(5);
        expect(await walk(DEFAULT_NAMESPACE, 2)).toEqual(whole.map((skill) => skill.skillId));
      });

      it("scopes the list to one namespace — a page walk never crosses the boundary", async () => {
        const a = await skillIds(3, "tenant-a");
        const b = await skillIds(2, "tenant-b");
        expect(await walk("tenant-a", 2)).toEqual([...a].reverse());
        expect(await walk("tenant-b", 2)).toEqual([...b].reverse());
        expect(await store.listSkills({ namespace: "tenant-c", limit: 10 })).toEqual([]);
      });

      it("rejects a cursor it cannot resolve — a foreign one like a nonexistent one", async () => {
        const [foreign] = await skillIds(1, "tenant-b");
        await expect(
          store.listSkills({ namespace: "tenant-a", limit: 10, after: "nope" }),
        ).rejects.toThrow("unknown cursor");
        await expect(
          store.listSkills({ namespace: "tenant-a", limit: 10, after: foreign }),
        ).rejects.toThrow("unknown cursor");
      });
    });

    describe("sessions", () => {
      it("round-trips a session", async () => {
        const sessionRef = await newSession();
        expect(sessionRef.namespace).toBe(DEFAULT_NAMESPACE);
        const session = await store.getSession(sessionRef);
        expect(session?.sessionId).toBe(sessionRef.sessionId);
        expect(session?.namespace).toBe(DEFAULT_NAMESPACE);
        expect(session?.agentConfigId).toBeDefined();
        expect(session?.agentConfigVersion).toBe(1);
      });

      it("takes its environment from the pinned version — an edit reaches only later sessions", async () => {
        const agentConfigRef = await newAgent({
          network: { type: "none" },
          packages: { pip: ["numpy"] },
          credentials: [GITHUB],
          setupCommands: [MONID_KEY],
          resources: { memoryMB: 2048 },
        });
        const before = await newSessionOn(agentConfigRef);
        await store.updateAgentConfig(agentConfigRef, {
          network: { type: "allowlist", domains: ["example.com"] },
          packages: { npm: ["zod"] },
          credentials: [STRIPE],
          setupCommands: [SKILL_FILE],
          resources: { cpuCount: 4, memoryMB: 4096 },
        });
        const after = await newSessionOn(agentConfigRef);

        const environmentOf = async (ref: SessionRef) => {
          const session = await store.getSession(ref);
          const config = await store.getAgentConfig({
            ...agentConfigRef,
            version: session!.agentConfigVersion,
          });
          return {
            network: config?.network,
            packages: config?.packages,
            credentials: config?.credentials,
            setupCommands: config?.setupCommands,
            resources: config?.resources,
          };
        };
        expect(await environmentOf(before)).toEqual({
          network: { type: "none" },
          packages: { pip: ["numpy"] },
          credentials: [GITHUB],
          setupCommands: [MONID_KEY],
          resources: { memoryMB: 2048 },
        });
        expect(await environmentOf(after)).toEqual({
          network: { type: "allowlist", domains: ["example.com"] },
          packages: { npm: ["zod"] },
          credentials: [STRIPE],
          setupCommands: [SKILL_FILE],
          resources: { cpuCount: 4, memoryMB: 4096 },
        });
      });

      it("pins the latest agent version when the session is created", async () => {
        const agentConfigRef = await newAgent({
          inference: { provider: "fake", model: "m1" },
          systemPrompt: "v1",
        });
        await store.updateAgentConfig(agentConfigRef, { systemPrompt: "v2", version: 1 });
        const sessionRef = await store.createSession({
          namespace: DEFAULT_NAMESPACE,
          agentConfigId: agentConfigRef.agentConfigId,
        });
        await store.updateAgentConfig(agentConfigRef, { systemPrompt: "v3", version: 2 });

        const session = await store.getSession(sessionRef);
        expect(session?.agentConfigVersion).toBe(2);
        expect(
          (
            await store.getAgentConfig({
              ...agentConfigRef,
              version: session!.agentConfigVersion,
            })
          )?.systemPrompt,
        ).toBe("v2");
      });

      it("pins an explicitly requested agent version", async () => {
        const agentConfigRef = await newAgent({ systemPrompt: "v1" });
        await store.updateAgentConfig(agentConfigRef, { systemPrompt: "v2", version: 1 });

        const sessionRef = await store.createSession({
          namespace: DEFAULT_NAMESPACE,
          agentConfigId: agentConfigRef.agentConfigId,
          agentConfigVersion: 1,
        });

        expect((await store.getSession(sessionRef))?.agentConfigVersion).toBe(1);
      });

      it("bindSandbox: first writer wins, losers learn the winner", async () => {
        const sessionRef = await newSession();
        expect((await store.getSession(sessionRef))?.sandboxId).toBeUndefined();

        expect(await store.bindSandbox(sessionRef, "sbx_a")).toBe("sbx_a");
        // The loser's candidate is not recorded; it gets the winner back.
        expect(await store.bindSandbox(sessionRef, "sbx_b")).toBe("sbx_a");
        expect((await store.getSession(sessionRef))?.sandboxId).toBe("sbx_a");
      });

      it("bindSandbox replaces only the expected previous binding", async () => {
        const sessionRef = await newSession();
        await store.bindSandbox(sessionRef, "sbx_a");

        // Wrong expectation: nothing written, the current binding returns.
        expect(await store.bindSandbox(sessionRef, "sbx_c", "sbx_b")).toBe("sbx_a");
        expect((await store.getSession(sessionRef))?.sandboxId).toBe("sbx_a");

        // Right expectation: the dead binding is replaced.
        expect(await store.bindSandbox(sessionRef, "sbx_c", "sbx_a")).toBe("sbx_c");
        expect((await store.getSession(sessionRef))?.sandboxId).toBe("sbx_c");
      });

      it("bindSandbox rejects an unknown or foreign session", async () => {
        await expect(
          store.bindSandbox({ namespace: DEFAULT_NAMESPACE, sessionId: "nope" }, "sbx_a"),
        ).rejects.toThrow("unknown session");
        const sessionRef = await newSession();
        await expect(
          store.bindSandbox({ ...sessionRef, namespace: "tenant-b" }, "sbx_a"),
        ).rejects.toThrow("unknown session");
      });

      it("rejects a session naming an unknown agent config or version", async () => {
        await expect(
          store.createSession({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: "nope",
          }),
        ).rejects.toThrow();
        const agentConfigRef = await newAgent();
        await expect(
          store.createSession({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
            agentConfigVersion: 2,
          }),
        ).rejects.toThrow();
      });
    });

    describe("a session's skills", () => {
      const skillsOf = async (ref: SessionRef) => (await store.getSession(ref))?.skills;

      it("has none when its agent config names none", async () => {
        const session = await newSession();
        expect(await skillsOf(session)).toEqual([]);
        const [listed] = await store.listSessions({ namespace: DEFAULT_NAMESPACE, limit: 1 });
        expect(listed?.skills).toEqual([]);
      });

      it("settles each skill to one version: the one named, or the latest", async () => {
        const report = await newSkill({ name: "linear-report" });
        const review = await newSkill({ name: "code-review" });
        for (const skill of [report, review]) {
          await store.updateSkill(skill, { description: "Second.", archive: archiveOf("v2") });
          await store.updateSkill(skill, { description: "Third.", archive: archiveOf("v3") });
        }
        const agent = await newAgent({
          skills: [{ skillId: review.skillId, version: 2 }, { skillId: report.skillId }],
        });

        const session = await newSessionOn(agent);
        // In the config's order: the named version kept, the other at
        // its skill's latest.
        expect(await skillsOf(session)).toEqual([
          { skillId: review.skillId, version: 2 },
          { skillId: report.skillId, version: 3 },
        ]);
        // The config still follows the skill: nothing was written back.
        expect((await store.getAgentConfig(agent))?.skills).toEqual([
          { skillId: review.skillId, version: 2 },
          { skillId: report.skillId },
        ]);
      });

      it("keeps the versions it started with: a new upload reaches only later sessions", async () => {
        const skill = await newSkill();
        const pinned = await newSkill({ name: "code-review" });
        const agent = await newAgent({
          skills: [{ skillId: skill.skillId }, { skillId: pinned.skillId, version: 1 }],
        });

        const before = await newSessionOn(agent);
        for (const each of [skill, pinned]) {
          await store.updateSkill(each, { description: "Second.", archive: archiveOf("v2") });
        }
        const after = await newSessionOn(agent);

        expect(await skillsOf(before)).toEqual([
          { skillId: skill.skillId, version: 1 },
          { skillId: pinned.skillId, version: 1 },
        ]);
        // No agent config update in between: the config has one version.
        expect(await skillsOf(after)).toEqual([
          { skillId: skill.skillId, version: 2 },
          { skillId: pinned.skillId, version: 1 },
        ]);
        expect((await store.getAgentConfig(agent))?.version).toBe(1);

        // What the first session holds is still readable, as it was.
        expect(await store.getSkill({ ...skill, version: 1 })).toMatchObject({
          version: 1,
          archive: archiveOf("linear-report v1"),
        });
      });

      it("takes the skills of the agent config version it pins", async () => {
        const report = await newSkill({ name: "linear-report" });
        const review = await newSkill({ name: "code-review" });
        const agent = await newAgent({ skills: [{ skillId: report.skillId }] });
        await store.updateAgentConfig(agent, { skills: [{ skillId: review.skillId }] });
        await store.updateAgentConfig(agent, { skills: [] });

        const at = (agentConfigVersion?: number) =>
          store.createSession({ ...agent, agentConfigVersion }).then(skillsOf);
        expect(await at(1)).toEqual([{ skillId: report.skillId, version: 1 }]);
        expect(await at(2)).toEqual([{ skillId: review.skillId, version: 1 }]);
        expect(await at(3)).toEqual([]);
        expect(await at()).toEqual([]);
      });

      it("keeps its skills when its agent config changes or is archived", async () => {
        const skill = await newSkill();
        const agent = await newAgent({ skills: [{ skillId: skill.skillId }] });
        const session = await newSessionOn(agent);

        await store.updateAgentConfig(agent, { skills: [] });
        await store.archiveAgentConfig(agent);
        expect(await skillsOf(session)).toEqual([{ skillId: skill.skillId, version: 1 }]);
      });

      it("gives a task's session its skills the same way", async () => {
        const skill = await newSkill();
        await store.updateSkill(skill, { description: "Second.", archive: archiveOf("v2") });
        const agent = await newAgent({ skills: [{ skillId: skill.skillId }] });

        const taskRef = await store.createTask({
          ...agent,
          content: [{ type: "text", text: "go" }],
        });
        const task = await store.getTask(taskRef);
        expect(
          await skillsOf({ namespace: DEFAULT_NAMESPACE, sessionId: task!.sessionId }),
        ).toEqual([{ skillId: skill.skillId, version: 2 }]);
        // The session holds them; the task row does not repeat them.
        expect("skills" in task!).toBe(false);
      });
    });

    describe("tasks", () => {
      /** A task on a fresh config in `namespace`, asking for `text`. */
      async function newTask(text = "do the thing", namespace = DEFAULT_NAMESPACE) {
        const agentConfigRef = await newAgent({ namespace });
        const taskRef = await store.createTask({
          namespace,
          agentConfigId: agentConfigRef.agentConfigId,
          content: user(text).content,
        });
        return { agentConfigRef, taskRef };
      }

      /** Every session in the default namespace, archived ones too. */
      const allSessions = () =>
        store.listSessions({ namespace: DEFAULT_NAMESPACE, limit: 100, includeArchived: true });

      it("round-trips a task, absence as absence", async () => {
        const { agentConfigRef, taskRef } = await newTask("summarize the report");
        expect(taskRef.namespace).toBe(DEFAULT_NAMESPACE);

        const task = await store.getTask(taskRef);
        expect(task).toEqual({
          namespace: DEFAULT_NAMESPACE,
          taskId: taskRef.taskId,
          agentConfigId: agentConfigRef.agentConfigId,
          agentConfigVersion: 1,
          content: user("summarize the report").content,
          sessionId: expect.any(String),
          createdAt: expect.any(String),
        });
        expect(task).not.toHaveProperty("metadata");
      });

      it("keeps JSON null metadata on the task, and none on its session", async () => {
        const agentConfigRef = await newAgent();
        const taskRef = await store.createTask({
          namespace: DEFAULT_NAMESPACE,
          agentConfigId: agentConfigRef.agentConfigId,
          content: user("go").content,
          metadata: null,
        });
        const task = await store.getTask(taskRef);
        expect(task).toHaveProperty("metadata", null);
        const session = await store.getSession({
          namespace: DEFAULT_NAMESPACE,
          sessionId: task!.sessionId,
        });
        expect(session).not.toHaveProperty("metadata");
      });

      it("starts its session's first run — the content logged, one ready inference item", async () => {
        const { agentConfigRef, taskRef } = await newTask("summarize the report");
        const task = await store.getTask(taskRef);
        const sessionRef = { namespace: DEFAULT_NAMESPACE, sessionId: task!.sessionId };

        expect(await store.getSession(sessionRef)).toMatchObject({
          agentConfigId: agentConfigRef.agentConfigId,
          agentConfigVersion: task!.agentConfigVersion,
        });
        const entries = await store.readEntries(sessionRef);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          type: "message",
          seq: 0,
          message: user("summarize the report"),
        });
        const items = await store.listItems(sessionRef);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ type: "inference", status: "ready", attempt: 0 });
        // The worker finds it like any other run's first item.
        const claim = await store.claimItem({ leaseMs: 60_000 });
        expect(claim?.item.sessionId).toBe(task!.sessionId);
      });

      it("starts an ordinary session — a follow-up queues behind the task's run", async () => {
        const { taskRef } = await newTask();
        const task = await store.getTask(taskRef);
        const sessionRef = { namespace: DEFAULT_NAMESPACE, sessionId: task!.sessionId };

        expect((await store.intake(sessionRef, user("and also this"))).kind).toBe("queued");
        expect(await store.pendingInputs(sessionRef)).toHaveLength(1);
      });

      it("pins the latest agent version at creation — a later edit doesn't reach it", async () => {
        const agentConfigRef = await newAgent({ systemPrompt: "v1" });
        await store.updateAgentConfig(agentConfigRef, { systemPrompt: "v2" });
        const taskRef = await store.createTask({
          namespace: DEFAULT_NAMESPACE,
          agentConfigId: agentConfigRef.agentConfigId,
          content: user("go").content,
        });
        await store.updateAgentConfig(agentConfigRef, { systemPrompt: "v3" });

        const task = await store.getTask(taskRef);
        expect(task?.agentConfigVersion).toBe(2);
        const session = await store.getSession({
          namespace: DEFAULT_NAMESPACE,
          sessionId: task!.sessionId,
        });
        expect(session?.agentConfigVersion).toBe(2);
      });

      it("pins an explicitly requested agent version", async () => {
        const agentConfigRef = await newAgent({ systemPrompt: "v1" });
        await store.updateAgentConfig(agentConfigRef, { systemPrompt: "v2" });
        const taskRef = await store.createTask({
          namespace: DEFAULT_NAMESPACE,
          agentConfigId: agentConfigRef.agentConfigId,
          agentConfigVersion: 1,
          content: user("go").content,
        });

        const task = await store.getTask(taskRef);
        expect(task?.agentConfigVersion).toBe(1);
        const session = await store.getSession({
          namespace: DEFAULT_NAMESPACE,
          sessionId: task!.sessionId,
        });
        expect(session?.agentConfigVersion).toBe(1);
      });

      it("refuses an archived config and leaves nothing behind", async () => {
        const agentConfigRef = await newAgent();
        await store.archiveAgentConfig(agentConfigRef);

        await expect(
          store.createTask({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
            content: user("go").content,
          }),
        ).rejects.toBeInstanceOf(ArchivedError);
        expect(await allSessions()).toEqual([]);
      });

      it("rejects an unknown or foreign config or version as unknown, leaving nothing behind", async () => {
        const agentA = await newAgent({ namespace: "tenant-a" });
        const attempts = [
          { namespace: DEFAULT_NAMESPACE, agentConfigId: "nope" },
          { namespace: "tenant-b", agentConfigId: agentA.agentConfigId },
          { namespace: "tenant-a", agentConfigId: agentA.agentConfigId, agentConfigVersion: 2 },
        ];
        for (const attempt of attempts) {
          await expect(
            store.createTask({ ...attempt, content: user("go").content }),
          ).rejects.toThrow("unknown agent config");
        }
        for (const namespace of [DEFAULT_NAMESPACE, "tenant-a", "tenant-b"]) {
          expect(
            await store.listSessions({ namespace, limit: 100, includeArchived: true }),
          ).toEqual([]);
        }
      });

      it("rejects an invalid create request at the boundary", async () => {
        const agentConfigRef = await newAgent();
        await expect(
          store.createTask({
            agentConfigId: agentConfigRef.agentConfigId,
            content: user("go").content,
            // biome-ignore lint/suspicious/noExplicitAny: deliberately incomplete
          } as any),
        ).rejects.toThrow();
        await expect(
          store.createTask({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
            // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed
            content: "go" as any,
          }),
        ).rejects.toThrow();
        expect(await allSessions()).toEqual([]);
      });

      it("stamps the namespace on the task and its session", async () => {
        const { taskRef } = await newTask("go", "tenant-a");
        expect(taskRef.namespace).toBe("tenant-a");
        const task = await store.getTask(taskRef);
        expect(task?.namespace).toBe("tenant-a");
        expect(
          (await store.getSession({ namespace: "tenant-a", sessionId: task!.sessionId }))
            ?.namespace,
        ).toBe("tenant-a");
      });

      it("returns undefined for an unknown or foreign task", async () => {
        const { taskRef } = await newTask("go", "tenant-a");
        expect(
          await store.getTask({ namespace: DEFAULT_NAMESPACE, taskId: "nope" }),
        ).toBeUndefined();
        expect(await store.getTask({ ...taskRef, namespace: "tenant-b" })).toBeUndefined();
        expect(await store.getTask(taskRef)).toBeDefined();
      });
    });

    describe("listing tasks", () => {
      /** n tasks, each a tick newer than the last, oldest id first. */
      async function taskIds(n: number, namespace = DEFAULT_NAMESPACE): Promise<string[]> {
        const agentConfigRef = await newAgent({ namespace });
        const ids: string[] = [];
        for (let i = 0; i < n; i++) {
          const ref = await store.createTask({
            namespace,
            agentConfigId: agentConfigRef.agentConfigId,
            content: user(`task ${i}`).content,
          });
          ids.push(ref.taskId);
          clock.advance(1_000);
        }
        return ids;
      }

      /** Walk the whole list one small page at a time. */
      async function walk(namespace: string, limit: number): Promise<string[]> {
        const ids: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 20; guard++) {
          const page = await store.listTasks({ namespace, limit, after });
          expect(page.length).toBeLessThanOrEqual(limit);
          if (page.length === 0) return ids;
          ids.push(...page.map((t) => t.taskId));
          after = page[page.length - 1]?.taskId;
        }
        throw new Error("walk did not terminate");
      }

      it("lists a namespace's tasks newest first, whole rows", async () => {
        const [oldest, middle, newest] = await taskIds(3);
        const list = await store.listTasks({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(list.map((t) => t.taskId)).toEqual([newest, middle, oldest]);
        // The same shape a get returns — one row mapping, not two.
        expect(list[0]).toEqual(
          await store.getTask({ namespace: DEFAULT_NAMESPACE, taskId: newest! }),
        );
      });

      it("bounds the page at limit and resumes strictly after the cursor", async () => {
        const [oldest, middle, newest] = await taskIds(3);
        const first = await store.listTasks({ namespace: DEFAULT_NAMESPACE, limit: 2 });
        expect(first.map((t) => t.taskId)).toEqual([newest, middle]);
        const second = await store.listTasks({
          namespace: DEFAULT_NAMESPACE,
          limit: 2,
          after: middle,
        });
        expect(second.map((t) => t.taskId)).toEqual([oldest]);
        expect(
          await store.listTasks({ namespace: DEFAULT_NAMESPACE, limit: 2, after: oldest }),
        ).toEqual([]);
      });

      it("pages an unadvanced clock without dropping or duplicating a row", async () => {
        // No clock advance: created_at ties are likely, so this pins the
        // (createdAt, id) key's total order.
        const agentConfigRef = await newAgent();
        for (let i = 0; i < 5; i++) {
          await store.createTask({
            namespace: DEFAULT_NAMESPACE,
            agentConfigId: agentConfigRef.agentConfigId,
            content: user(`task ${i}`).content,
          });
        }
        const whole = await store.listTasks({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(whole).toHaveLength(5);
        expect(await walk(DEFAULT_NAMESPACE, 2)).toEqual(whole.map((t) => t.taskId));
      });

      it("scopes the list to one namespace — a page walk never crosses the boundary", async () => {
        const a = await taskIds(3, "tenant-a");
        const b = await taskIds(2, "tenant-b");
        expect(await walk("tenant-a", 2)).toEqual([...a].reverse());
        expect(await walk("tenant-b", 2)).toEqual([...b].reverse());
        expect(await store.listTasks({ namespace: "tenant-c", limit: 10 })).toEqual([]);
      });

      it("lists only tasks — a session created directly is not one", async () => {
        await newSession();
        expect(await store.listTasks({ namespace: DEFAULT_NAMESPACE, limit: 10 })).toEqual([]);
      });

      it("rejects a cursor it cannot resolve — a foreign one like a nonexistent one", async () => {
        const [foreign] = await taskIds(1, "tenant-b");
        await expect(
          store.listTasks({ namespace: "tenant-a", limit: 10, after: "nope" }),
        ).rejects.toThrow("unknown cursor");
        await expect(
          store.listTasks({ namespace: "tenant-a", limit: 10, after: foreign }),
        ).rejects.toThrow("unknown cursor");
      });
    });

    describe("archiving sessions", () => {
      it("marks an idle session archived without changing its durable inputs", async () => {
        const ref = await newSession({ metadata: { purpose: "audit" } });
        const before = await store.getSession(ref);
        clock.advance(1_000);

        const archived = await store.archiveSession(ref);

        expect(archived).toMatchObject({ ...before, archivedAt: expect.any(String) });
        expect(await store.getSession(ref)).toEqual(archived);
      });

      it("stores not archived as absence and preserves the first archive time", async () => {
        const ref = await newSession();
        const before = await store.getSession(ref);
        expect(before).toBeDefined();
        expect("archivedAt" in before!).toBe(false);

        const first = await store.archiveSession(ref);
        clock.advance(1_000);
        const second = await store.archiveSession(ref);
        expect(second).toEqual(first);
        expect(second?.archivedAt).toBe(first?.archivedAt);
      });

      it("makes client-side session writes read-only while history remains readable", async () => {
        const ref = await newSession();
        await store.requestCancel(ref); // history survives the transition
        const entries = await store.readEntries(ref);
        const archived = await store.archiveSession(ref);

        await expect(store.intake(ref, user("after"))).rejects.toMatchObject({
          name: "ArchivedError",
          namespace: ref.namespace,
          resourceId: ref.sessionId,
          resourceKind: "session",
        });
        await expect(store.requestCancel(ref)).rejects.toBeInstanceOf(ArchivedError);
        await expect(store.bindSandbox(ref, "sbx_after")).rejects.toBeInstanceOf(ArchivedError);
        expect(await store.getSession(ref)).toEqual(archived);
        expect(await store.readEntries(ref)).toEqual(entries);
      });

      it("refuses archive while an open item says the session is not idle", async () => {
        const ref = await newSession();
        const { itemRef, token } = await startAndClaim(ref);

        await expect(store.archiveSession(ref)).rejects.toMatchObject({
          name: "SessionNotIdleError",
          namespace: ref.namespace,
          sessionId: ref.sessionId,
        });
        expect("archivedAt" in (await store.getSession(ref))!).toBe(false);

        await store.commitStep({
          itemRef,
          token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        await expect(store.archiveSession(ref)).resolves.toMatchObject({
          archivedAt: expect.any(String),
        });
      });

      it("drains inputs parked by a cancelled run into the log", async () => {
        const ref = await newSession();
        const { itemRef, token } = await startAndClaim(ref);
        const queued = await store.intake(ref, user("queued during run"));
        expect(queued.kind).toBe("queued");
        await store.commitStep({
          itemRef,
          token,
          append: [],
          next: { kind: "end_run", status: "cancelled" },
        });
        expect(await store.pendingInputs(ref)).toHaveLength(1); // waiting on an intake

        await store.archiveSession(ref); // the intake it waits for can never come

        expect(await store.pendingInputs(ref)).toEqual([]);
        const entries = await store.readEntries(ref);
        expect(entries.at(-1)).toMatchObject({
          type: "message",
          message: user("queued during run"),
        });
        expect(await store.listItems(ref)).toHaveLength(1); // drained, never chained
      });

      it("serializes archive with intake into exactly one legal winner", async () => {
        const ref = await newSession();
        const [archive, intake] = await Promise.allSettled([
          store.archiveSession(ref),
          store.intake(ref, user("race")),
        ]);

        if (archive.status === "fulfilled") {
          expect(intake).toMatchObject({ reason: expect.any(ArchivedError) });
          expect(await store.getSession(ref)).toEqual(archive.value);
        } else {
          expect(archive.reason).toBeInstanceOf(SessionNotIdleError);
          expect(intake).toMatchObject({ status: "fulfilled", value: { kind: "started" } });
          expect("archivedAt" in (await store.getSession(ref))!).toBe(false);
        }
      });

      it("hides archived rows from the default list and includes them on request", async () => {
        const archivedRef = await newSession();
        clock.advance(1_000);
        const keptRef = await newSession();
        await store.archiveSession(archivedRef);

        const listed = await store.listSessions({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(listed.map((session) => session.sessionId)).toContain(keptRef.sessionId);
        expect(listed.map((session) => session.sessionId)).not.toContain(archivedRef.sessionId);

        const all = await store.listSessions({
          namespace: DEFAULT_NAMESPACE,
          limit: 10,
          includeArchived: true,
        });
        expect(all.map((session) => session.sessionId)).toEqual([
          keptRef.sessionId,
          archivedRef.sessionId,
        ]);
        expect(all.find((session) => session.sessionId === archivedRef.sessionId)).toEqual(
          await store.getSession(archivedRef),
        );
      });

      it("treats an unknown or foreign archive target as absent", async () => {
        const ref = await newSession({ namespace: "tenant-a" });
        expect(
          await store.archiveSession({ namespace: "tenant-a", sessionId: "nope" }),
        ).toBeUndefined();
        expect(
          await store.archiveSession({ namespace: "tenant-b", sessionId: ref.sessionId }),
        ).toBeUndefined();
        expect("archivedAt" in (await store.getSession(ref))!).toBe(false);
      });
    });

    describe("listing sessions", () => {
      /** n sessions, each a tick newer than the last, oldest id first. */
      async function sessionIds(n: number, namespace?: string): Promise<string[]> {
        const ids: string[] = [];
        for (let i = 0; i < n; i++) {
          const ref = await newSession(namespace === undefined ? {} : { namespace });
          ids.push(ref.sessionId);
          clock.advance(1_000);
        }
        return ids;
      }

      /** Walk the whole list one small page at a time. */
      async function walk(namespace: string, limit: number): Promise<string[]> {
        const ids: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 20; guard++) {
          const page = await store.listSessions({ namespace, limit, after });
          expect(page.length).toBeLessThanOrEqual(limit);
          if (page.length === 0) return ids;
          ids.push(...page.map((s) => s.sessionId));
          after = page[page.length - 1]?.sessionId;
        }
        throw new Error("walk did not terminate");
      }

      it("lists a namespace's sessions newest first, whole rows", async () => {
        const [oldest, middle, newest] = await sessionIds(3);
        const list = await store.listSessions({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(list.map((s) => s.sessionId)).toEqual([newest, middle, oldest]);
        // The same shape a get returns — one row mapping, not two.
        expect(list[0]).toEqual(
          await store.getSession({ namespace: DEFAULT_NAMESPACE, sessionId: newest! }),
        );
      });

      it("bounds the page at limit and resumes strictly after the cursor", async () => {
        const [oldest, middle, newest] = await sessionIds(3);
        const first = await store.listSessions({ namespace: DEFAULT_NAMESPACE, limit: 2 });
        expect(first.map((s) => s.sessionId)).toEqual([newest, middle]);
        const second = await store.listSessions({
          namespace: DEFAULT_NAMESPACE,
          limit: 2,
          after: middle,
        });
        expect(second.map((s) => s.sessionId)).toEqual([oldest]);
        expect(
          await store.listSessions({ namespace: DEFAULT_NAMESPACE, limit: 2, after: oldest }),
        ).toEqual([]);
      });

      it("pages an unadvanced clock without dropping or duplicating a row", async () => {
        // No clock advance: created_at ties are likely, so this pins the
        // (createdAt, id) key's total order — walking in pages must equal
        // the whole list exactly.
        for (let i = 0; i < 5; i++) {
          await newSession();
        }
        const whole = await store.listSessions({ namespace: DEFAULT_NAMESPACE, limit: 10 });
        expect(whole).toHaveLength(5);
        expect(await walk(DEFAULT_NAMESPACE, 2)).toEqual(whole.map((s) => s.sessionId));
      });

      it("scopes the list to one namespace — a page walk never crosses the boundary", async () => {
        const a = await sessionIds(3, "tenant-a");
        const b = await sessionIds(2, "tenant-b");
        expect(await walk("tenant-a", 2)).toEqual([...a].reverse());
        expect(await walk("tenant-b", 2)).toEqual([...b].reverse());
        expect(await store.listSessions({ namespace: "tenant-c", limit: 10 })).toEqual([]);
      });

      it("rejects a cursor it cannot resolve — a foreign one like a nonexistent one", async () => {
        const [foreign] = await sessionIds(1, "tenant-b");
        await expect(
          store.listSessions({ namespace: "tenant-a", limit: 10, after: "nope" }),
        ).rejects.toThrow("unknown cursor");
        await expect(
          store.listSessions({ namespace: "tenant-a", limit: 10, after: foreign }),
        ).rejects.toThrow("unknown cursor");
      });
    });

    describe("counting active sessions", () => {
      const count = (namespace: string = DEFAULT_NAMESPACE, exclude?: string) =>
        store.countActiveSessions({ namespace, exclude });

      it("counts the sessions with an open item — ready or leased, not idle", async () => {
        expect(await count()).toBe(0);
        await newSession(); // never ran
        const ready = await newSession();
        const leased = await newSession();
        const finished = await newSession();
        await store.intake(ready, user("go"));
        await startAndClaim(leased);
        const { itemRef, token } = await startAndClaim(finished);
        expect(await count()).toBe(3);

        await store.commitStep({
          itemRef,
          token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(await count()).toBe(2);
      });

      it("counts a session once however many items its run has gone through", async () => {
        const ref = await newSession();
        const { itemRef, token } = await startAndClaim(ref);
        await store.intake(ref, user("queued behind the run"));
        await store.commitStep({
          itemRef,
          token,
          append: [assistant("calling a tool")],
          next: { kind: "execute_tools" },
        });
        // One done item, one open one, and a parked input: still one run.
        expect(await store.listItems(ref)).toHaveLength(2);
        expect(await count()).toBe(1);
      });

      it("still counts a session whose lease ran out — the item is open until committed", async () => {
        await startAndClaim(await newSession());
        clock.advance(60_001);
        expect(await count()).toBe(1);
      });

      it("leaves the excluded session out, and nothing else", async () => {
        const active = await newSession();
        const other = await newSession();
        const idle = await newSession();
        const foreign = await newSession({ namespace: "tenant-b" });
        for (const ref of [active, other, foreign]) await store.intake(ref, user("go"));

        expect(await count(DEFAULT_NAMESPACE, active.sessionId)).toBe(1);
        // Excluding a session that isn't in the count changes nothing:
        // an idle one, another namespace's, one that doesn't exist.
        expect(await count(DEFAULT_NAMESPACE, idle.sessionId)).toBe(2);
        expect(await count(DEFAULT_NAMESPACE, foreign.sessionId)).toBe(2);
        expect(await count(DEFAULT_NAMESPACE, "nope")).toBe(2);
      });

      it("scopes the count to one namespace", async () => {
        const a = await newSession({ namespace: "tenant-a" });
        const b1 = await newSession({ namespace: "tenant-b" });
        const b2 = await newSession({ namespace: "tenant-b" });
        for (const ref of [a, b1, b2]) await store.intake(ref, user("go"));

        expect(await count("tenant-a")).toBe(1);
        expect(await count("tenant-b")).toBe(2);
        expect(await count("tenant-c")).toBe(0);
      });

      it("rejects an invalid request at the boundary", async () => {
        await expect(store.countActiveSessions({ namespace: "" })).rejects.toThrow();
        await expect(
          store.countActiveSessions({ namespace: DEFAULT_NAMESPACE, exclude: "" }),
        ).rejects.toThrow();
      });
    });

    describe("namespace", () => {
      it("stamps every row with the namespace it was created under", async () => {
        const agentConfigRef = await newAgent();
        const sessionRef = await store.createSession({
          namespace: DEFAULT_NAMESPACE,
          agentConfigId: agentConfigRef.agentConfigId,
        });
        expect((await store.getAgentConfig(agentConfigRef))?.namespace).toBe(DEFAULT_NAMESPACE);
        expect((await store.getSession(sessionRef))?.namespace).toBe(DEFAULT_NAMESPACE);
      });

      it("stores an explicit namespace verbatim", async () => {
        const agentConfigRef = await newAgent({ namespace: "tenant-a" });
        const sessionRef = await store.createSession({
          namespace: "tenant-a",
          agentConfigId: agentConfigRef.agentConfigId,
        });
        expect(sessionRef.namespace).toBe("tenant-a");
        expect((await store.getAgentConfig(agentConfigRef))?.namespace).toBe("tenant-a");
        expect((await store.getSession(sessionRef))?.namespace).toBe("tenant-a");
      });

      it("rejects a session create without a namespace at the boundary", async () => {
        const agentConfigRef = await newAgent();
        await expect(
          store.createSession({
            agentConfigId: agentConfigRef.agentConfigId,
            // biome-ignore lint/suspicious/noExplicitAny: deliberately incomplete
          } as any),
        ).rejects.toThrow();
      });

      it("a foreign-namespace config is unknown — a session and its config share one namespace", async () => {
        const agentA = await newAgent({ namespace: "tenant-a" });

        // A cross-namespace ref rejects exactly like a dangling one — the
        // error is the same "unknown", so existence never leaks.
        await expect(
          store.createSession({
            namespace: "tenant-b",
            agentConfigId: agentA.agentConfigId,
          }),
        ).rejects.toThrow("unknown agent config");
        // The matched pair is accepted.
        await expect(
          store.createSession({
            namespace: "tenant-a",
            agentConfigId: agentA.agentConfigId,
          }),
        ).resolves.toBeDefined();
      });
    });

    describe("session scoping", () => {
      it("a foreign session ref is unknown — gets, reads, and writes all agree", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go")); // seed an entry and an item
        await store.intake(sessionRef, user("queued")); // seed a pending input
        const foreign: SessionRef = { namespace: "tenant-b", sessionId: sessionRef.sessionId };

        expect(await store.getSession(foreign)).toBeUndefined();
        expect(await store.readEntries(foreign)).toEqual([]);
        expect(await store.readUsage(foreign)).toEqual([]);
        expect(await store.readUsageSummary(foreign)).toEqual({
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          runtimeSeconds: 0,
        });
        expect(await store.listItems(foreign)).toEqual([]);
        expect(await store.pendingInputs(foreign)).toEqual([]);
        await expect(store.intake(foreign, user("hi"))).rejects.toThrow("unknown session");
        await expect(store.requestCancel(foreign)).rejects.toThrow("unknown session");

        // The rightful owner still sees everything.
        expect(await store.readEntries(sessionRef)).toHaveLength(1);
        expect(await store.listItems(sessionRef)).toHaveLength(1);
        expect(await store.pendingInputs(sessionRef)).toHaveLength(1);
      });

      it("a foreign claim filter finds nothing", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go"));
        expect(
          await store.claimItem({
            leaseMs: 60_000,
            session: { ...sessionRef, namespace: "tenant-b" },
          }),
        ).toBeUndefined();
        expect(await store.claimItem({ leaseMs: 60_000, session: sessionRef })).toBeDefined();
      });

      it("hands the driver its scope on the claimed row", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go"));
        // No filter — the claim starts from nothing; the row must carry
        // the namespace and parent every later ref needs.
        const claim = await store.claimItem({ leaseMs: 60_000 });
        expect(claim?.item).toMatchObject({
          namespace: sessionRef.namespace,
          sessionId: sessionRef.sessionId,
        });
      });
    });

    describe("intake", () => {
      it("starts a run on an idle session — one entry, one ready inference item", async () => {
        const sessionRef = await newSession();
        const result = await store.intake(sessionRef, user("hi"));
        expect(result.kind).toBe("started");
        const entries = await store.readEntries(sessionRef);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({ type: "message", seq: 0, message: user("hi") });
        const items = await store.listItems(sessionRef);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ type: "inference", status: "ready" });
      });

      it("queues on a busy session — a pending input, never a second item", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("first"));
        const result = await store.intake(sessionRef, user("second"));
        expect(result.kind).toBe("queued");
        expect(await store.listItems(sessionRef)).toHaveLength(1);
        const pending = await store.pendingInputs(sessionRef);
        expect(pending).toHaveLength(1);
        expect(pending[0]?.message).toEqual(user("second"));
        // The queued message is parked, not logged.
        expect(await store.readEntries(sessionRef)).toHaveLength(1);
      });

      it("rejects intake for an unknown session", async () => {
        await expect(
          store.intake({ namespace: DEFAULT_NAMESPACE, sessionId: "nope" }, user("hi")),
        ).rejects.toThrow();
      });

      it("admits exactly one starter under concurrent intake", async () => {
        const sessionRef = await newSession();
        const results = await Promise.all(
          Array.from({ length: 5 }, (_, i) => store.intake(sessionRef, user(`m${i}`))),
        );
        expect(results.filter((r) => r.kind === "started")).toHaveLength(1);
        expect(results.filter((r) => r.kind === "queued")).toHaveLength(4);
        expect(await store.listItems(sessionRef)).toHaveLength(1);
      });
    });

    describe("claiming", () => {
      it("leases the ready item to exactly one claimer", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go"));
        const claim = await store.claimItem({ leaseMs: 60_000 });
        expect(claim?.item).toMatchObject({
          sessionId: sessionRef.sessionId,
          type: "inference",
          status: "leased",
        });
        expect(claim?.token).toBeTruthy();
        expect(await store.claimItem({ leaseMs: 60_000 })).toBeUndefined();
      });

      it("counts attempts: 0 until claimed, incremented by every claim", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go"));
        expect((await store.listItems(sessionRef))[0]?.attempt).toBe(0);

        const first = await store.claimItem({ leaseMs: 1_000 });
        expect(first?.item.attempt).toBe(1);

        // Expiry and re-claim — the signal the driver's at-most-once
        // tool guard keys on.
        clock.advance(5_000);
        const second = await store.claimItem({ leaseMs: 1_000 });
        expect(second?.item.attempt).toBe(2);
        expect((await store.listItems(sessionRef))[0]?.attempt).toBe(2);
      });

      it("admits exactly one winner under contended claims", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go"));
        const claims = await Promise.all(
          Array.from({ length: 8 }, () => store.claimItem({ leaseMs: 60_000 })),
        );
        expect(claims.filter((c) => c !== undefined)).toHaveLength(1);
      });

      it("scopes the claim scan when a session is given", async () => {
        const s1 = await newSession();
        const s2 = await newSession();
        await store.intake(s1, user("a"));
        await store.intake(s2, user("b"));
        const claim = await store.claimItem({ leaseMs: 60_000, session: s2 });
        expect(claim?.item.sessionId).toBe(s2.sessionId);
      });

      it("heartbeats only the live lease's token", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        expect(await store.heartbeat(itemRef, token)).toBe(true);
        expect(await store.heartbeat(itemRef, "forged-token")).toBe(false);
      });

      it("misses a heartbeat addressed through the wrong session or namespace", async () => {
        const s1 = await newSession();
        const s2 = await newSession();
        const { itemRef, token } = await startAndClaim(s1);
        // The full path is the address: a mismatched parent or a foreign
        // namespace is unknown, exactly like a missing item.
        expect(await store.heartbeat({ ...itemRef, sessionId: s2.sessionId }, token)).toBe(false);
        expect(await store.heartbeat({ ...itemRef, namespace: "tenant-b" }, token)).toBe(false);
        expect(await store.heartbeat(itemRef, token)).toBe(true);
      });

      it("reclaims an expired lease with a fresh token, fencing the old one", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        clock.advance(120_000);
        expect(await store.heartbeat(itemRef, token)).toBe(false); // lease lost
        const reclaimed = await store.claimItem({ leaseMs: 60_000 });
        expect(reclaimed?.item.itemId).toBe(itemRef.itemId);
        // A re-claim never re-issues the credential — the zombie stays fenced.
        expect(reclaimed?.token).not.toBe(token);
        await expect(
          store.commitStep({
            itemRef,
            token,
            append: [assistant("stale work")],
            next: { kind: "end_run", status: "completed" },
          }),
        ).rejects.toThrow(FencedError);
        await store.commitStep({
          itemRef,
          token: reclaimed!.token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
      });

      it("transfers authority at the exact expiry instant — expired has one spelling", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef); // leaseMs 60_000
        clock.advance(60_000); // now == leaseExpiresAt, exactly
        expect(await store.heartbeat(itemRef, token)).toBe(false); // holder is out…
        await expect(
          store.commitStep({
            itemRef,
            token,
            append: [assistant("at the wire")],
            next: { kind: "end_run", status: "completed" },
          }),
        ).rejects.toThrow(FencedError);
        const reclaimed = await store.claimItem({ leaseMs: 60_000 }); // …and a claimer is in
        expect(reclaimed?.item.itemId).toBe(itemRef.itemId);
      });

      it("rejects a commit on an expired lease even before any reclaim", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        clock.advance(120_000);
        await expect(
          store.commitStep({
            itemRef,
            token,
            append: [assistant("late")],
            next: { kind: "end_run", status: "completed" },
          }),
        ).rejects.toThrow(FencedError);
        // The rejected commit rolled back whole — nothing landed.
        expect(await store.readEntries(sessionRef)).toHaveLength(1);
        // After expiry the item's fate belongs to its next claimer.
        const reclaimed = await store.claimItem({ leaseMs: 60_000 });
        expect(reclaimed?.item.itemId).toBe(itemRef.itemId);
      });

      it("releases a lease: claimable at once, and a further attempt to the re-claim", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef); // leaseMs 60_000
        expect(await store.releaseItem(itemRef, token)).toBe(true);
        // No clock advance: the release IS the expiry, and expired has
        // one spelling — the holder is out on every path at once…
        expect(await store.heartbeat(itemRef, token)).toBe(false);
        await expect(
          store.commitStep({
            itemRef,
            token,
            append: [assistant("late")],
            next: { kind: "end_run", status: "completed" },
          }),
        ).rejects.toThrow(FencedError);
        // …and a claimer is in, seeing the released holder as a dead one.
        const reclaimed = await store.claimItem({ leaseMs: 60_000 });
        expect(reclaimed?.item.itemId).toBe(itemRef.itemId);
        expect(reclaimed?.item.attempt).toBe(2);
        expect(reclaimed?.token).not.toBe(token);
        expect(await store.readEntries(sessionRef)).toHaveLength(1); // nothing landed
      });

      it("survives a heartbeat already in flight: the release revokes the token", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        // A heartbeat takes its timestamp before its write reaches the
        // store, so one racing the release carries a time EARLIER than
        // the expiry the release writes — and "not yet expired" would
        // still hold for it. Modelled with the clock: release at T+1s,
        // then a heartbeat stamped T.
        clock.advance(1_000);
        expect(await store.releaseItem(itemRef, token)).toBe(true);
        clock.advance(-1_000);
        expect(await store.heartbeat(itemRef, token)).toBe(false);
        clock.advance(1_000);
        const reclaimed = await store.claimItem({ leaseMs: 60_000 });
        expect(reclaimed?.item.itemId).toBe(itemRef.itemId);
      });

      it("releases only the live lease's token, addressed by the full path", async () => {
        const s1 = await newSession();
        const s2 = await newSession();
        const { itemRef, token } = await startAndClaim(s1);
        expect(await store.releaseItem(itemRef, "forged-token")).toBe(false);
        expect(await store.releaseItem({ ...itemRef, sessionId: s2.sessionId }, token)).toBe(false);
        expect(await store.releaseItem({ ...itemRef, namespace: "tenant-b" }, token)).toBe(false);
        // None of those touched the lease: the holder is still in, alone.
        expect(await store.heartbeat(itemRef, token)).toBe(true);
        expect(await store.claimItem({ leaseMs: 60_000 })).toBeUndefined();
      });

      it("releases nothing once the lease is gone — a done item, or another claimer's", async () => {
        const done = await newSession();
        const held = await startAndClaim(done);
        await store.commitStep({
          itemRef: held.itemRef,
          token: held.token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        // A release after the commit is a no-op, never a reopening.
        expect(await store.releaseItem(held.itemRef, held.token)).toBe(false);
        expect((await store.listItems(done))[0]?.status).toBe("done");

        const expired = await newSession();
        const zombie = await startAndClaim(expired);
        clock.advance(120_000);
        const reclaimed = await store.claimItem({ leaseMs: 60_000 });
        expect(reclaimed?.item.itemId).toBe(zombie.itemRef.itemId);
        // The old holder's late release must not touch the new claim.
        expect(await store.releaseItem(zombie.itemRef, zombie.token)).toBe(false);
        expect(await store.heartbeat(zombie.itemRef, reclaimed!.token)).toBe(true);
      });
    });

    describe("cancel", () => {
      it("appends a control entry in log order", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go"));
        await store.requestCancel(sessionRef);
        const entries = await store.readEntries(sessionRef);
        expect(entries).toHaveLength(2);
        expect(entries[1]).toMatchObject({ type: "control", control: "cancel", seq: 1 });
      });
    });

    describe("commitStep", () => {
      it("appends output and chains the next item atomically", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        const committed = await store.commitStep({
          itemRef,
          token,
          append: [assistant("thinking…")],
          next: { kind: "execute_tools" },
        });
        expect(committed.idle).toBe(false);
        const entries = await store.readEntries(sessionRef);
        expect(entries.map((e) => e.seq)).toEqual([0, 1]);
        const items = await store.listItems(sessionRef);
        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ itemId: itemRef.itemId, status: "done" });
        expect(items[1]).toMatchObject({ type: "execute_tools", status: "ready" });
      });

      it("end_run with no pending inputs leaves the session idle", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        const committed = await store.commitStep({
          itemRef,
          token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(committed.idle).toBe(true);
        const items = await store.listItems(sessionRef);
        expect(items).toHaveLength(1); // the run's end is the NON-creation of a next item
        expect(items[0]?.status).toBe("done");
        // Idle again: the next intake starts a run.
        expect((await store.intake(sessionRef, user("next"))).kind).toBe("started");
      });

      it("end_run auto-chains parked inputs into a new run, in arrival order", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        await store.intake(sessionRef, user("follow-up 1"));
        await store.intake(sessionRef, user("follow-up 2"));
        const committed = await store.commitStep({
          itemRef,
          token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(committed.idle).toBe(false); // the chained run is open
        const entries = await store.readEntries(sessionRef);
        expect(entries.map((e) => (e.type === "message" ? e.message : e.type))).toEqual([
          user("go"),
          assistant("done"),
          user("follow-up 1"),
          user("follow-up 2"),
        ]);
        expect(await store.pendingInputs(sessionRef)).toHaveLength(0);
        const items = await store.listItems(sessionRef);
        expect(items).toHaveLength(2);
        expect(items[1]).toMatchObject({ type: "inference", status: "ready" });
      });

      it("end_run cancelled parks pending inputs instead of chaining", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        await store.intake(sessionRef, user("queued during run"));
        const committed = await store.commitStep({
          itemRef,
          token,
          append: [],
          next: { kind: "end_run", status: "cancelled" },
        });
        expect(committed.idle).toBe(true); // parked inputs open no item
        expect(await store.listItems(sessionRef)).toHaveLength(1); // no chain
        expect(await store.pendingInputs(sessionRef)).toHaveLength(1); // parked
      });

      it("drains consumed inputs atomically with the step", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        const queued = await store.intake(sessionRef, user("steer!"));
        expect(queued.kind).toBe("queued");
        const inputId = queued.kind === "queued" ? queued.inputId : "";
        await store.commitStep({
          itemRef,
          token,
          // Drained steering precedes step output.
          append: [user("steer!"), assistant("adjusted")],
          consumeInputs: [inputId],
          next: { kind: "end_run", status: "completed" },
        });
        expect(await store.pendingInputs(sessionRef)).toHaveLength(0);
        expect((await store.readEntries(sessionRef)).map((e) => e.seq)).toEqual([0, 1, 2]);
      });

      it("rejects consuming an unknown or already-consumed input", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        await expect(
          store.commitStep({
            itemRef,
            token,
            append: [],
            consumeInputs: ["nope"],
            next: { kind: "inference" },
          }),
        ).rejects.toThrow();
      });

      it("resolves an idempotent re-commit of a done item without duplicating", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        const commit: CommitStepRequest = {
          itemRef,
          token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        };
        await store.commitStep(commit);
        // crash-after-commit recovery
        expect(await store.commitStep(commit)).toEqual({ idle: true, usage: [] });
        expect(await store.readEntries(sessionRef)).toHaveLength(2);
        expect(await store.listItems(sessionRef)).toHaveLength(1);
      });

      it("answers a re-commit with the session as it is now", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        const commit: CommitStepRequest = {
          itemRef,
          token,
          append: [assistant("calling")],
          next: { kind: "execute_tools" },
        };
        await store.commitStep(commit);
        // The item it chained is still open…
        expect(await store.commitStep(commit)).toEqual({ idle: false, usage: [] });
        // …and once that one ends the run, the same re-commit reads idle.
        const next = await store.claimItem({ leaseMs: 60_000, session: sessionRef });
        await store.commitStep({
          itemRef: next!.item,
          token: next!.token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(await store.commitStep(commit)).toEqual({ idle: true, usage: [] });
      });

      it("rejects a commit for an unknown item", async () => {
        await expect(
          store.commitStep({
            itemRef: { namespace: DEFAULT_NAMESPACE, sessionId: "nope", itemId: "nope" },
            token: "any",
            append: [],
            next: { kind: "inference" },
          }),
        ).rejects.toThrow();
      });

      it("treats a commit addressed through the wrong session or namespace as unknown", async () => {
        const s1 = await newSession();
        const s2 = await newSession();
        const { itemRef, token } = await startAndClaim(s1);
        await expect(
          store.commitStep({
            itemRef: { ...itemRef, sessionId: s2.sessionId },
            token,
            append: [],
            next: { kind: "end_run", status: "completed" },
          }),
        ).rejects.toThrow("unknown item");
        await expect(
          store.commitStep({
            itemRef: { ...itemRef, namespace: "tenant-b" },
            token,
            append: [],
            next: { kind: "end_run", status: "completed" },
          }),
        ).rejects.toThrow("unknown item");
        // The rightful address still commits.
        await store.commitStep({
          itemRef,
          token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
      });
    });

    describe("usage events", () => {
      const usage = { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 5 };
      const later = { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 };

      /** One run on a fresh session whose single commit carries `usage`:
       *  its tokens event, then the closed item's runtime event. */
      async function commitWithUsage(namespace = DEFAULT_NAMESPACE) {
        const sessionRef = await newSession({ namespace });
        const claim = await startAndClaim(sessionRef);
        const committed = await store.commitStep({
          ...claim,
          append: [{ ...assistant("done"), usage }],
          next: { kind: "end_run", status: "completed" },
        });
        expect(committed.usage.map((e) => e.kind)).toEqual(["tokens", "runtime"]);
        return { sessionRef, claim, event: committed.usage[0]!, events: committed.usage };
      }

      /** What claimUsage leases, in a fixed order: one commit's events
       *  fall due at the same instant, so the store may hand them out in
       *  either order. */
      async function claimSorted(req = { limit: 10, leaseMs: 60_000 }) {
        const claimed = await store.claimUsage(req);
        return claimed.sort((a, b) =>
          `${a.event.kind}${a.event.eventId}`.localeCompare(`${b.event.kind}${b.event.eventId}`),
        );
      }
      const claimsOf = (events: UsageEvent[], attempts = 0) =>
        [...events]
          .sort((a, b) => `${a.kind}${a.eventId}`.localeCompare(`${b.kind}${b.eventId}`))
          .map((event) => ({ event, attempts }));

      it("records one per committed assistant message that carries usage, and returns them", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef); // seq 0: user message
        const committed = await store.commitStep({
          itemRef,
          token,
          append: [
            { ...assistant("calling"), stopReason: "tool_use", usage }, // seq 1
            {
              role: "toolResult",
              toolCallId: "call_1",
              toolName: "bash",
              content: [{ type: "text", text: "output" }],
              isError: false,
            }, // seq 2
            { ...assistant("failed"), stopReason: "error", errorMessage: "boom" }, // seq 3
            { ...assistant("done"), model: "other-model", usage: later }, // seq 4
          ],
          next: { kind: "end_run", status: "completed" },
        });

        const entries = await store.readEntries(sessionRef);
        // The provider is the session's pinned one (newSession's "fake");
        // the model is the message's own. The closed item's runtime event
        // comes last.
        expect(committed.usage).toEqual([
          {
            ...sessionRef,
            eventId: expect.any(String),
            kind: "tokens",
            entryId: entries[1]!.id,
            provider: "fake",
            model: "test-model",
            usage,
            createdAt: entries[1]!.timestamp,
          },
          {
            ...sessionRef,
            eventId: expect.any(String),
            kind: "tokens",
            entryId: entries[4]!.id,
            provider: "fake",
            model: "other-model",
            usage: later,
            createdAt: entries[4]!.timestamp,
          },
          expect.objectContaining({ kind: "runtime", itemId: itemRef.itemId }),
        ]);
        expect(new Set(committed.usage.map((e) => e.eventId)).size).toBe(3);
      });

      it("names the key a tokens event's call was made with, when the pinned config names its own", async () => {
        const agentConfigRef = await newAgent({
          inference: { provider: "fake", model: "scripted", apiKeySecret: "MY_KEY" },
        });
        const sessionRef = await newSessionOn(agentConfigRef);
        const claim = await startAndClaim(sessionRef);
        const committed = await store.commitStep({
          ...claim,
          append: [{ ...assistant("done"), usage }],
          next: { kind: "end_run", status: "completed" },
        });
        expect(committed.usage[0]).toMatchObject({ kind: "tokens", apiKeySecret: "MY_KEY" });
        // The outbox hands on the same event; a runtime event names no key.
        clock.advance(USAGE_HANDOFF_MS);
        const claimed = (await store.claimUsage({ limit: 10, leaseMs: 60_000 })).map(
          (claim) => claim.event,
        );
        expect(claimed.find((e) => e.kind === "tokens")).toMatchObject({ apiKeySecret: "MY_KEY" });
        expect(claimed.find((e) => e.kind === "runtime")).not.toHaveProperty("apiKeySecret");
        // The worker's key: no name on the event at all.
        const { event } = await commitWithUsage();
        expect(event).not.toHaveProperty("apiKeySecret");
      });

      it("records a runtime event for every item a commit closes, its span end to end with the next", async () => {
        const sessionRef = await newSession();
        await store.intake(sessionRef, user("go"));
        const first = await store.claimItem({ leaseMs: 60_000, session: sessionRef });
        clock.advance(1_500);
        const tools = await store.commitStep({
          itemRef: first!.item,
          token: first!.token,
          append: [assistant("calling")], // no usage: the runtime event alone
          next: { kind: "execute_tools" },
        });
        const second = await store.claimItem({ leaseMs: 60_000, session: sessionRef });
        clock.advance(2_500);
        // A cancelled run's last commit closes its item like any other.
        const ended = await store.commitStep({
          itemRef: second!.item,
          token: second!.token,
          append: [],
          next: { kind: "end_run", status: "cancelled" },
        });

        // A config that leaves resources out reports the defaults.
        const resources = { cpuCount: 2, memoryMB: 1024 };
        expect(tools.usage).toEqual([
          {
            ...sessionRef,
            eventId: expect.any(String),
            kind: "runtime",
            itemId: first!.item.itemId,
            createdAt: expect.any(String),
            finishedAt: expect.any(String),
            durationMs: expect.any(Number),
            resources,
          },
        ]);
        const opened = tools.usage[0] as RuntimeUsageEvent;
        // The next item opens at the instant this one closed.
        expect(ended.usage).toEqual([
          {
            ...sessionRef,
            eventId: expect.any(String),
            kind: "runtime",
            itemId: second!.item.itemId,
            createdAt: opened.finishedAt,
            finishedAt: expect.any(String),
            durationMs: expect.any(Number),
            resources,
          },
        ]);
        // The harness clock runs on from the wall clock, so a span is at
        // least what the test advanced it by.
        const closed = ended.usage[0] as RuntimeUsageEvent;
        for (const [span, advanced] of [
          [opened, 1_500],
          [closed, 2_500],
        ] as const) {
          expect(span.durationMs).toBe(Date.parse(span.finishedAt) - Date.parse(span.createdAt));
          expect(span.durationMs).toBeGreaterThanOrEqual(advanced);
        }
      });

      it("reports the pinned config's resources, the defaults filling in a field it leaves out", async () => {
        const agentRef = await newAgent({ resources: { memoryMB: 4096 } });
        const sessionRef = await newSessionOn(agentRef);
        // A later version moves the size; the session keeps the one it pinned.
        await store.updateAgentConfig(agentRef, {
          resources: { cpuCount: 8, memoryMB: 8192 },
          version: 1,
        });
        const claim = await startAndClaim(sessionRef);
        const committed = await store.commitStep({
          ...claim,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(committed.usage).toEqual([
          expect.objectContaining({
            kind: "runtime",
            resources: { cpuCount: 2, memoryMB: 4096 },
          }),
        ]);
      });

      it("never reports a negative duration when the item's ends come from skewed clocks", async () => {
        const sessionRef = await newSession();
        const claim = await startAndClaim(sessionRef);
        // The committer's clock runs behind the one that queued the item.
        clock.advance(-5_000);
        const committed = await store.commitStep({
          ...claim,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(committed.usage).toEqual([expect.objectContaining({ durationMs: 0 })]);
      });

      it("records only the runtime event for a commit without token usage, and nothing on a re-commit", async () => {
        const quiet = await newSession();
        const claim = await startAndClaim(quiet);
        const committed = await store.commitStep({
          ...claim,
          append: [assistant("no usage reported")],
          next: { kind: "end_run", status: "completed" },
        });
        expect(committed.usage.map((e) => e.kind)).toEqual(["runtime"]);

        const { claim: metered } = await commitWithUsage();
        const again = await store.commitStep({
          ...metered,
          append: [{ ...assistant("done"), usage }],
          next: { kind: "end_run", status: "completed" },
        });
        expect(again.usage).toEqual([]);
        clock.advance(USAGE_HANDOFF_MS);
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toHaveLength(3);
      });

      it("records nothing when the commit is fenced", async () => {
        const sessionRef = await newSession();
        const { itemRef } = await startAndClaim(sessionRef);
        await expect(
          store.commitStep({
            itemRef,
            token: "not-the-token",
            append: [{ ...assistant("late"), usage }],
            next: { kind: "end_run", status: "completed" },
          }),
        ).rejects.toThrow(FencedError);
        clock.advance(USAGE_HANDOFF_MS);
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toEqual([]);
      });

      it("offers an event to claimUsage only once the committer's handoff has passed", async () => {
        const { events } = await commitWithUsage();
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toEqual([]);
        clock.advance(USAGE_HANDOFF_MS);
        expect(await claimSorted()).toEqual(claimsOf(events));
      });

      it("leases a claimed event: nobody else gets it until the lease runs out", async () => {
        const { events } = await commitWithUsage();
        clock.advance(USAGE_HANDOFF_MS);
        expect(await store.claimUsage({ limit: 10, leaseMs: 30_000 })).toHaveLength(2);
        expect(await store.claimUsage({ limit: 10, leaseMs: 30_000 })).toEqual([]);
        clock.advance(30_000);
        expect(await claimSorted({ limit: 10, leaseMs: 30_000 })).toEqual(claimsOf(events));
      });

      it("claims across namespaces, oldest due first, up to the limit", async () => {
        const first = await commitWithUsage("tenant-a");
        clock.advance(1_000);
        const second = await commitWithUsage("tenant-b");
        clock.advance(1_000);
        await commitWithUsage("tenant-a");
        clock.advance(USAGE_HANDOFF_MS);
        expect(await claimSorted({ limit: 4, leaseMs: 60_000 })).toEqual(
          claimsOf([...first.events, ...second.events]),
        );
        expect(await store.claimUsage({ limit: 4, leaseMs: 60_000 })).toHaveLength(2);
      });

      it("never offers a delivered event again", async () => {
        const { events } = await commitWithUsage();
        for (const event of events) {
          await store.markUsageDelivered(event);
          await store.markUsageDelivered(event); // a repeat is a no-op
        }
        clock.advance(USAGE_HANDOFF_MS);
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toEqual([]);
      });

      it("defers a failed event to its retry time, counting the attempt", async () => {
        const { event } = await commitWithUsage();
        // Due again at once: the retry time is the caller's to choose.
        // The commit's other event is still in its handoff.
        await store.deferUsage(event, new Date(0));
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toEqual([
          { event, attempts: 1 },
        ]);
        await store.deferUsage(event, new Date(0));
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toEqual([
          { event, attempts: 2 },
        ]);
        // Far off: not due after the handoff, nor after the lease.
        await store.deferUsage(event, new Date(Date.now() + 365 * 86_400_000));
        clock.advance(USAGE_HANDOFF_MS + 60_000);
        const claimed = await store.claimUsage({ limit: 10, leaseMs: 60_000 });
        expect(claimed.map((c) => c.event.kind)).toEqual(["runtime"]);
      });

      it("keeps a delivered event delivered when a late failure defers it", async () => {
        const { event } = await commitWithUsage();
        await store.markUsageDelivered(event);
        await store.deferUsage(event, new Date(0));
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toEqual([]);
      });

      it("ignores a foreign ref when marking or deferring", async () => {
        const { events } = await commitWithUsage();
        for (const event of events) {
          await store.markUsageDelivered({ ...event, namespace: "elsewhere" });
          await store.deferUsage({ ...event, namespace: "elsewhere" }, new Date(0));
        }
        expect(await store.claimUsage({ limit: 10, leaseMs: 60_000 })).toEqual([]);
        clock.advance(USAGE_HANDOFF_MS);
        expect(await claimSorted()).toEqual(claimsOf(events));
      });
    });

    describe("the log", () => {
      it("serves the seq cursor — only entries after the given seq", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef);
        await store.commitStep({
          itemRef,
          token,
          append: [assistant("done")],
          next: { kind: "end_run", status: "completed" },
        });
        const tail = await store.readEntries(sessionRef, 0);
        expect(tail).toHaveLength(1);
        expect(tail[0]?.seq).toBe(1);
        expect(await store.readEntries(sessionRef, 1)).toHaveLength(0);
      });

      it("keeps seq gapless and monotonic across every write path", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef); // seq 0: user message
        await store.requestCancel(sessionRef); // seq 1: control
        await store.commitStep({
          itemRef,
          token,
          append: [assistant("stopped")], // seq 2
          next: { kind: "end_run", status: "cancelled" },
        });
        await store.intake(sessionRef, user("again")); // seq 3
        const entries = await store.readEntries(sessionRef);
        expect(entries.map((e) => e.seq)).toEqual([0, 1, 2, 3]);
      });

      it("reads usage off the assistant messages that carry it, in seq order", async () => {
        const sessionRef = await newSession();
        const { itemRef, token } = await startAndClaim(sessionRef); // seq 0: user message
        const usage = { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 5 };
        const later = { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 };
        await store.commitStep({
          itemRef,
          token,
          append: [
            { ...assistant("calling"), stopReason: "tool_use", usage }, // seq 1
            {
              role: "toolResult",
              toolCallId: "call_1",
              toolName: "bash",
              content: [{ type: "text", text: "output" }],
              isError: false,
            }, // seq 2
            { ...assistant("failed"), stopReason: "error", errorMessage: "boom" }, // seq 3
            { ...assistant("done"), usage: later }, // seq 4
          ],
          next: { kind: "end_run", status: "completed" },
        });

        const entries = await store.readEntries(sessionRef);
        expect(await store.readUsage(sessionRef)).toEqual([
          { entryId: entries[1]!.id, usage },
          { entryId: entries[4]!.id, usage: later },
        ]);
      });

      it("sums a session's tokens, and its runs' seconds without the idle gaps between them", async () => {
        const sessionRef = await newSession();
        expect(await store.readUsageSummary(sessionRef)).toEqual({
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          runtimeSeconds: 0,
        });

        // Run 1: two steps, 5s then 3s.
        const first = await startAndClaim(sessionRef);
        clock.advance(5_000);
        await store.commitStep({
          ...first,
          append: [
            {
              ...assistant("calling"),
              stopReason: "tool_use",
              usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: 5 },
            },
          ],
          next: { kind: "execute_tools" },
        });
        const second = await store.claimItem({ leaseMs: 60_000, session: sessionRef });
        clock.advance(3_000);
        await store.commitStep({
          itemRef: second!.item,
          token: second!.token,
          append: [
            { ...assistant("failed"), stopReason: "error", errorMessage: "boom" },
            { ...assistant("done"), usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 } },
          ],
          next: { kind: "end_run", status: "completed" },
        });

        // An hour idle, then run 2, still going 2s in.
        clock.advance(3_600_000);
        await store.intake(sessionRef, user("again"));
        clock.advance(2_000);

        expect(await store.readUsageSummary(sessionRef)).toEqual({
          tokens: { input: 107, output: 23, cacheRead: 30, cacheWrite: 10 },
          // The harness clock is real time plus the advances: the steps'
          // own milliseconds ride along.
          runtimeSeconds: expect.closeTo(10, 0),
        });
      });
    });
  });
}
