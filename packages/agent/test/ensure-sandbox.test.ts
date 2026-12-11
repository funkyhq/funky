// ensure-on-claim over fakes: connect when the Store already registered
// the session's sandbox, create-and-register when none exists, kill the
// duplicate and join the winner when the registration CAS is lost (and
// kill what it created when the registration throws), and
// replace a binding only when the provider says it is definitively gone.
// The create options are read only for a create, and a failed read
// leaves nothing created or bound. A created sandbox is prepared before
// it is registered, and one whose preparation fails is killed unbound.

import { describe, expect, test } from "vitest";
import type { Session, SessionRef } from "@funky/core";
import { ensureSandbox } from "../src/driver/ensure-sandbox";
import {
  type CreateSandboxOptions,
  type Sandbox,
  SandboxNotFoundError,
  type SandboxProvider,
  SandboxProvisionError,
} from "../src/ports/sandbox-provider";

function fakeProvider(opts?: { deadIds?: string[]; connectError?: Error }) {
  const calls = { connect: [] as string[], create: [] as (CreateSandboxOptions | undefined)[] };
  let killed = 0;
  const provider: SandboxProvider = {
    create: async (createOpts) => {
      calls.create.push(createOpts);
      return {
        sandboxId: "sbx_created",
        kill: async () => {
          killed++;
        },
      } as Sandbox;
    },
    connect: async (sandboxId) => {
      calls.connect.push(sandboxId);
      if (opts?.connectError) throw opts.connectError;
      if (opts?.deadIds?.includes(sandboxId)) {
        throw new SandboxNotFoundError(`sandbox ${sandboxId} not found`);
      }
      return { sandboxId } as Sandbox;
    },
    pause: async () => {},
    list: async () => [],
  };
  return { provider, calls, killed: () => killed };
}

const s1: SessionRef = { namespace: "default", sessionId: "s1" };

function fakeStore(opts?: { sandboxId?: string; winner?: string; bindError?: Error }) {
  const binds: { candidate: string; previous?: string }[] = [];
  const session: Session = {
    sessionId: "s1",
    agentConfigId: "a1",
    agentConfigVersion: 1,
    skills: [],
    namespace: "default",
    createdAt: "2026-08-18T00:00:00.000Z",
    ...(opts?.sandboxId ? { sandboxId: opts.sandboxId } : {}),
  };
  return {
    binds,
    getSession: async (ref: SessionRef) =>
      ref.namespace === "default" && ref.sessionId === "s1" ? session : undefined,
    bindSandbox: async (_ref: SessionRef, candidate: string, previous?: string) => {
      binds.push({ candidate, previous });
      if (opts?.bindError) throw opts.bindError;
      return opts?.winner ?? candidate;
    },
  };
}

describe("ensureSandbox", () => {
  test("connects to the registered sandbox without creating or binding", async () => {
    const store = fakeStore({ sandboxId: "sbx_bound" });
    const { provider, calls } = fakeProvider();

    const sandbox = await ensureSandbox(store, provider, s1);
    expect(sandbox.sandboxId).toBe("sbx_bound");
    expect(calls.connect).toEqual(["sbx_bound"]);
    expect(calls.create).toEqual([]);
    expect(store.binds).toEqual([]);
  });

  test("throws on an unknown session", async () => {
    const { provider } = fakeProvider();
    await expect(
      ensureSandbox(fakeStore(), provider, { namespace: "default", sessionId: "nope" }),
    ).rejects.toThrow("unknown session");
  });

  test("creates, stamps the session into metadata, and registers", async () => {
    const store = fakeStore();
    const { provider, calls, killed } = fakeProvider();

    const sandbox = await ensureSandbox(store, provider, s1, async () => ({
      timeoutMs: 60_000,
      network: { type: "none" },
      metadata: { tier: "test" },
    }));
    expect(sandbox.sandboxId).toBe("sbx_created");
    expect(calls.create).toEqual([
      {
        timeoutMs: 60_000,
        network: { type: "none" },
        metadata: { tier: "test", sessionId: "s1" },
      },
    ]);
    expect(store.binds).toEqual([{ candidate: "sbx_created", previous: undefined }]);
    expect(calls.connect).toEqual([]);
    expect(killed()).toBe(0);
  });

  test("reads its create options only when it creates", async () => {
    let reads = 0;
    const createOpts = async (): Promise<CreateSandboxOptions> => {
      reads++;
      return { timeoutMs: 60_000 };
    };

    // A live binding is connected to: nothing to create, nothing to read.
    const bound = fakeProvider();
    await ensureSandbox(fakeStore({ sandboxId: "sbx_bound" }), bound.provider, s1, createOpts);
    expect(reads).toBe(0);

    // A dead one is replaced: one create, one read.
    const dead = fakeProvider({ deadIds: ["sbx_dead"] });
    await ensureSandbox(fakeStore({ sandboxId: "sbx_dead" }), dead.provider, s1, createOpts);
    expect(reads).toBe(1);
    expect(dead.calls.create).toEqual([{ timeoutMs: 60_000, metadata: { sessionId: "s1" } }]);
  });

  test("creates and binds nothing when reading its create options fails", async () => {
    const store = fakeStore();
    const { provider, calls } = fakeProvider();
    const missing = new SandboxProvisionError("secret not found: stripe-live");

    await expect(
      ensureSandbox(store, provider, s1, async () => {
        throw missing;
      }),
    ).rejects.toBe(missing);
    expect(calls.create).toEqual([]);
    expect(store.binds).toEqual([]);
  });

  test("kills its duplicate and joins the winner when the CAS is lost", async () => {
    const store = fakeStore({ winner: "sbx_theirs" });
    const { provider, calls, killed } = fakeProvider();

    const sandbox = await ensureSandbox(store, provider, s1);
    expect(sandbox.sandboxId).toBe("sbx_theirs");
    expect(store.binds).toEqual([{ candidate: "sbx_created", previous: undefined }]);
    expect(killed()).toBe(1);
    expect(calls.connect).toEqual(["sbx_theirs"]);
  });

  test("kills what it created when registering it fails", async () => {
    const store = fakeStore({ bindError: new Error("connection reset") });
    const { provider, killed } = fakeProvider();

    await expect(ensureSandbox(store, provider, s1)).rejects.toThrow("connection reset");
    expect(store.binds).toEqual([{ candidate: "sbx_created", previous: undefined }]);
    expect(killed()).toBe(1);
  });

  test("prepares a sandbox it created before registering it, and never one it connected to", async () => {
    const order: string[] = [];
    const prepare = async (created: Sandbox) => {
      order.push(`prepare ${created.sandboxId}`);
    };
    const watched = (store: ReturnType<typeof fakeStore>) => ({
      getSession: store.getSession,
      bindSandbox: async (ref: SessionRef, candidate: string, previous?: string) => {
        order.push(`bind ${candidate}`);
        return store.bindSandbox(ref, candidate, previous);
      },
    });

    // Created: prepared, then registered.
    await ensureSandbox(watched(fakeStore()), fakeProvider().provider, s1, undefined, prepare);
    expect(order).toEqual(["prepare sbx_created", "bind sbx_created"]);

    // Already bound: connected to as it is.
    order.length = 0;
    const bound = fakeStore({ sandboxId: "sbx_bound" });
    await ensureSandbox(watched(bound), fakeProvider().provider, s1, undefined, prepare);
    expect(order).toEqual([]);

    // A dead binding's replacement is prepared like the first.
    order.length = 0;
    const dead = fakeProvider({ deadIds: ["sbx_dead"] });
    const stale = fakeStore({ sandboxId: "sbx_dead" });
    await ensureSandbox(watched(stale), dead.provider, s1, undefined, prepare);
    expect(order).toEqual(["prepare sbx_created", "bind sbx_created"]);
  });

  test("kills what it created, and registers nothing, when preparing it fails", async () => {
    const store = fakeStore();
    const { provider, killed } = fakeProvider();
    const failed = new SandboxProvisionError("skill linear-report could not be unpacked");

    await expect(
      ensureSandbox(store, provider, s1, undefined, async () => {
        throw failed;
      }),
    ).rejects.toBe(failed);
    expect(store.binds).toEqual([]);
    expect(killed()).toBe(1);
  });

  test("reads its create options before it prepares", async () => {
    const order: string[] = [];
    await ensureSandbox(
      fakeStore(),
      fakeProvider().provider,
      s1,
      async () => {
        order.push("options");
        return {};
      },
      async () => {
        order.push("prepare");
      },
    );
    expect(order).toEqual(["options", "prepare"]);
  });

  test("replaces a binding the provider reports definitively gone", async () => {
    const store = fakeStore({ sandboxId: "sbx_dead" });
    const { provider, calls, killed } = fakeProvider({ deadIds: ["sbx_dead"] });

    const sandbox = await ensureSandbox(store, provider, s1);
    expect(sandbox.sandboxId).toBe("sbx_created");
    expect(calls.connect).toEqual(["sbx_dead"]);
    // The CAS names the dead binding it expects to replace.
    expect(store.binds).toEqual([{ candidate: "sbx_created", previous: "sbx_dead" }]);
    expect(killed()).toBe(0);
  });

  test("joins whoever replaced the dead binding first", async () => {
    const store = fakeStore({ sandboxId: "sbx_dead", winner: "sbx_theirs" });
    const { provider, calls, killed } = fakeProvider({ deadIds: ["sbx_dead"] });

    const sandbox = await ensureSandbox(store, provider, s1);
    expect(sandbox.sandboxId).toBe("sbx_theirs");
    expect(store.binds).toEqual([{ candidate: "sbx_created", previous: "sbx_dead" }]);
    expect(killed()).toBe(1);
    expect(calls.connect).toEqual(["sbx_dead", "sbx_theirs"]);
  });

  test("propagates a transient connect failure without touching the binding", async () => {
    const store = fakeStore({ sandboxId: "sbx_bound" });
    const { provider, calls } = fakeProvider({ connectError: new Error("fetch failed") });

    await expect(ensureSandbox(store, provider, s1)).rejects.toThrow("fetch failed");
    expect(calls.create).toEqual([]);
    expect(store.binds).toEqual([]);
  });
});
