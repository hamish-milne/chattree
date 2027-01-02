import type { MediaSpec } from "../transcript/media-spec.ts";
import type { Block, ModelContext } from "../transcript/context-builder.ts";
import type { AgentSetup, Change } from "../transcript/setup.ts";

/**
 * The provider seam. An adapter is a stateless translation: it takes a `ModelContext` and the agent's setup, makes one
 * request, and streams neutral events. It knows nothing of git, the transcript, journals or budgets, so the same turn
 * runner works for every provider. This file is the whole contract that the runner and the adapters share.
 */

/**
 * Token counts, normalised so that the meters are disjoint and each is billed at its own rate:
 * total input = `input_tokens` + `cache_read_tokens` + `cache_write_tokens`. (A provider that reports cached tokens
 * as part of its input count, like OpenAI, has them subtracted.) Providers that do not report a field leave it out.
 * `raw` is the provider's own object.
 */
export interface Usage {
  /** Input tokens that were neither read from nor written to a cache. */
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  /** Of `cache_write_tokens`, how many were written to a cache of each lifetime, keyed by minutes (`"5"`, `"60"`), when the provider says. */
  cache_write_by_minutes?: Record<string, number>;
  /** Included in `output_tokens` (providers bill thinking as output); reported separately for analysis. */
  reasoning_tokens?: number;
  raw?: Record<string, unknown>;
}

/** What the provider says about how it served the request. A model that differs from the setup becomes an `agent_setup`. */
export interface Observed {
  /** The model that served the request (a dated snapshot where the provider resolves aliases). */
  model?: string;
  service_tier?: string;
  /** The provider's id for this response (retrieval, recovery). */
  response_id?: string;
}

/**
 * What a stream yields. `block.done` carries the complete block, including opaque payloads exactly as the
 * provider sent them (they are replayed verbatim); the deltas exist only so a UI can show progress.
 * `started`, `observed` and `usage` before the first content event are held back by the HTTP base until content
 * arrives (or the stream ends), so a retry never shows the consumer a second `started`.
 */
export type StreamEvent =
  | { type: "started" }
  | { type: "observed"; observed: Observed }
  | { type: "text.delta"; index: number; text: string }
  | { type: "reasoning.delta"; index: number; text: string }
  | { type: "tool_call.start"; index: number; call_id: string; name: string }
  | { type: "tool_call.delta"; index: number; args_delta: string }
  | { type: "block.done"; index: number; block: Block }
  /** Cumulative for the response so far: never decreases. */
  | { type: "usage"; usage: Usage };

/** What a stream returns when it ends well. */
export interface Completed {
  blocks: Block[];
  /** Normalised: `end_turn`, `tool_use`, `max_tokens`, `refusal`, `pause`; anything else is passed through as the provider said it. */
  stop_reason: string;
  usage: Usage;
  observed: Observed;
  /** Provider round-trip data that has no place in the blocks (response id, prefix digest, ...). */
  ext?: Record<string, unknown>;
}

/**
 * A stream yields events and **returns** `Completed`, or **throws** `ProviderError`. Exactly one terminal state.
 * Closing it early (`return()`) cancels the request.
 */
export type ModelStream = AsyncGenerator<StreamEvent, Completed, void>;

const ERROR_KINDS = [
  /** The credentials were refused (401, 403). */
  "auth",
  /** Too many requests (429). */
  "rate_limit",
  /** The provider is overloaded or unavailable (503, 529). */
  "overloaded",
  /** The request itself is wrong or too large (400, 413, 422). Retrying cannot help. */
  "invalid_request",
  /** A provider-side failure (500, 502, 504, an error event in the stream). */
  "server",
  /** The connection failed or was reset. */
  "network",
  /** No data within the idle limit, or the overall limit passed. */
  "timeout",
  /** The caller aborted. */
  "aborted",
  /** The provider's output did not follow its own protocol (stream ended early, malformed event). */
  "protocol",
  /** The provider declined to answer for policy reasons. */
  "content_filter",
] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

export interface ProviderErrorInit {
  kind: ErrorKind;
  message: string;
  status?: number;
  /** Whether trying the same request again could work. The HTTP base retries only these, and only before content. */
  retryable?: boolean;
  /** How long the provider asked us to wait. */
  retryAfterMs?: number;
  /** Blocks that were complete before the failure. Filled in by the stream when it throws. */
  partial?: Block[];
  cause?: unknown;
}

/**
 * The one failure a stream or provider call reports. `kind` says what went wrong, `retryable` says whether the same request
 * may succeed later, and `partial` carries the blocks completed before the failure, so a caller can keep them.
 */
export class ProviderError extends Error {
  override name = "ProviderError";
  readonly kind: ErrorKind;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  partial: Block[];
  constructor(init: ProviderErrorInit) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.kind = init.kind;
    this.status = init.status;
    this.retryable = init.retryable ?? false;
    this.retryAfterMs = init.retryAfterMs;
    this.partial = init.partial ?? [];
  }
}

export interface StreamRequest {
  context: ModelContext;
  setup: AgentSetup;
  /** Aborting it ends the stream with a `ProviderError` of kind `aborted`. */
  signal: AbortSignal;
  /** A stable id for the conversation (the thread), for providers that route or cache by it. Sent only where the provider config names a header for it. */
  session?: string;
}

/**
 * The part of an adapter the turn runner calls. Models, prices and tool conventions are declared on the registry's
 * `AdapterDefinition` instead, so an adapter here is only its streaming behaviour plus the optional hooks below.
 */
export interface ProviderAdapter {
  /** The `$tag` it handles in `harness.yml`. */
  readonly $tag: string;
  stream(req: StreamRequest): ModelStream;
  /** How much of a tool's JSON Schema the endpoint takes unless the model's info says otherwise (`ModelInfo.tool_schema`). Absent: `portable`. */
  readonly toolSchema?: "full" | "portable";
  /**
   * The media formats this endpoint takes, per kind in order of preference (transcript/media-spec.ts): what a picture, sound or PDF must be
   * to be sent, or converted to. Absent: nothing is known, and files are sent as they are. A local server's depends on its projector,
   * which is asked for, so it is async.
   */
  mediaSpec?(setup: AgentSetup): MediaSpec | Promise<MediaSpec>;
  /**
   * Fetch a finished response by the id reported in `observed.response_id`, for recovery after a crash.
   * `undefined` when the provider no longer has it (or never stored it). Only providers that store responses have this.
   */
  retrieve?(req: { responseId: string; setup: AgentSetup; signal: AbortSignal }): Promise<Completed | undefined>;
  /**
   * How many input tokens the request for this context would use, from the provider's own counting endpoint (free where
   * it exists). Used to replace the byte-based estimate when a limit or the context window is near. Throws `ProviderError`
   * if the call fails; the caller then keeps the estimate. Absent for providers that have no such endpoint.
   */
  countTokens?(req: { context: ModelContext; setup: AgentSetup; signal: AbortSignal }): Promise<number>;
  /** What a change of setup does that the harness cannot tell (cache, cost, capabilities). */
  classify?(from: AgentSetup, to: AgentSetup, ctx: { midLoop: boolean }): readonly Change[];
}
