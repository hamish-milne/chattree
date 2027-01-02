/**
 * A completion asked for as tool calls (`InstructFormat.calls`): one request through a provider, so the model is talked to as it is everywhere
 * else: by its dialect, through `/completion`, or by the server's chat template. What comes back is the calls it made. Like the rest of this
 * folder it is for measuring: it does not stream, and the time that matters is the whole round trip.
 */
import type { ToolDefinition } from "../../transcript/definitions.ts";
import { emptySetup } from "../../transcript/setup.ts";
import { collectStream } from "../conformance.ts";
import type { ProviderAdapter } from "../types.ts";
import { thrownText } from "../wire.ts";
import { CompletionError, type CompletionResult } from "./client.ts";

export interface CallsOptions {
  adapter: ProviderAdapter;
  /** The model's name, as the provider is asked for it. */
  model: string;
  /** The model's settings as the provider reads them (`max_output_tokens`, sampling, `dialect`, `extra` ...). */
  settings: Record<string, unknown>;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface CallsResult extends CompletionResult {
  calls: { name: string; args: Record<string, unknown> }[];
  /** What a call could not be read as: the model's own text for it. */
  unreadable: string[];
}

export async function completeCalls(system: string, user: string, tools: readonly ToolDefinition[], o: CallsOptions): Promise<CallsResult> {
  const started = performance.now();
  const signals = [AbortSignal.timeout(o.timeoutMs ?? 60_000), ...(o.signal === undefined ? [] : [o.signal])];
  const run = await collectStream(
    o.adapter.stream({
      context: {
        system,
        instructions: undefined,
        turns: [{ role: "user", parts: [{ type: "text", text: user }] }],
        tools: [...tools],
        cacheHints: [],
      },
      setup: { ...emptySetup(), model: { provider: "local-models", id: o.model, settings: o.settings } },
      signal: AbortSignal.any(signals),
    }),
  );
  const totalMs = performance.now() - started;
  if (run.error !== undefined) throw new CompletionError(thrownText(run.error));
  const done = run.completed;
  if (done === undefined) throw new CompletionError("the request ended with no answer");
  const calls: CallsResult["calls"] = [];
  const unreadable: string[] = [];
  let text = "";
  for (const b of done.blocks) {
    if (b.type === "text") text += b.text;
    else if (b.type === "tool_call") {
      if (b.args_raw !== undefined || b.ext?.["call_error"] !== undefined)
        unreadable.push(b.args_raw ?? `${b.name}: ${String(b.ext?.["call_error"])}`);
      else calls.push({ name: b.name, args: b.args });
    }
  }
  const cached = done.usage.cache_read_tokens ?? 0;
  return {
    text,
    calls,
    unreadable,
    stopType: done.stop_reason === "max_tokens" ? "length" : "stop",
    timings: {
      promptTokens: done.usage.input_tokens + cached,
      cachedTokens: cached,
      generatedTokens: done.usage.output_tokens,
      totalMs,
    },
  };
}
