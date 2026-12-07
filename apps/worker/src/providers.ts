// apps/worker/src/providers.ts — the vendor table: every model provider
// this worker can serve, one entry each. An entry is the id a config's
// `inference.provider` names, the env var its key is read from, and the
// AI SDK vendor package that turns the key into a model factory. Two
// readers: config.ts reads the keys through it, main.ts wires an
// inference adapter per key found — so adding a vendor is one entry
// here (plus its package), then one in the console's own table
// (apps/web/src/lib/providers.ts) to offer it.
//
// Keys are handed over explicitly, not left for each SDK to find in the
// environment: config.ts is the one place env is read, and a key the
// worker never saw is a provider it never wired.
//
// A config may name its own key instead (`inference.apiKeySecret`, a
// name in the namespace's secret store): keyedProviders below binds a
// vendor's adapter to that key, whether or not the worker has a key of
// its own for the vendor.

import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createTogetherAI } from "@ai-sdk/togetherai";
import { createXai } from "@ai-sdk/xai";
import type { LanguageModel } from "ai";
import { type AiSdkCallOptions, createAiSdkProvider } from "@funky/adapters";
import {
  InferenceKeyError,
  type InferenceProvider,
  SecretNotFoundError,
  type SecretProvider,
} from "@funky/agent";
import type { InferenceConfig } from "@funky/core";

export interface Vendor {
  /** What a config's `inference.provider` names. */
  id: string;
  /** The env var the key is read from. */
  envKey: string;
  /** The vendor's AI SDK provider function bound to a key: the model
   *  factory the adapter calls with each request's model id. */
  languageModel: (apiKey: string) => (modelId: string) => LanguageModel;
  /** Options the adapter sends on every call to this vendor. */
  providerOptions?: AiSdkCallOptions;
}

/** Ids follow the AI SDK package suffix (`@ai-sdk/togetherai` → `togetherai`)
 *  so a config author can guess them; env vars follow each SDK's own
 *  convention so a key already exported for that SDK works unchanged. */
export const VENDORS: readonly Vendor[] = [
  {
    id: "anthropic",
    envKey: "ANTHROPIC_API_KEY",
    languageModel: (apiKey) => createAnthropic({ apiKey }),
    // Anthropic caches a prompt only when the request opts in. One
    // top-level cache_control is its automatic caching: each call caches
    // up to its last cacheable block and reads back the longest prefix an
    // earlier call wrote, so a run's steps, which resend the conversation
    // so far, pay full price only for what is new since the last one.
    // The default 5-minute lifetime, refreshed on every hit, usually
    // outlasts the gap between a run's steps; a longer gap (a long bash
    // command, a late follow-up) misses and rewrites the prefix at the
    // write price, 1.25x input. OpenAI and Gemini cache on their own.
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
  },
  {
    id: "openai",
    envKey: "OPENAI_API_KEY",
    languageModel: (apiKey) => createOpenAI({ apiKey }),
  },
  {
    id: "google",
    envKey: "GOOGLE_GENERATIVE_AI_API_KEY",
    languageModel: (apiKey) => createGoogleGenerativeAI({ apiKey }),
  },
  {
    id: "togetherai",
    envKey: "TOGETHER_API_KEY",
    languageModel: (apiKey) => createTogetherAI({ apiKey }),
  },
  {
    id: "xai",
    envKey: "XAI_API_KEY",
    languageModel: (apiKey) => createXai({ apiKey }),
  },
];

/**
 * One inference adapter per key: the registry the driver routes on
 * (`StepDeps.providers`), whose keys are exactly the providers this
 * worker serves. `keys` is by vendor id — config.ts's `providerKeys`.
 */
export function wireProviders(keys: ReadonlyMap<string, string>): Map<string, InferenceProvider> {
  const providers = new Map<string, InferenceProvider>();
  for (const vendor of VENDORS) {
    const apiKey = keys.get(vendor.id);
    if (apiKey === undefined) continue;
    providers.set(
      vendor.id,
      createAiSdkProvider({
        languageModel: vendor.languageModel(apiKey),
        providerOptions: vendor.providerOptions,
      }),
    );
  }
  return providers;
}

/** How long a key read from the secret store is used before it is read
 *  again. An inference step needs the key every time, a run takes many
 *  steps, and secret managers meter reads (Infisical Cloud: 120 a minute
 *  per IP on its free plan), so a step reads the store only when the
 *  cached key is older than this — which is also how long a replaced or
 *  deleted key can go on being used. */
export const KEY_TTL_MS = 60_000;

/**
 * The driver's `resolveKeyedProvider`: the adapter for a config that
 * names its own key, bound to the value the namespace stores under
 * that name. One read per (namespace, name, provider) per KEY_TTL_MS,
 * shared by the steps that ask meanwhile; a read that fails is not
 * kept, so the next step asks again.
 *
 * Rejects with InferenceKeyError — which ends the run — only for what
 * no retry changes: no secret store on this worker, a provider it has
 * no adapter for, a name the store confirms it has no value for.
 * Whatever else the store throws passes through for the driver to
 * retry or crash on (see the SecretProvider port).
 */
export function keyedProviders(
  secrets: SecretProvider | null,
  options?: { ttlMs?: number; now?: () => number },
): (namespace: string, inference: InferenceConfig) => Promise<InferenceProvider> {
  const ttlMs = options?.ttlMs ?? KEY_TTL_MS;
  const now = options?.now ?? Date.now;
  const cache = new Map<string, { provider: Promise<InferenceProvider>; expiresAt: number }>();

  return async (namespace, inference) => {
    const name = inference.apiKeySecret;
    if (name === undefined) throw new Error("keyedProviders: the config names no key");
    const vendor = VENDORS.find((candidate) => candidate.id === inference.provider);
    if (!vendor) {
      const known = VENDORS.map((candidate) => candidate.id).join(", ");
      throw new InferenceKeyError(
        `no inference provider "${inference.provider}" on this worker (with a key of your own it serves: ${known})`,
      );
    }
    if (secrets === null) {
      throw new InferenceKeyError(
        `no secret store configured: inference.apiKeySecret (${name}) needs one`,
      );
    }

    const at = now();
    const slot = JSON.stringify([namespace, name, vendor.id]);
    const held = cache.get(slot);
    if (held && held.expiresAt > at) return held.provider;
    // Drop what has lapsed, so the cache holds only the keys in use.
    for (const [key, entry] of cache) if (entry.expiresAt <= at) cache.delete(key);

    const provider = secrets.resolve(namespace, [name]).then(
      (keys) => {
        const apiKey = keys.get(name);
        // The port promises every name or SecretNotFoundError.
        if (apiKey === undefined) throw new Error(`keyedProviders: no value for ${name}`);
        return createAiSdkProvider({
          languageModel: vendor.languageModel(apiKey),
          providerOptions: vendor.providerOptions,
        });
      },
      (error: unknown) => {
        if (error instanceof SecretNotFoundError) {
          throw new InferenceKeyError(
            `secret not found: ${name} (inference.apiKeySecret names it as the ${vendor.id} key)`,
          );
        }
        throw error;
      },
    );
    const entry = { provider, expiresAt: at + ttlMs };
    cache.set(slot, entry);
    provider.catch(() => {
      if (cache.get(slot) === entry) cache.delete(slot);
    });
    return provider;
  };
}
