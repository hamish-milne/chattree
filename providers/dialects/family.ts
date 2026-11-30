import type { AttachmentPart, Block } from "../../harness/context-builder.ts";
import type { ToolDefinition } from "../../harness/definitions.ts";
import type { Dialect, Emit, Parser, RenderInput, Rendered } from "../dialect.ts";
import { audioFrameOf, resultContent, userContent } from "./media.ts";
import { ProviderError } from "../types.ts";
import { argNode } from "./schema-tree.ts";
import { coerce, nextMarker, safeLength, spacedJson, Trimmer } from "./scan.ts";
import { asJson, jsonOr } from "../wire.ts";

/**
 * Template families: a dialect written as a declaration. Most chat formats are the same machine with different tokens: turns in
 * role markers, the tool list somewhere in the system part, calls between begin and end markers, results in a role or a wrapper,
 * thinking between tags. A `FamilySpec` says which tokens, and `defineFamily` makes the renderer and the streaming parser. What
 * does not fit a declaration (Harmony's channels, Gemma's quoting) stays a hand-written dialect.
 *
 * The one thing every family differs in most is how a call's body is written, so that is a small codec of its own: `tagParams` (a
 * tag per argument), `jsonCall` (one JSON object that names the tool) and `nameThenJson` (the name, a separator, the arguments as
 * JSON). Options every family takes: `thinking` (default true: the model may think; false asks it not to, where the format has a
 * way) and `keep_reasoning` (default true: the reasoning of the unfinished exchange is replayed, as the templates do; earlier
 * exchanges never are). A family adds its own in `head`.
 */

type Tools = readonly ToolDefinition[];
type Args = Record<string, unknown>;

export interface Wrap {
  open: string;
  close: string;
}

/** A call read back from the model's text: the arguments parsed, or only their text (the assembler reads it as JSON, else keeps it). */
export type Read = { name: string; args: Args } | { name: string; raw: string };

/** How one call's body (between its markers) is written and read. */
export interface CallCodec {
  /** `raw` is the text the model wrote for a call it got wrong, written back as it was where the format allows. */
  write(call: { name: string; id: string; args: Args; raw?: string }): string;
  read(body: string, tools: Tools): Read | undefined;
  /** The name, as soon as enough of the body has arrived to say. */
  peek(partial: string): string | undefined;
  /** For a format that writes all the calls of a turn in one body (`joined` below): every call in it, or undefined if it cannot be read. */
  readAll?(this: void, body: string, tools: Tools): Read[] | undefined;
  /** Whether a body that was cut off is whole anyway (the arguments are all there). */
  complete?(this: void, body: string): boolean;
  /** Markers inside the body that are tokens of their own (a separator). */
  markers?: readonly string[];
}

export interface FamilySpec {
  id: string;
  /** What the prompt starts with: the system text and the tool list, in the family's way. `options` are the dialect's options. */
  head(h: { system: string; tools: Tools; options: Record<string, unknown> }): string;
  user: Wrap;
  assistant: Wrap & {
    /** Written before the text of an answer (when there is any, and the answer is not the continuation of a run of tool results). */
    lead?: string;
  };
  /** Tool results: `item` has `{content}`, `{id}` (the call's id) and `{name}` (its tool) in it; `open` and `close` wrap a run of them. */
  results: {
    open?: string;
    close?: string;
    /** Written between the items of a run (DeepSeek puts a newline there). */
    between?: string;
    item: string;
    /** The model carries on straight after the results, with no turn marker of its own (DeepSeek). */
    continues?: true;
  };
  /** Without one the family has no tool calls: tools are not written, and nothing is read as a call (Kimi-VL). */
  call?: {
    start: string;
    /** Without one, a call ends at the next `start`, at the end of a section, or when the model stops (Mistral). */
    end?: string;
    /** Markers around all the calls of a turn: written, and left out of the text when read. */
    section?: Wrap;
    /** Written between the text and the first call (when there is text; `gapEmpty` when there is none), and between calls. */
    gap?: string;
    gapEmpty?: string;
    between?: string;
    /**
     * All the calls of a turn in one body: `start`, `open`, the calls with `between` between them, `close`, `end` (LFM2: one list in one pair
     * of markers). The codec has `readAll`.
     */
    joined?: { open: string; close: string };
    /** The id a call is given when written into history, and that its result is answered with. Default: the call's own. */
    id?: (name: string, n: number) => string;
    codec: CallCodec;
  };
  think?: {
    /** The tags; the parser reads what is between them as reasoning, wherever they come. */
    open: string;
    close: string;
    /** What the prompt ends with to ask the model to think, and not to (the empty block). */
    start?: string;
    skip?: string;
    /** What stands where an exchange's reasoning is not replayed. */
    absent?: string;
    /** Replay a think block (empty if there is no reasoning) for the unfinished exchange; otherwise only when it has reasoning. */
    emptyBlock?: true;
    /** The family never replays reasoning. */
    never?: true;
    /** `thinking: true` is the default; a family whose calls only work without thinking sets false. */
    default?: boolean;
  };
  stop?: string[];
}

/** `{name}` placeholders filled in. */
export const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);

// ---- call codecs ------------------------------------------------------------------------------------------------------

const NAME = "[\\w.:-]+";
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * A template with `{name}`, `{key}` and `{value}` in it, as a pattern. A newline in it may be missing (one is dropped from each side of a
 * value), except one straight after a name: there it, or a tag straight after the name, is what says the name is complete.
 */
function pattern(template: string, flags = ""): RegExp {
  const parts = template.split(/(\{name\}|\{key\}|\{value\})/);
  const src = parts
    .map((p, i) => {
      if (p === "{name}" || p === "{key}") return `(${NAME})`;
      if (p === "{value}") return "([\\s\\S]*?)";
      const afterName = parts[i - 1] === "{name}" && /^\n*$/.test(p);
      // The newline that ends a name may be missing when a tag follows straight away (GLM-4.7 writes `read<arg_key>`).
      return afterName ? "(?:\\n|(?=<))" : esc(p).replace(/\n/g, "\\n?");
    })
    .join("");
  return new RegExp(src, flags);
}

const jsonOf = (v: unknown): string => spacedJson(v);
const argText = (v: unknown): string => (typeof v === "string" ? v : jsonOf(v));

/**
 * A tag for each argument. `head` opens the call and has the name in it, `param` is one argument (with `{key}` and `{value}`), `tail`
 * closes it; strings are written as they are and anything else as JSON, and read back as the schema says. The same body is read
 * wherever it is, so whitespace around the tags does not matter.
 */
export function tagParams(t: { head: string; param: string; tail?: string }): CallCodec {
  const head = pattern(t.head);
  const param = pattern(t.param, "g");
  const tail = (t.tail ?? "").trim();
  return {
    write: (c) =>
      `${fill(t.head, { name: c.name })}${Object.entries(c.args)
        .map(([k, v]) => fill(t.param, { key: k }).replace("{value}", () => argText(v)))
        .join("")}${t.tail ?? ""}`,
    peek: (partial) => head.exec(partial)?.[1],
    read(body, tools) {
      const h = head.exec(body);
      if (h === null) return undefined;
      const [, name = ""] = h;
      const args: Args = {};
      for (const [, key = "", value = ""] of body.slice(h.index + h[0].length).matchAll(param))
        args[key] = coerce(value, argNode(tools, name, key));
      return { name, args };
    },
    ...(tail === "" ? {} : { complete: (body: string) => body.includes(tail) }),
  };
}

/** `{"name": ..., "arguments": {...}}` (or `parameters`, as Llama writes it); the arguments may be a JSON string. */
export function jsonCall(t: { lead?: string; trail?: string } = {}): CallCodec {
  return {
    write: (c) => `${t.lead ?? ""}{"name": ${JSON.stringify(c.name)}, "arguments": ${c.raw ?? jsonOf(c.args)}}${t.trail ?? ""}`,
    peek: (partial) => /"name"\s*:\s*"([^"]+)"/.exec(partial)?.[1],
    read(body) {
      try {
        const j = jsonOr(JSON.parse(body.trim()));
        const a = j["arguments"] ?? j["parameters"];
        const args = asJson(typeof a === "string" ? JSON.parse(a) : a);
        if (typeof j["name"] === "string" && args !== undefined) return { name: j["name"], args };
      } catch {
        /* not JSON */
      }
      return undefined;
    },
  };
}

/** `NAME{sep}{JSON}`. `name` writes the name part from the call (an id, for Kimi) and `nameOf` reads it back. */
export function nameThenJson(t: {
  sep: string;
  name?: (c: { name: string; id: string }) => string;
  nameOf?: (text: string) => string;
}): CallCodec {
  const nameOf = t.nameOf ?? ((s: string) => s.trim());
  return {
    write: (c) => `${t.name === undefined ? c.name : t.name(c)}${t.sep}${c.raw ?? jsonOf(c.args)}`,
    peek(partial) {
      const i = partial.indexOf(t.sep);
      return i < 0 ? undefined : nameOf(partial.slice(0, i));
    },
    read(body) {
      const i = body.indexOf(t.sep);
      if (i < 0) return undefined;
      const name = nameOf(body.slice(0, i));
      const raw = body.slice(i + t.sep.length);
      try {
        const parsed = asJson(JSON.parse(raw));
        if (parsed !== undefined) return { name, args: parsed };
      } catch {
        /* the assembler keeps it as text */
      }
      return { name, raw };
    },
    complete: () => true,
    markers: [t.sep],
  };
}

/** `{type}{sep}NAME`, a line, and the JSON in a code fence (DeepSeek's original call format: `function<｜tool▁sep｜>name`). */
export function fencedJson(t: { type: string; sep: string }): CallCodec {
  const head = new RegExp(`^\\s*(?:${esc(t.type)})?${esc(t.sep)}(${NAME})\\s*\\n`);
  return {
    write: (c) => `${t.type}${t.sep}${c.name}\n\`\`\`json\n${c.raw ?? jsonOf(c.args)}\n\`\`\``,
    peek: (partial) => head.exec(partial)?.[1],
    read(body) {
      const h = head.exec(body);
      if (h === null) return undefined;
      const [, name = ""] = h;
      const fence = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(body.slice(h[0].length));
      const raw = fence === null ? body.slice(h[0].length) : (fence[1] ?? "");
      try {
        const parsed = asJson(JSON.parse(raw));
        if (parsed !== undefined) return { name, args: parsed };
      } catch {
        /* the assembler keeps it as text */
      }
      return { name, raw };
    },
    complete: (body) => /```\s*$/.test(body.trimEnd()) && body.includes("```json"),
    markers: [t.sep],
  };
}

/** The first codec that can read a body reads it; the first one writes. */
export function anyOf(...codecs: [CallCodec, ...CallCodec[]]): CallCodec {
  return {
    write: (c) => codecs[0].write(c),
    peek: (p) => codecs.map((x) => x.peek(p)).find((n) => n !== undefined),
    read: (b, tools) => codecs.map((x) => x.read(b, tools)).find((r) => r !== undefined),
    ...(codecs[0].complete === undefined ? {} : { complete: codecs[0].complete }),
  };
}

// ---- rendering ----------------------------------------------------------------------------------------------------

/**
 * The prompt for a context: the head, then each turn in the family's wrappers, then the opener the model writes its reply after. A call
 * in history is written back in the family's own format under the id it was given here, and a result is matched to its call by that id.
 * Reasoning is replayed only for the unfinished exchange (the turns after the last user turn), and only to the model that wrote it.
 */
export function renderFamily(spec: FamilySpec, input: RenderInput): Rendered {
  const { context, options } = input;
  const keep = options["keep_reasoning"] !== false;
  const thinking = options["thinking"] === undefined ? spec.think?.default !== false : options["thinking"] !== false;
  const system = [context.system, context.instructions ?? ""]
    .filter((x) => x !== "")
    .join("\n\n")
    .trim();
  // Refused here rather than rendered: the model would be asked to call tools in a format that has no way to write them.
  if (spec.call === undefined && context.tools.length > 0)
    throw new ProviderError({
      kind: "invalid_request",
      message: `dialect "${spec.id}" has no tool calls, and this agent has tools: use a model that has them, or an agent with none`,
    });
  const media: AttachmentPart[] = [];
  let out = spec.head({ system, tools: context.tools, options });
  const turns = context.turns;
  const lastUser = turns.map((t) => t.role).lastIndexOf("user");
  // The calls written so far, by the call's own id, so that each result names the id its call was written under.
  const ids = new Map<string, { id: string; name: string }>();
  let n = 0;
  for (const [i, t] of turns.entries()) {
    if (t.role === "user") {
      out += `${spec.user.open}${userContent(t.parts, input.marker, media, undefined, audioFrameOf(input.options))}${spec.user.close}`;
    } else if (t.role === "tool_results") {
      const items = t.results.map((r) =>
        fill(spec.results.item, {
          content: resultContent(r, input.marker, media, audioFrameOf(input.options)),
          id: ids.get(r.call_id)?.id ?? r.call_id,
          name: ids.get(r.call_id)?.name ?? "",
        }),
      );
      out += `${spec.results.open ?? ""}${items.join(spec.results.between ?? "")}${spec.results.close ?? ""}`;
    } else {
      const blocks = t.blocks;
      const content = blocks
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join("")
        .trim();
      const own = t.provider === input.provider && t.model.split("@")[0] === input.model.split("@")[0];
      const reasoning =
        keep && own
          ? blocks
              .flatMap((b) => (b.type === "reasoning" && b.visible !== undefined ? [b.visible] : []))
              .join("\n")
              .trim()
          : "";
      const calls = blocks.filter((b): b is Extract<Block, { type: "tool_call" }> => b.type === "tool_call");
      // A family whose model carries on after its results (DeepSeek) has no turn marker between them and the reply, so the reply
      // continues the same assistant turn instead of opening one.
      const continued = spec.results.continues === true && turns[i - 1]?.role === "tool_results";
      if (!continued) {
        out += spec.assistant.open;
        const th = spec.think;
        if (th !== undefined) {
          // Reasoning is replayed only in the unfinished exchange; a family that never replays it writes its `absent` text instead.
          const replay = th.never !== true && i > lastUser && (reasoning !== "" || th.emptyBlock === true);
          out += replay ? `${th.open}${reasoning}${th.close}` : (th.absent ?? "");
        }
      }
      if (content !== "") out += `${continued ? "" : (spec.assistant.lead ?? "")}${content}`;
      if (calls.length > 0 && spec.call !== undefined) {
        const c = spec.call;
        out += content !== "" ? (c.gap ?? "") : (c.gapEmpty ?? c.gap ?? "");
        out += c.section?.open ?? "";
        const written = calls.map((b) => {
          const id = c.id === undefined ? b.call_id : c.id(b.name, n++);
          ids.set(b.call_id, { id, name: b.name });
          return c.codec.write({ name: b.name, id, args: b.args, ...(b.args_raw === undefined ? {} : { raw: b.args_raw }) });
        });
        out +=
          c.joined === undefined
            ? written.map((w) => `${c.start}${w}${c.end ?? ""}`).join(c.between ?? "")
            : `${c.start}${c.joined.open}${written.join(c.between ?? "")}${c.joined.close}${c.end ?? ""}`;
        out += c.section?.close ?? "";
      }
      out += spec.assistant.close;
    }
  }
  // The prompt ends where the model writes next: after the results of a family that continues, otherwise in a new assistant turn,
  // inside the thinking tag the `thinking` option asks for.
  const resumed = spec.results.continues === true && turns[turns.length - 1]?.role === "tool_results";
  const th = spec.think;
  out += resumed ? "" : `${spec.assistant.open}${th === undefined ? "" : thinking ? (th.start ?? "") : (th.skip ?? "")}`;
  return { prompt: out, stop: spec.stop ?? [], ...(media.length === 0 ? {} : { media }) };
}

// ---- reading ------------------------------------------------------------------------------------------------------

type Mode = "reasoning" | "text" | "call";

/** Stands in for the call format of a family that has none: never read, since `hasCalls` is false. */
const NO_CALLS: NonNullable<FamilySpec["call"]> = {
  start: "",
  codec: { write: () => "", read: () => undefined, peek: () => undefined },
};

/**
 * The streaming parser for a family: it reads the model's text in whatever pieces arrive and emits text, reasoning and calls as they
 * are known. A call's name is emitted as soon as the codec can peek it, before its arguments are complete. `prompt` is what was
 * rendered, since a prompt that ends inside the thinking tag means the model starts out thinking.
 */
export function familyParser(spec: FamilySpec, tools: Tools, prompt: string): Parser {
  // A family with no calls never enters call mode: `c` is only used there.
  const c = spec.call ?? NO_CALLS;
  const hasCalls = spec.call !== undefined;
  const open = spec.think?.open.trim();
  const close = spec.think?.close.trim();
  // Section markers are neither text nor a call: they are found and dropped wherever they stand.
  const ignored = hasCalls
    ? [c.section?.open, c.section?.close].flatMap((m) => (m === undefined || m.trim() === "" ? [] : [m.trim()]))
    : [];
  const textMarks = [...(hasCalls ? [c.start, ...ignored] : []), ...(open === undefined || open === "" ? [] : [open])];
  const reasoningMarks = close === undefined || close === "" ? [] : [close];
  const callMarks = !hasCalls ? [] : c.end !== undefined ? [c.end] : [c.start, ...ignored];
  // The model starts in its reasoning when the prompt already opened the thinking tag.
  let mode: Mode = open !== undefined && open !== "" && prompt.trimEnd().endsWith(open) ? "reasoning" : "text";
  let buf = "";
  let call = "";
  let started = false;
  const trim = new Trimmer();

  const finish = (out: Emit[]): void => {
    const reads = c.codec.readAll?.(call, tools) ?? [c.codec.read(call, tools)];
    if (reads.some((r) => r === undefined)) {
      // A body that does not read as a call is given back as text, markers and all, so what the model wrote is not lost.
      if (started) out.push({ kind: "call.end", raw: call });
      else out.push({ kind: "text", text: `${c.start}${call}${c.end ?? ""}` });
    } else {
      // The first call may already have been opened, by its name, while its arguments were still arriving.
      reads.forEach((read, i) => {
        if (read === undefined) return;
        if (!(i === 0 && started)) out.push({ kind: "call.start", name: read.name });
        out.push({ kind: "call.end", ...("args" in read ? { args: read.args } : { raw: read.raw }) });
      });
    }
    started = false;
    call = "";
  };

  const run = (final: boolean): Emit[] => {
    const out: Emit[] = [];
    const body = (text: string): void => {
      const t = trim.push(text);
      if (t !== "") out.push({ kind: mode === "reasoning" ? "reasoning" : "text", text: t });
    };
    for (;;) {
      if (mode === "call") {
        const m = nextMarker(buf, callMarks);
        if (m === undefined) {
          const n = final ? buf.length : safeLength(buf, callMarks);
          call += buf.slice(0, n);
          buf = buf.slice(n);
          if (!started) {
            const name = c.codec.peek(call);
            if (name !== undefined) {
              started = true;
              out.push({ kind: "call.start", name });
            }
          }
          return out;
        }
        call += buf.slice(0, m.at);
        buf = buf.slice(m.at + m.marker.length);
        finish(out);
        // Without an end marker, the start of the next call ends this one and opens that one.
        mode = m.marker === c.start ? "call" : "text";
        trim.reset();
        continue;
      }
      const marks = mode === "reasoning" ? reasoningMarks : textMarks;
      const m = nextMarker(buf, marks);
      if (m === undefined) {
        const n = final ? buf.length : safeLength(buf, marks);
        body(buf.slice(0, n));
        buf = buf.slice(n);
        return out;
      }
      body(buf.slice(0, m.at));
      buf = buf.slice(m.at + m.marker.length);
      trim.reset();
      mode = hasCalls && m.marker === c.start ? "call" : m.marker === open ? "reasoning" : "text";
      if (mode === "call") {
        call = "";
        started = false;
      }
    }
  };

  return {
    push(text) {
      buf += text;
      return run(false);
    },
    end() {
      const out = run(true);
      if (mode === "call") {
        if (c.end === undefined) {
          if (call.trim() !== "" || started) finish(out);
        } else if (started) {
          // Cut off inside a call: the arguments that are complete are kept if the call is whole, and the text is kept for the model to see
          // either way.
          const read = c.codec.read(call, tools);
          out.push(
            read !== undefined && "args" in read && c.codec.complete?.(call) === true
              ? { kind: "call.end", args: read.args }
              : { kind: "call.end", raw: call },
          );
        } else if (call !== "") out.push({ kind: "text", text: `${c.start}${call}` });
      }
      mode = "text";
      return out;
    },
  };
}

/** A dialect from its declaration. */
export function defineFamily(spec: FamilySpec): Dialect {
  const c = spec.call;
  const markers = [
    c?.start,
    c?.end,
    c?.section?.open,
    c?.section?.close,
    spec.think?.open,
    spec.think?.close,
    ...(c?.codec.markers ?? []),
  ].flatMap((m) => (m === undefined || m.trim() === "" ? [] : [m.trim()]));
  return {
    id: spec.id,
    render: (input) => renderFamily(spec, input),
    parser: (_options, tools, prompt) => familyParser(spec, tools, prompt),
    markers: [...new Set(markers)],
    ...(spec.think === undefined
      ? {}
      : { reasoning: { open: spec.think.open.trim(), close: spec.think.close.trim(), closing: spec.think.close } }),
  };
}
