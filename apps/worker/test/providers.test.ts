// The vendor table and the registry built from it. No network: an entry
// is checked by what it wires and what it is handed, never by a call.
import { describe, expect, it, vi } from "vitest";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createTogetherAI } from "@ai-sdk/togetherai";
import { createXai } from "@ai-sdk/xai";
import { createAiSdkProvider, createMemorySecretProvider } from "@funky/adapters";
import { InferenceKeyError, type SecretProvider } from "@funky/agent";
import { keyedProviders, VENDORS, wireProviders } from "../src/providers";

vi.mock("@ai-sdk/anthropic", () => ({ createAnthropic: vi.fn(() => () => "anthropic-model") }));
vi.mock("@ai-sdk/google", () => ({
  createGoogleGenerativeAI: vi.fn(() => () => "google-model"),
}));
vi.mock("@ai-sdk/openai", () => ({ createOpenAI: vi.fn(() => () => "openai-model") }));
vi.mock("@ai-sdk/togetherai", () => ({ createTogetherAI: vi.fn(() => () => "together-model") }));
vi.mock("@ai-sdk/xai", () => ({ createXai: vi.fn(() => () => "xai-model") }));
vi.mock("@funky/adapters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@funky/adapters")>();
  return { ...actual, createAiSdkProvider: vi.fn(actual.createAiSdkProvider) };
});

const ALL_KEYS = new Map([
  ["anthropic", "k-anthropic"],
  ["openai", "k-openai"],
  ["google", "k-google"],
  ["togetherai", "k-together"],
  ["xai", "k-xai"],
]);

describe("VENDORS", () => {
  it("names each vendor and env var once", () => {
    const ids = VENDORS.map((vendor) => vendor.id);
    const envKeys = VENDORS.map((vendor) => vendor.envKey);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(envKeys).size).toBe(envKeys.length);
  });
});

describe("prompt caching", () => {
  it("opts every Anthropic call into automatic caching, and sends the other vendors nothing extra", () => {
    const options = new Map(VENDORS.map((vendor) => [vendor.id, vendor.providerOptions]));
    expect(options.get("anthropic")).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
    for (const id of ["openai", "google", "togetherai", "xai"])
      expect(options.get(id)).toBeUndefined();
  });

  it("hands each vendor's options to its adapter", () => {
    vi.mocked(createAiSdkProvider).mockClear();
    wireProviders(ALL_KEYS);
    const handed = vi.mocked(createAiSdkProvider).mock.calls.map(([opts]) => opts.providerOptions);
    expect(handed).toEqual(VENDORS.map((vendor) => vendor.providerOptions));
  });
});

describe("wireProviders", () => {
  it("wires one adapter per key, under the vendor's id", () => {
    const providers = wireProviders(ALL_KEYS);
    expect([...providers.keys()].sort()).toEqual([
      "anthropic",
      "google",
      "openai",
      "togetherai",
      "xai",
    ]);
    for (const provider of providers.values()) expect(typeof provider.stream).toBe("function");
  });

  it("hands each vendor its own key, explicitly", () => {
    wireProviders(ALL_KEYS);
    expect(createAnthropic).toHaveBeenCalledWith({ apiKey: "k-anthropic" });
    expect(createOpenAI).toHaveBeenCalledWith({ apiKey: "k-openai" });
    expect(createGoogleGenerativeAI).toHaveBeenCalledWith({ apiKey: "k-google" });
    expect(createTogetherAI).toHaveBeenCalledWith({ apiKey: "k-together" });
    expect(createXai).toHaveBeenCalledWith({ apiKey: "k-xai" });
  });

  it("wires nothing for a vendor without a key, and nothing for an id off the table", () => {
    expect([...wireProviders(new Map([["openai", "k-openai"]])).keys()]).toEqual(["openai"]);
    expect(wireProviders(new Map([["nope", "k"]])).size).toBe(0);
    expect(wireProviders(new Map()).size).toBe(0);
  });
});

describe("keyedProviders", () => {
  const own = (provider: string, apiKeySecret = "MY_KEY") => ({
    provider,
    model: "any-model",
    apiKeySecret,
  });

  /** A store holding MY_KEY for namespace "a", counting its reads. */
  async function counted(): Promise<{ secrets: SecretProvider; reads: () => number }> {
    const store = createMemorySecretProvider();
    await store.put({ namespace: "a", name: "MY_KEY" }, "k-mine");
    let reads = 0;
    return {
      secrets: {
        ...store,
        resolve: (namespace, names) => {
          reads++;
          return store.resolve(namespace, names);
        },
      },
      reads: () => reads,
    };
  }

  it("binds the vendor's adapter to the namespace's key, with the vendor's options", async () => {
    const { secrets } = await counted();
    vi.mocked(createAnthropic).mockClear();
    vi.mocked(createAiSdkProvider).mockClear();
    const provider = await keyedProviders(secrets)("a", own("anthropic"));
    expect(typeof provider.stream).toBe("function");
    expect(createAnthropic).toHaveBeenCalledWith({ apiKey: "k-mine" });
    expect(vi.mocked(createAiSdkProvider).mock.calls[0]?.[0].providerOptions).toEqual({
      anthropic: { cacheControl: { type: "ephemeral" } },
    });
  });

  it("serves any vendor on the table, whatever keys the worker itself has", async () => {
    const { secrets } = await counted();
    const resolve = keyedProviders(secrets);
    for (const vendor of VENDORS) {
      expect(typeof (await resolve("a", own(vendor.id))).stream).toBe("function");
    }
    expect(createXai).toHaveBeenCalledWith({ apiKey: "k-mine" });
  });

  it("reads the store once per key while the read is fresh, and again once it is stale", async () => {
    const { secrets, reads } = await counted();
    let at = 0;
    const resolve = keyedProviders(secrets, { ttlMs: 60_000, now: () => at });
    const [first, second] = await Promise.all([
      resolve("a", own("anthropic")),
      resolve("a", own("anthropic")),
    ]);
    expect(second).toBe(first);
    at = 59_999;
    expect(await resolve("a", own("anthropic"))).toBe(first);
    expect(reads()).toBe(1);

    // Replaced meanwhile: the new value is used from the next read on.
    await secrets.put({ namespace: "a", name: "MY_KEY" }, "k-rotated");
    at = 60_000;
    vi.mocked(createAnthropic).mockClear();
    expect(await resolve("a", own("anthropic"))).not.toBe(first);
    expect(reads()).toBe(2);
    expect(createAnthropic).toHaveBeenCalledWith({ apiKey: "k-rotated" });
  });

  it("keeps one namespace's key from another's, and one name from another", async () => {
    const { secrets, reads } = await counted();
    await secrets.put({ namespace: "a", name: "OTHER" }, "k-other");
    const resolve = keyedProviders(secrets);
    const mine = await resolve("a", own("anthropic"));
    expect(await resolve("a", own("anthropic", "OTHER"))).not.toBe(mine);
    expect(reads()).toBe(2);
    // The same name in a namespace that stores nothing is not found.
    await expect(resolve("b", own("anthropic"))).rejects.toThrow(InferenceKeyError);
  });

  it("rejects with InferenceKeyError for a name the store has no value for, and asks again next time", async () => {
    const { secrets, reads } = await counted();
    const resolve = keyedProviders(secrets);
    await expect(resolve("a", own("openai", "MISSING"))).rejects.toThrow(
      /secret not found: MISSING/,
    );
    await secrets.put({ namespace: "a", name: "MISSING" }, "k-late");
    expect(typeof (await resolve("a", own("openai", "MISSING"))).stream).toBe("function");
    expect(reads()).toBe(2);
  });

  it("passes on a failure of the store itself, and does not keep it", async () => {
    const { secrets } = await counted();
    let down = true;
    const flaky: SecretProvider = {
      ...secrets,
      resolve: (namespace, names) =>
        down ? Promise.reject(new Error("429")) : secrets.resolve(namespace, names),
    };
    const resolve = keyedProviders(flaky);
    const failure = await resolve("a", own("anthropic")).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(InferenceKeyError);
    down = false;
    expect(typeof (await resolve("a", own("anthropic"))).stream).toBe("function");
  });

  it("rejects with InferenceKeyError for a provider off the table, and with no secret store", async () => {
    const { secrets, reads } = await counted();
    await expect(keyedProviders(secrets)("a", own("nope"))).rejects.toThrow(InferenceKeyError);
    expect(reads()).toBe(0);
    await expect(keyedProviders(null)("a", own("anthropic"))).rejects.toThrow(
      /no secret store configured/,
    );
  });
});
