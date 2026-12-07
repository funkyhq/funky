import type { AgentMessage, ProviderEvent, ToolSpec } from "@funky/core";

/**
 * The harness's entire knowledge of "there is an AI model somewhere":
 * one request in, one live stream of increments out.
 *
 * Contract for implementations:
 * - Map the request's sampling fields (`maxTokens`, `temperature`, …) to
 *   vendor parameters; an absent field means the vendor's own default,
 *   never a harness default.
 * - Translate `req` to the vendor wire format and the vendor's stream events
 *   to `ProviderEvent`s, one by one, as they arrive. Nothing else: no fold
 *   (the engine assembles the message), no retries (driver policy), no
 *   persistence, no knowledge of sessions/runs/items.
 * - End the stream with exactly one `done` event on provider-reported
 *   completion.
 * - Pass `signal` into the vendor SDK so cancellation severs the HTTP stream
 *   mid-generation; on abort or any failure, just throw — the engine converts
 *   exceptions into `aborted`/`error`-stopped messages.
 * - Each `stream()` call is stateless and independent.
 */
export interface InferenceProvider {
  stream(req: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}

/** Serializable data only — the (req, signal) split mirrors the engine's.
 *  model/maxTokens/temperature come from the persisted InferenceConfig;
 *  its `provider` field is not here — it picked the adapter and stopped. */
export interface StreamRequest {
  model: string;
  maxTokens?: number;
  temperature?: number;
  system: string;
  context: AgentMessage[];
  tools: ToolSpec[];
}

/**
 * Why a config's own key (`inference.apiKeySecret`) can never serve it:
 * the namespace stores no key under the name, the worker has no secret
 * store, or the worker has no adapter for the config's provider. The
 * session's trouble, not the worker's: its pinned config asks for the
 * same key on every claim, so the driver commits the reason and ends
 * the run rather than retry (compare SandboxProvisionError). Hosts MUST
 * throw it only for an answer no retry can change — never for the
 * secret store unreachable or rate limited, which the driver rides out.
 */
export class InferenceKeyError extends Error {}
