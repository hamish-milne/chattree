import { audioFormat, base64, dataUrl } from "../transcript/attachments.ts";
import { CHAT_MEDIA } from "./media-specs.ts";
import { Type, type Static } from "typebox";
import type { Block, ModelContext, Turn } from "../transcript/context-builder.ts";
import type { ToolDefinition } from "../transcript/definitions.ts";
import { servedModelId, stable, type AgentSetup, type Change } from "../transcript/setup.ts";
import { record, safeParse, strictObject } from "../src/validate.ts";
import { defineAdapter, commonProviderFields, envName, httpOptionsFor, modelsFor, pricesFor } from "./registry.ts";
import { httpStream, type HttpMapper, type HttpOptions, type HttpRequestSpec } from "./http.ts";
import type { SseEvent } from "./sse.ts";
import { DEFAULT_THINK, ThinkSplitter, type Piece, type ThinkOptions } from "./think-tags.ts";
import {
  ProviderError,
  type Completed,
  type ErrorKind,
  type ProviderAdapter,
  type StreamEvent,
  type StreamRequest,
  type Usage,
} from "./types.ts";
import { asJson, asString, jsonList, jsonOr, messageText, parseJsonObject, type Json } from "./wire.ts";

/**
 * The Chat Completions API as llama-server, Ollama, vLLM, LM Studio and similar servers speak it. It is stateless and has no
 * cache control, no storage and no retrieval: every request replays the context.
 *
 * Wire facts relied on, from OpenAI's documentation and from what these servers are known to do (checked live against
 * Ollama only; llama-server, vLLM and LM Studio are from memory): `data:` chunks whose `choices[0].delta` carries
 * `content`, a reasoning field (`reasoning_content` in llama-server and vLLM, `reasoning` in Ollama), and `tool_calls`
 * fragments keyed by `index` (the id and name in the first, `function.arguments` in pieces); `finish_reason` on the
 * last choice chunk; a final chunk with `usage` and no choices when `stream_options.include_usage` is set; `data: [DONE]`.
 * Servers differ in small ways, so the mapper is lenient: a missing tool call id is made up, `arguments` may be an
 * object, a finished tool call is `tool_use` whatever `finish_reason` says (Ollama says `stop`).
 */

// ---- settings -------------------------------------------------------------------------------------------------

const opt = Type.Optional;
const nonEmpty = Type.String({ minLength: 1 });

export const compatibleSettings = strictObject({
  /** Per-request cap on output, reasoning included (sent as `max_tokens`, or the parameter the provider config names). Required: the cost limit is computed from it. */
  max_output_tokens: Type.Integer({
    minimum: 1,
    title: "Max output tokens",
    description: "The most the model may write in one response, reasoning included.",
  }),
  temperature: opt(Type.Number({ minimum: 0, maximum: 2, title: "Temperature", description: "Lower is steadier, higher is more varied." })),
  top_p: opt(
    Type.Number({
      minimum: 0,
      maximum: 1,
      title: "Top P",
      description: "Only the likeliest words that add up to this chance are considered.",
    }),
  ),
  stop: opt(
    Type.Array(nonEmpty, {
      maxItems: 4,
      title: "Stop sequences",
      description: "The response ends when it would write one of these.",
      "x-advanced": true,
    }),
  ),
  seed: opt(Type.Integer({ title: "Seed", description: "The same seed asks for the same answer to the same prompt.", "x-advanced": true })),
  /** `reasoning_effort`, for servers and models that take it. Changing it changes what the server computes, so it counts as a cache break. */
  reasoning_effort: opt(Type.String({ minLength: 1, title: "Reasoning effort", "x-advanced": true })),
  /**
   * Send the model's earlier reasoning back (as `reasoning_content`) with the assistant messages. `"turn"`: only what the same model
   * wrote since the last user message, which is where it matters (between tool calls) and what model makers say to send; `true`: all of
   * it, for the template to sort out; `false` (the default): none, as most chat templates drop it and a few (those that expect it next
   * to tool calls) need it.
   */
  replay_reasoning: opt(
    Type.Union([Type.Boolean(), Type.Literal("turn")], {
      title: "Send earlier reasoning back",
      "x-labels": { turn: "This turn only" },
      "x-default": false,
      "x-advanced": true,
    }),
  ),
  /**
   * Reasoning that a server leaves inline in the text as `<think>…</think>`. `auto` (the default) looks only at the very start
   * of each response and costs nothing when there is no tag; `off` never splits (use it if answers may begin with a literal
   * `<think>`: a tag cannot be told from the text, there is no escaping); `implicit` is for chat templates that put the opening
   * tag in the prompt, so the output starts mid-thought and only `</think>` appears (a response that skips thinking is then all
   * reasoning); an object names other tags.
   */
  think_tags: opt(
    Type.Union(
      [Type.Enum(["auto", "off", "implicit"]), strictObject({ open: nonEmpty, close: nonEmpty, implicit_open: opt(Type.Boolean()) })],
      { title: "Inline reasoning tags", "x-default": "auto", "x-advanced": true },
    ),
  ),
  /** Extra top-level request fields for server extensions (`top_k`, `min_p`, `chat_template_kwargs`, Ollama's `think`). Cannot override the fields the adapter owns. */
  extra: opt(record(Type.String(), Type.Unknown(), { title: "Extra request fields", "x-advanced": true })),
});
export type CompatibleSettings = Static<typeof compatibleSettings>;

/** The splitter a response needs, from the setting: none when it is `off`. */
function thinkOptions(setting: CompatibleSettings["think_tags"]): ThinkOptions | undefined {
  if (setting === "off") return undefined;
  if (setting === undefined || setting === "auto") return DEFAULT_THINK;
  if (setting === "implicit") return { ...DEFAULT_THINK, implicitOpen: true };
  return { open: setting.open, close: setting.close, ...(setting.implicit_open === true ? { implicitOpen: true } : {}) };
}

export function parseCompatibleSettings(settings: unknown): CompatibleSettings {
  const r = safeParse(compatibleSettings, settings ?? {});
  if (!r.ok)
    throw new ProviderError({
      kind: "invalid_request",
      message: `invalid model settings for this provider: ${r.issues.map((i) => `${i.path.join(".") || "settings"}: ${i.message}`).join("; ")}`,
    });
  return r.value;
}

// ---- request --------------------------------------------------------------------------------------------------

// Request fields the adapter sets itself. The `extra` setting is copied after the fixed fields and skips these, so it cannot change them.
const OWNED = new Set(["model", "messages", "tools", "stream", "stream_options", "max_tokens", "max_completion_tokens", "tool_choice"]);

export interface RequestOptions {
  /** The name of the output cap parameter. Servers want `max_tokens`; OpenAI's newer models want `max_completion_tokens`. */
  maxTokensParam: "max_tokens" | "max_completion_tokens";
  /** Ask for a usage chunk at the end (`stream_options.include_usage`). */
  includeUsage: boolean;
  /** The name to put in the request for the model the setup names (default: as it is). A server with its own names for what it serves maps here. */
  modelName?: ((setupModelId: string) => string) | undefined;
  /** The model to record as having served the request, from the name asked for and what the server reported (default: what it reported). */
  observe?: ((requested: string, reported: string | undefined) => string | undefined) | undefined;
}

/** The JSON body of a Chat Completions request for a context. Pure. */
export function buildChatBody(ctx: ModelContext, setup: AgentSetup, opts: RequestOptions): Json {
  if (setup.model === undefined) throw new ProviderError({ kind: "invalid_request", message: "the agent has no model" });
  const s = parseCompatibleSettings(setup.model.settings);
  const body: Json = {
    model: opts.modelName?.(servedModelId(setup.model)) ?? servedModelId(setup.model),
    stream: true,
    [opts.maxTokensParam]: s.max_output_tokens,
  };
  if (opts.includeUsage) body["stream_options"] = { include_usage: true };
  body["messages"] = toMessages(ctx, s.replay_reasoning ?? false, { provider: setup.model.provider, model: servedModelId(setup.model) });
  if (ctx.tools.length > 0) body["tools"] = ctx.tools.map(toTool);
  for (const k of ["temperature", "top_p", "stop", "seed", "reasoning_effort"] as const) if (s[k] !== undefined) body[k] = s[k];
  for (const [k, v] of Object.entries(s.extra ?? {})) if (!OWNED.has(k)) body[k] = v;
  return body;
}

const toTool = (t: ToolDefinition): Json => ({
  type: "function",
  function: { name: t.name, description: t.description, parameters: t.input_schema },
});

function toMessages(ctx: ModelContext, replay: boolean | "turn", who: { provider: string; model: string }): Json[] {
  const out: Json[] = [];
  const turns = ctx.turns as readonly Turn[];
  const lastUser = turns.map((t) => t.role).lastIndexOf("user");
  const system = [ctx.system, ctx.instructions ?? ""].filter((x) => x !== "").join("\n\n");
  if (system !== "") out.push({ role: "system", content: system });
  for (const [i, t] of turns.entries()) {
    if (t.role === "user") {
      for (const p of t.parts) {
        if (p.type === "attachment" && p.kind === "pdf")
          throw new ProviderError({
            kind: "invalid_request",
            message: `${p.name ?? "a PDF"} cannot be sent: Chat Completions has no portable PDF input; send its text instead`,
          });
      }
      if (t.parts.every((p) => p.type === "text"))
        out.push({ role: "user", content: t.parts.map((p) => (p.type === "text" ? p.text : "")).join("\n\n") });
      else
        out.push({
          role: "user",
          content: t.parts.map((p): Json =>
            p.type === "text"
              ? { type: "text", text: p.text }
              : p.kind === "audio"
                ? { type: "input_audio", input_audio: { data: base64(p.bytes), format: audioFormat(p.mime) ?? "wav" } }
                : { type: "image_url", image_url: { url: dataUrl(p.mime, p.bytes) } },
          ),
        });
    } else if (t.role === "tool_results") {
      for (const r of t.results)
        out.push({
          role: "tool",
          tool_call_id: r.call_id,
          content:
            r.media === undefined
              ? r.content
              : `${r.content}\n[${r.media.length === 1 ? "the attachment is" : `${r.media.length} attachments are`} in the next message]`,
        });
      // A tool message holds text only: what a result shows goes in a user message that follows the results, naming the call each part is from.
      const shown = t.results.flatMap((r) => (r.media ?? []).map((m) => ({ call: r.call_id, m })));
      for (const { m } of shown)
        if (m.kind === "pdf")
          throw new ProviderError({
            kind: "invalid_request",
            message: `${m.name ?? "a PDF"} cannot be sent: Chat Completions has no portable PDF input; send its text instead`,
          });
      if (shown.length > 0)
        out.push({
          role: "user",
          content: shown.flatMap(({ call, m }): Json[] => [
            { type: "text", text: `[From the result of call ${call}${m.name === undefined ? "" : `: ${m.name}`}]` },
            m.kind === "audio"
              ? { type: "input_audio", input_audio: { data: base64(m.bytes), format: audioFormat(m.mime) ?? "wav" } }
              : { type: "image_url", image_url: { url: dataUrl(m.mime, m.bytes) } },
          ]),
        });
    } else {
      const text = t.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      const calls = t.blocks.flatMap((b) =>
        b.type === "tool_call"
          ? [
              {
                id: b.call_id,
                type: "function",
                function: { name: b.name, arguments: JSON.stringify(b.args) },
                ...extraContent(b.ext),
              },
            ]
          : [],
      );
      const replayHere =
        replay === true ||
        (replay === "turn" && i > lastUser && t.provider === who.provider && t.model.split("@")[0] === who.model.split("@")[0]);
      const reasoning = replayHere
        ? t.blocks.flatMap((b) => (b.type === "reasoning" && b.visible !== undefined && b.visible !== "" ? [b.visible] : [])).join("")
        : "";
      if (text === "" && calls.length === 0) continue;
      out.push({
        role: "assistant",
        content: text === "" ? null : text,
        ...(reasoning === "" ? {} : { reasoning_content: reasoning }),
        ...(calls.length === 0 ? {} : { tool_calls: calls }),
      });
    }
  }
  return out;
}

// ---- stream ---------------------------------------------------------------------------------------------------

type Open =
  | { kind: "text"; index: number; text: string }
  | { kind: "reasoning"; index: number; text: string; field: string }
  | { kind: "tool"; index: number; id: string; name: string; args: string; extra?: Json };

interface State {
  provider: string;
  id: string | undefined;
  model: string | undefined;
  /** The model the request asked for. */
  requested: string | undefined;
  started: boolean;
  announced: boolean;
  next: number;
  text: Open | undefined;
  reasoning: Open | undefined;
  tools: Map<number, Open>;
  out: Block[];
  finish: string | undefined;
  refused: boolean;
  sawTool: boolean;
  /** Splits inline reasoning out of the content; undefined when `think_tags` is off. */
  think: ThinkSplitter | undefined;
  raw: { prompt: number; completion: number; cached: number | undefined; reasoning: number | undefined };
  usage: Usage;
  hasUsage: boolean;
  done: boolean;
}

const ERROR_KINDS: Record<string, { kind: ErrorKind; retryable: boolean }> = {
  rate_limit_exceeded: { kind: "rate_limit", retryable: true },
  rate_limit_error: { kind: "rate_limit", retryable: true },
  insufficient_quota: { kind: "auth", retryable: false },
  invalid_api_key: { kind: "auth", retryable: false },
  authentication_error: { kind: "auth", retryable: false },
  context_length_exceeded: { kind: "invalid_request", retryable: false },
  exceed_context_size_error: { kind: "invalid_request", retryable: false },
  invalid_request_error: { kind: "invalid_request", retryable: false },
  server_error: { kind: "server", retryable: true },
  overloaded_error: { kind: "overloaded", retryable: true },
  unavailable_error: { kind: "overloaded", retryable: true },
};

const FINISH: Record<string, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "refusal",
};

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const protocol = (message: string): ProviderError => new ProviderError({ kind: "protocol", message });

/** What an error body or event says: `{error: {message, type, code}}`, or a bare string. */
function errorFrom(d0: unknown): { kind: ErrorKind; retryable: boolean; message: string } {
  // Gemini wraps its error in a list: `[{"error": {...}}]`.
  const d: unknown = Array.isArray(d0) && d0.length === 1 ? (d0[0] as unknown) : d0;
  const root = asJson(d);
  const inner = root === undefined ? d : (root["error"] ?? d);
  if (typeof inner === "string") return { kind: "server", retryable: false, message: inner };
  const e = jsonOr(inner);
  const code = typeof e["code"] === "string" ? e["code"] : typeof e["status"] === "string" ? e["status"] : undefined;
  const type = typeof e["type"] === "string" ? e["type"] : undefined;
  const known = (code === undefined ? undefined : ERROR_KINDS[code]) ??
    (type === undefined ? undefined : ERROR_KINDS[type]) ?? { kind: "server" as const, retryable: false };
  return { ...known, message: `${code ?? type ?? "error"}: ${messageText(e["message"])}` };
}

function updateUsage(s: State, raw: Json): void {
  s.hasUsage = true;
  // Take the largest figure seen for each count, so that servers that report running totals, or revise one, never make usage go down.
  const prompt = num(raw["prompt_tokens"]);
  const completion = num(raw["completion_tokens"]);
  const cached = num(asJson(raw["prompt_tokens_details"])?.["cached_tokens"]);
  const reasoning = num(asJson(raw["completion_tokens_details"])?.["reasoning_tokens"]);
  if (prompt !== undefined) s.raw.prompt = Math.max(s.raw.prompt, prompt);
  if (completion !== undefined) s.raw.completion = Math.max(s.raw.completion, completion);
  if (cached !== undefined) s.raw.cached = Math.max(s.raw.cached ?? 0, cached);
  if (reasoning !== undefined) s.raw.reasoning = Math.max(s.raw.reasoning ?? 0, reasoning);
  const cachedRead = Math.min(s.raw.cached ?? 0, s.raw.prompt);
  s.usage = {
    input_tokens: s.raw.prompt - cachedRead, // OpenAI counts cached tokens inside prompt_tokens; ours are disjoint
    output_tokens: s.raw.completion,
    ...(s.raw.cached === undefined ? {} : { cache_read_tokens: cachedRead }),
    ...(s.raw.reasoning === undefined ? {} : { reasoning_tokens: s.raw.reasoning }),
    raw: { ...s.usage.raw, ...raw },
  };
}

const usageEvent = (u: Usage): StreamEvent => ({ type: "usage", usage: { ...u, ...(u.raw === undefined ? {} : { raw: { ...u.raw } }) } });

/**
 * What a server attached to a tool call beyond the standard fields (`extra_content`), kept in the block's `ext` so it goes back with the
 * call. Gemini's OpenAI-compatible endpoint puts the thought signature there (`extra_content.google.thought_signature`) and answers 400 to
 * a call it is not given back.
 */
const kept = (o: { extra?: Json }): { ext?: Record<string, unknown> } => (o.extra === undefined ? {} : { ext: { extra_content: o.extra } });

/** The `extra_content` a tool call was given, in the shape the next request carries it. */
function extraContent(ext: Record<string, unknown> | undefined): { extra_content?: Json } {
  const e = asJson(ext?.["extra_content"]);
  return e === undefined ? {} : { extra_content: e };
}

function close(o: Open | undefined, s: State, events: StreamEvent[]): void {
  if (o === undefined) return;
  let block: Block;
  if (o.kind === "text") block = { type: "text", text: o.text };
  else if (o.kind === "reasoning") block = { type: "reasoning", provider: s.provider, visible: o.text };
  else {
    try {
      const parsed = o.args === "" ? {} : parseJsonObject(o.args, "the tool arguments");
      block = { type: "tool_call", call_id: o.id, name: o.name, args: parsed, ...kept(o) };
    } catch {
      block = { type: "tool_call", call_id: o.id, name: o.name, args: {}, args_raw: o.args, ...kept(o) };
    }
  }
  s.out[o.index] = block;
  events.push({ type: "block.done", index: o.index, block });
}

function reasoningDelta(s: State, events: StreamEvent[], text: string, field: string): void {
  if (s.reasoning === undefined) s.reasoning = { kind: "reasoning", index: s.next++, text: "", field };
  if (s.reasoning.kind === "reasoning") s.reasoning.text += text;
  events.push({ type: "reasoning.delta", index: s.reasoning.index, text });
}

function textDelta(s: State, events: StreamEvent[], text: string): void {
  close(s.reasoning, s, events); // the model has moved on from thinking
  s.reasoning = undefined;
  if (s.text === undefined) s.text = { kind: "text", index: s.next++, text: "" };
  if (s.text.kind === "text") s.text.text += text;
  events.push({ type: "text.delta", index: s.text.index, text });
}

/** Content passes through the think-tag splitter (when on): inline reasoning becomes a reasoning block, the rest text. */
function content(s: State, events: StreamEvent[], pieces: readonly Piece[]): void {
  for (const p of pieces) {
    if (p.kind === "text") textDelta(s, events, p.text);
    else if (p.kind === "reasoning") reasoningDelta(s, events, p.text, "think_tags");
    else {
      close(s.reasoning, s, events);
      s.reasoning = undefined;
    }
  }
}

/** The content is over (a finish chunk, a tool call, `[DONE]`): what the splitter was holding back was not a tag. */
function endContent(s: State, events: StreamEvent[]): void {
  if (s.think !== undefined) content(s, events, s.think.end());
}

/**
 * The HTTP mapper for Chat Completions. It has no `retrieve` or `countTokens`, since the API stores nothing and has no
 * counting endpoint, so a crash mid-response cannot be recovered from the provider.
 */
function chatMapper(baseUrl: string, request: RequestOptions): HttpMapper<State> {
  return {
    request(req: StreamRequest): HttpRequestSpec {
      return {
        url: `${baseUrl.replace(/\/$/, "")}/chat/completions`,
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: buildChatBody(req.context, req.setup, request),
      };
    },
    start: (req) => ({
      provider: req.setup.model?.provider ?? "openai-compatible",
      id: undefined,
      model: undefined,
      requested:
        req.setup.model === undefined ? undefined : (request.modelName?.(servedModelId(req.setup.model)) ?? servedModelId(req.setup.model)),
      started: false,
      announced: false,
      next: 0,
      text: undefined,
      reasoning: undefined,
      tools: new Map(),
      out: [],
      finish: undefined,
      refused: false,
      sawTool: false,
      think: ((o) => (o === undefined ? undefined : new ThinkSplitter(o)))(
        thinkOptions(parseCompatibleSettings(req.setup.model?.settings).think_tags),
      ),
      raw: { prompt: 0, completion: 0, cached: undefined, reasoning: undefined },
      usage: { input_tokens: 0, output_tokens: 0 },
      hasUsage: false,
      done: false,
    }),
    event(sse: SseEvent, s: State): StreamEvent[] {
      const data = sse.data.trim();
      if (data === "") return [];
      if (data === "[DONE]") {
        s.done = true;
        const events: StreamEvent[] = [];
        // A server that ends without a finish chunk after real output is treated as having stopped normally.
        endContent(s, events);
        close(s.reasoning, s, events);
        close(s.text, s, events);
        for (const t of s.tools.values()) close(t, s, events);
        s.reasoning = s.text = undefined;
        s.tools.clear();
        // Usage is reported once, here. Chunks may carry running totals or revise a count (more cache hits lower the uncached
        // input), and an event cannot be taken back, so only the final figure is sent as an event.
        if (s.hasUsage) events.push(usageEvent(s.usage));
        return events;
      }
      let d: Json;
      try {
        d = parseJsonObject(data, "the chunk");
      } catch {
        throw protocol("malformed chunk");
      }
      if (d["error"] !== undefined && d["error"] !== null) throw new ProviderError(errorFrom(d));
      const events: StreamEvent[] = [];
      if (!s.started) {
        s.started = true;
        events.push({ type: "started" });
      }
      if (typeof d["id"] === "string" && s.id === undefined) s.id = d["id"];
      if (typeof d["model"] === "string" && s.model === undefined) s.model = d["model"];
      if (request.observe !== undefined) s.model = request.observe(s.requested ?? "", s.model);
      if (!s.announced && (s.id !== undefined || s.model !== undefined)) {
        s.announced = true;
        events.push({
          type: "observed",
          observed: { ...(s.model === undefined ? {} : { model: s.model }), ...(s.id === undefined ? {} : { response_id: s.id }) },
        });
      }

      const choice = Array.isArray(d["choices"]) ? asJson(d["choices"][0]) : undefined;
      const delta = jsonOr(choice?.["delta"]);

      const reasoningField = (["reasoning_content", "reasoning"] as const).find((f) => {
        const v = delta[f];
        return typeof v === "string" && v !== "";
      });
      const reasoningText = reasoningField === undefined ? undefined : asString(delta[reasoningField]);
      if (reasoningField !== undefined && reasoningText !== undefined) reasoningDelta(s, events, reasoningText, reasoningField);
      if (typeof delta["content"] === "string" && delta["content"] !== "") {
        if (s.think === undefined) content(s, events, [{ kind: "text", text: delta["content"] }]);
        else content(s, events, s.think.push(delta["content"]));
      } else if (typeof delta["refusal"] === "string" && delta["refusal"] !== "") {
        s.refused = true;
        textDelta(s, events, delta["refusal"]);
      }
      const calls = delta["tool_calls"];
      if (Array.isArray(calls)) {
        endContent(s, events);
        close(s.reasoning, s, events);
        close(s.text, s, events);
        s.reasoning = s.text = undefined;
        for (const c of jsonList(calls)) {
          const k = num(c["index"]) ?? 0;
          const fn = jsonOr(c["function"]);
          let o = s.tools.get(k);
          const name = typeof fn["name"] === "string" && fn["name"] !== "" ? fn["name"] : undefined;
          if (o === undefined) {
            if (name === undefined) continue; // fragments before the name is known cannot start a call; servers send both together
            const id = typeof c["id"] === "string" && c["id"] !== "" ? c["id"] : `call_${s.id ?? "x"}_${k}`;
            o = { kind: "tool", index: s.next++, id, name, args: "" };
            s.tools.set(k, o);
            s.sawTool = true;
            events.push({ type: "tool_call.start", index: o.index, call_id: id, name });
          }
          const extra = asJson(c["extra_content"]);
          if (extra !== undefined && o.kind === "tool") o.extra = { ...o.extra, ...extra };
          const args =
            typeof fn["arguments"] === "string"
              ? fn["arguments"]
              : fn["arguments"] !== undefined && fn["arguments"] !== null
                ? JSON.stringify(fn["arguments"])
                : "";
          if (args !== "" && o.kind === "tool") {
            o.args += args;
            events.push({ type: "tool_call.delta", index: o.index, args_delta: args });
          }
        }
      }
      if (typeof choice?.["finish_reason"] === "string") {
        s.finish = choice["finish_reason"];
        endContent(s, events);
        close(s.reasoning, s, events);
        close(s.text, s, events);
        for (const t of s.tools.values()) close(t, s, events);
        s.reasoning = s.text = undefined;
        s.tools.clear();
      }
      const usage = asJson(d["usage"]);
      if (usage !== undefined) updateUsage(s, usage);
      return events;
    },
    done: (s) => s.done,
    finish(s): Completed {
      const blocks = s.out.filter((b): b is Block => b !== undefined);
      // A tool call outranks the finish reason: Ollama reports `stop` after a tool call.
      const stop = s.sawTool ? "tool_use" : s.refused ? "refusal" : s.finish === undefined ? "end_turn" : (FINISH[s.finish] ?? s.finish);
      return {
        blocks,
        stop_reason: stop,
        usage: s.usage,
        observed: { ...(s.model === undefined ? {} : { model: s.model }), ...(s.id === undefined ? {} : { response_id: s.id }) },
        ...(s.hasUsage ? {} : { ext: { usage_reported: false } }),
      };
    },
    classify({ status, body }) {
      try {
        const e = errorFrom(JSON.parse(body));
        return {
          // An error with nothing to say shows what the server sent, so a failure is never a bare status.
          message: e.message.endsWith(": ") ? `${status} ${body.slice(0, 1000)}` : `${status} ${e.message}`,
          ...(e.kind === "server" && !e.retryable ? {} : { kind: e.kind, retryable: e.retryable }),
        };
      } catch {
        return undefined;
      }
    },
  };
}

// ---- adapter --------------------------------------------------------------------------------------------------

export interface CompatibleOptions {
  /** See `RequestOptions`. */
  modelName?: RequestOptions["modelName"];
  observe?: RequestOptions["observe"];
  /** Where the server is, including the `/v1` its API lives under (`http://localhost:11434/v1`). */
  baseUrl: string;
  /** The API key, or a function that returns it (sent as a bearer token). Omit for local servers that need none. */
  apiKey?: string | (() => string | Promise<string>);
  /** Default `max_tokens`. */
  maxTokensParam?: RequestOptions["maxTokensParam"];
  /** Ask for the final usage chunk. Default true; turn off for a server that rejects `stream_options`. */
  includeUsage?: boolean;
  http?: HttpOptions;
}

/**
 * An adapter for any Chat Completions server. `tag` names it for the turn runner (default `openai-compatible`). The auth
 * function built here wraps any `auth` the caller put in `http`, so both sets of credentials are applied.
 */
export function openaiCompatibleAdapter(opts: CompatibleOptions & { tag?: string }): ProviderAdapter {
  const mapper = chatMapper(opts.baseUrl, {
    maxTokensParam: opts.maxTokensParam ?? "max_tokens",
    includeUsage: opts.includeUsage ?? true,
    modelName: opts.modelName,
    observe: opts.observe,
  });
  const http: HttpOptions = {
    ...opts.http,
    auth: async (spec) => {
      const base = (await opts.http?.auth?.(spec)) ?? {};
      if (opts.apiKey === undefined) return base;
      const key = typeof opts.apiKey === "string" ? opts.apiKey : await opts.apiKey();
      return { ...base, authorization: `Bearer ${key}` };
    },
  };
  return {
    $tag: opts.tag ?? "openai-compatible",
    mediaSpec: () => CHAT_MEDIA,
    stream: (req) => httpStream(mapper, req, http),
    classify: classifyCompatible,
  };
}

// ---- registration -----------------------------------------------------------------------------------------------

const compatibleProviderConfig = strictObject({
  $tag: Type.Literal("openai-compatible"),
  /** Where the server is, including `/v1`. Required: there is no sensible default, and guessing could send a conversation to the wrong place. */
  base_url: Type.String({ format: "url" }),
  /** The NAME of the environment variable holding the key. Omit for a server that needs none. */
  api_key_env: opt(envName),
  max_tokens_param: opt(Type.Enum(["max_tokens", "max_completion_tokens"])),
  /** `false` for a server that rejects `stream_options` (usage is then not reported, and costs show as unknown unless the provider is marked `pricing: {free: true}`). */
  include_usage: opt(Type.Boolean()),
  ...commonProviderFields,
});

export const openaiCompatibleDefinition = defineAdapter({
  $tag: "openai-compatible",
  config: compatibleProviderConfig,
  settings: compatibleSettings,
  secrets: (c) => (c.api_key_env === undefined ? [] : [c.api_key_env]),
  prices: (c) => pricesFor(undefined, c),
  models: (c) => modelsFor(undefined, c),
  create: (c, secrets) => {
    const key = c.api_key_env === undefined ? undefined : secrets.get(c.api_key_env);
    return openaiCompatibleAdapter({
      baseUrl: c.base_url,
      ...(key === undefined ? {} : { apiKey: key }),
      ...(c.max_tokens_param === undefined ? {} : { maxTokensParam: c.max_tokens_param }),
      ...(c.include_usage === undefined ? {} : { includeUsage: c.include_usage }),
      http: httpOptionsFor(c),
    });
  },
});

/** What a setup change does. A local server's prompt cache is per model and per prompt prefix, so the same things break it. */
export function classifyCompatible(from: AgentSetup, to: AgentSetup): Change[] {
  const out: Change[] = [];
  const f = from.model;
  const t = to.model;
  if (f !== undefined && t !== undefined) {
    const fs = (f.settings ?? {}) as Json;
    const ts = (t.settings ?? {}) as Json;
    if (f.id !== t.id || (f.resolved ?? f.id) !== (t.resolved ?? t.id))
      out.push({
        kind: "cache_break",
        message: "a server's prompt cache belongs to the loaded model: the conversation is processed again",
      });
    else if (["reasoning_effort", "replay_reasoning"].some((k) => stable(fs[k] ?? null) !== stable(ts[k] ?? null)))
      out.push({ kind: "cache_break", message: "changing reasoning settings changes the prompt the server sees" });
  }
  if (
    from.model !== undefined &&
    (stable(from.tools) !== stable(to.tools) ||
      stable(from.instructions ?? null) !== stable(to.instructions ?? null) ||
      (from.renderer ?? null) !== (to.renderer ?? null))
  ) {
    out.push({ kind: "cache_break", message: "instructions, tools and rendering come before the conversation in the cached prefix" });
  }
  return out;
}
