import { z } from "zod";
import { SecretName } from "./environment";

/**
 * The inference vocabulary — the declarative description of how a
 * session's inference runs: which provider serves it, which model,
 * whose key pays for it, and how to sample.
 */
export const InferenceConfig = z.object({
  provider: z.string(),
  model: z.string(),
  // The namespace's own key for the provider, by its name in the secret
  // store (/v1/secrets): every call the config makes is made with it,
  // on the namespace's account with the vendor. Absent = the worker's
  // key for the provider. Named, the worker's key is never used instead:
  // a name with no value, or a key the vendor rejects, ends the run.
  apiKeySecret: SecretName.optional(),
  // Absent = the provider's own default — there is no harness value to
  // materialize, so absence is the stored truth too (never null).
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().optional(),
});
export type InferenceConfig = z.infer<typeof InferenceConfig>;
