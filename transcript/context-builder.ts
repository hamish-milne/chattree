/**
 * Turns a branch's entries into what a provider is asked: a provider-neutral `ModelContext`. Pure apart from reading
 * blobs; no network, no provider code. Adapters translate the result into their API's messages, so everything
 * provider-specific stays in `providers/`. Tool calls and results are paired here, once, for every adapter.
 */

import { attachmentKind, decodeText, normalizeMime } from "./attachments.ts";
import { contextEntries } from "./context.ts";
import type { ChatEntry } from "./entries.ts";
import type { ToolDefinition } from "./definitions.ts";
import { elideArgs, outputLeftOut, textBytes, trimRules, type TrimRule } from "./trim.ts";
import { chattreeEnglishV1, type Renderer, type SkillNote } from "./renderer.ts";
import { asJson, jsonOr } from "../src/index.ts";

/** Put the text back where a long string inside tool arguments was stored as a blob reference. */
export async function inlineBlobs(v: unknown, text: (t: { sha256: string; bytes: number }) => Promise<string>): Promise<unknown> {
  if (Array.isArray(v)) return Promise.all(v.map((x) => inlineBlobs(x, text)));
  const o = asJson(v);
  if (o === undefined) return v;
  if (o["$tag"] === "blob" && typeof o["sha256"] === "string" && typeof o["bytes"] === "number")
    return text({ sha256: o["sha256"], bytes: o["bytes"] });
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) out[k] = await inlineBlobs(x, text);
  return out;
}

type EntryBlock = Extract<ChatEntry, { $tag: "assistant" }>["blocks"][number];
/** An assistant block with its texts read in. `payload` is opaque and goes back to the provider verbatim. */
export type Block =
  | { type: "text"; text: string; ext?: Record<string, unknown> }
  | { type: "reasoning"; provider: string; payload?: Record<string, unknown>; visible?: string; ext?: Record<string, unknown> }
  | { type: "provider_compaction"; provider: string; payload: string; ext?: Record<string, unknown> }
  | { type: "tool_call"; call_id: string; name: string; args: Record<string, unknown>; args_raw?: string; ext?: Record<string, unknown> };

/** A file for the model to see. Text files never get here: they are inlined as text (see `Renderer.textAttachment`). */
export type AttachmentPart = {
  type: "attachment";
  kind: "image" | "pdf" | "audio";
  name: string | undefined;
  mime: string;
  sha256: string;
  bytes: Uint8Array;
};
export type UserPart = { type: "text"; text: string } | AttachmentPart;

export type Turn =
  | { role: "user"; parts: UserPart[] }
  | {
      role: "assistant";
      provider: string;
      model: string;
      blocks: Block[];
      /** The entry's `ext`: the response id and prefix digest an adapter chains from. */ ext?: Record<string, unknown>;
    }
  | {
      role: "tool_results";
      results: {
        call_id: string;
        is_error: boolean;
        content: string;
        truncated: boolean;
        /** What the tool showed besides its text. */ media?: AttachmentPart[];
      }[];
    };

export interface ModelContext {
  /** The harness's own prompt: part of the pinned prefix. */
  system: string;
  /** Global instructions; the adapter decides whether they ride in the system block or as a first message. */
  instructions: string | undefined;
  turns: Turn[];
  /** Canonical tool definitions, sorted by name. */
  tools: ToolDefinition[];
  /** Turn indexes after which a stable prefix ends: the previous exchange, and the last turn. */
  cacheHints: number[];
}

export interface BuildInput {
  system: string;
  instructions?: string | undefined;
  tools?: ToolDefinition[];
  /** The model this context is for. Reasoning travels only to the model that produced it. */
  target: { provider: string; model: string };
  /** Turns structured entries into text for the model. Default: `chattree-english-v1`. See `renderer.ts`. */
  renderer?: Renderer;
  /**
   * For each `agent_setup` entry that changed the instructions by `append` (see `pendingAppends`): the new text, shown
   * where the entry is.
   */
  instructionUpdates?: ReadonlyMap<string, string>;
  /**
   * The same for skills (see `skillUpdates`): what was added, changed and removed by that entry. An entry may carry both.
   */
  fileUpdates?: ReadonlyMap<string, { files: readonly { path: string; text: string | undefined; added: boolean }[] }>;
  skillUpdates?: ReadonlyMap<string, { added: readonly SkillNote[]; changed: readonly SkillNote[]; removed: readonly string[] }>;
  /** Build the context as it stood after this entry (an id in the visible sequence); what comes later is left out. */
  upTo?: string;
  /**
   * Leave out the visible entries before this one (an id in the visible sequence): a summary of a range is written from
   * the range, not from the summaries above it.
   */
  from?: string;
  /** `false`: show every entry whole, as if no trim had been made (the raw input of a summary). Default true. */
  trims?: boolean;
  /** Read a blob-backed text (large values are stored as blobs). Without it, a blob reference is an error. */
  readText?: (ref: { sha256: string; bytes: number }) => Promise<string>;
  /** Read a blob's bytes, for attachments. Without it, a message with an attachment is an error. */
  readBytes?: (ref: { sha256: string; bytes: number }) => Promise<Uint8Array>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type Pending = { call_id: string; is_error: boolean; content: string; truncated: boolean; media?: AttachmentPart[]; fallback?: string };

/**
 * Build the context for the next request.
 *
 * - `contextEntries` decides what is visible (fresh-context markers, compactions).
 * - Entries without a provider form are rendered as text by the renderer (the agent setup's `renderer`).
 * - Reasoning blocks are kept only for the model that produced them (same provider and model).
 * - An interrupted turn keeps its text; a half-received tool call becomes a note, never a live call.
 * - Tool calls and results always pair: a call with no result gets an error result ("did not run"), and a
 *   result with no call is dropped, so the request is valid however the conversation got here.
 * - Consecutive user turns are merged.
 */
export async function buildContext(entries: readonly ChatEntry[], input: BuildInput): Promise<ModelContext> {
  const render = input.renderer ?? chattreeEnglishV1;
  const text = async (t: string | { sha256: string; bytes: number }): Promise<string> => {
    if (typeof t === "string") return t;
    if (input.readText === undefined) throw new Error(`a blob-backed text (${t.sha256.slice(0, 12)}) needs readText`);
    return input.readText(t);
  };
  const codeNotes = async (
    code: readonly { path: string; note: string | { sha256: string; bytes: number } }[] | undefined,
  ): Promise<{ path: string; note: string }[] | undefined> =>
    code === undefined ? undefined : Promise.all(code.map(async (c) => ({ path: c.path, note: await text(c.note) })));
  const keepReasoning = (provider: string, model: string, b: EntryBlock): boolean =>
    (b.$tag !== "reasoning" && b.$tag !== "provider_compaction") ||
    (provider === input.target.provider && model === input.target.model && b.provider === input.target.provider);
  const block = async (b: EntryBlock, rule?: TrimRule): Promise<Block> => {
    const ext = b.ext === undefined ? {} : { ext: b.ext };
    if (b.$tag === "text") return { type: "text", text: await text(b.text), ...ext };
    if (b.$tag === "provider_compaction")
      return { type: "provider_compaction", provider: b.provider, payload: await text(b.payload), ...ext };
    if (b.$tag === "reasoning")
      return {
        type: "reasoning",
        provider: b.provider,
        ...(b.payload === undefined ? {} : { payload: b.payload }),
        ...(b.visible === undefined ? {} : { visible: await text(b.visible) }),
        ...ext,
      };
    const min = rule?.tool_args;
    // A trim keeps the shape of the arguments and leaves out the long texts (before any blob is read). The provider's
    // raw argument string would show them again, so it is left out too.
    if (min !== undefined)
      return {
        type: "tool_call",
        call_id: b.call_id,
        name: b.name,
        args: jsonOr(await inlineBlobs(elideArgs(b.args, min), text)),
        ...ext,
      };
    return {
      type: "tool_call",
      call_id: b.call_id,
      name: b.name,
      args: jsonOr(await inlineBlobs(b.args, text)),
      ...(b.args_raw === undefined ? {} : { args_raw: await text(b.args_raw) }),
      ...ext,
    };
  };

  type Raw =
    | (Extract<Turn, { role: "user" }> & { queued?: string })
    | (Extract<Turn, { role: "assistant" }> & { tip?: string })
    | Extract<Turn, { role: "tool_results" }>
    | { role: "result"; result: Pending };
  const raw: Raw[] = [];
  const userText = (s: string): void => void raw.push({ role: "user", parts: [{ type: "text", text: s }] });

  const whole = contextEntries(entries);
  const trims = input.trims === false ? [] : trimRules(whole);
  // `upTo`: the context as it stood after that entry (what a summary of the range up to it is written from).
  const stop = input.upTo === undefined ? -1 : whole.findIndex((e) => "id" in e && e.id === input.upTo);
  const start = input.from === undefined ? -1 : whole.findIndex((e) => "id" in e && e.id === input.from);
  const visible = whole.slice(Math.max(start, 0), stop < 0 ? undefined : stop + 1);
  const offset = Math.max(start, 0);
  for (const [at, e] of visible.entries()) {
    const rule = trims[at + offset];
    switch (e.$tag) {
      case "header":
      case "trim": // its effect is on the entries it covers

      case "approval": // a decision about a call: the model sees the call's result, which says what happened
        break;
      case "agent_setup": {
        // An appended change to the instructions or skills is shown like a queued message: after the results that close
        // the open turn.
        const parts: UserPart[] = [];
        const updated = input.instructionUpdates?.get(e.id);
        if (updated !== undefined) parts.push({ type: "text", text: render.instructionsUpdated(updated) });
        const files = input.fileUpdates?.get(e.id);
        if (files !== undefined) parts.push({ type: "text", text: render.instructionFilesUpdated(files.files) });
        const skills = input.skillUpdates?.get(e.id);
        if (skills !== undefined) parts.push({ type: "text", text: render.skillsUpdated(skills.added, skills.changed, skills.removed) });
        if (parts.length > 0) raw.push({ role: "user", parts, queued: e.id });
        break;
      }
      case "injection":
        raw.push({ role: "user", parts: [{ type: "text", text: render.injection(e.key, await text(e.text)) }], queued: e.id });
        break;
      case "branch_start":
        if (e.context === "fresh" && e.brief !== undefined) userText(render.subagentBrief(await text(e.brief)));
        break;
      case "user": {
        const parts: UserPart[] = [];
        for (const p of e.content) {
          if (p.$tag === "text") {
            parts.push({ type: "text", text: await text(p.text) });
            continue;
          }
          const ref = p.data;
          const mime = ref.mime;
          const kind = mime === undefined ? undefined : attachmentKind(mime);
          if (mime === undefined || kind === undefined)
            throw new Error(
              `attachment ${p.name ?? ref.sha256.slice(0, 12)} has ${mime === undefined ? "no media type" : `the media type ${mime}, which no model is given`}`,
            );
          if (input.readBytes === undefined) throw new Error(`an attachment (${ref.sha256.slice(0, 12)}) needs readBytes`);
          const bytes = await input.readBytes(ref);
          if (bytes.length === 0 && kind !== "text")
            parts.push({
              type: "text",
              text: `[Attached ${kind === "image" ? "picture" : kind === "audio" ? "sound" : "file"}${p.name === undefined ? "" : `: ${p.name}`} is empty (0 bytes), so nothing was sent to you]`,
            });
          else if (kind === "text") parts.push({ type: "text", text: render.textAttachment(p.name, decodeText(bytes, p.charset)) });
          else parts.push({ type: "attachment", kind, name: p.name, mime: normalizeMime(mime) ?? mime, sha256: ref.sha256, bytes });
        }
        raw.push({ role: "user", parts, ...(e.queued === true ? { queued: e.id } : {}) });
        break;
      }
      case "assistant": {
        const blocks: Block[] = [];
        for (const b of e.blocks)
          if (keepReasoning(e.provider, e.model, b) && !(rule?.reasoning === true && b.$tag === "reasoning"))
            blocks.push(await block(b, rule));
        if (blocks.length > 0)
          raw.push({
            role: "assistant",
            provider: e.provider,
            model: e.model,
            blocks,
            ...(isObject(e.ext) ? { ext: e.ext } : {}),
            ...(e.context_tip === undefined ? {} : { tip: e.context_tip }),
          });
        break;
      }
      case "tool_result": {
        const left = rule?.tool_results !== undefined && textBytes(e.content) >= rule.tool_results;
        // Pictures cost the most of anything a result holds, so a trim that leaves results out leaves their media out
        // first, and says so in place of the file.
        const shown: AttachmentPart[] = [];
        const notes: string[] = [];
        for (const m of e.media ?? []) {
          const mime = m.data.mime;
          const kind = mime === undefined ? undefined : attachmentKind(mime);
          const name = m.name ?? m.data.sha256.slice(0, 12);
          if (mime === undefined || kind === undefined || kind === "text")
            notes.push(`[${name}: a file of type ${mime ?? "unknown"}, which no model is given]`);
          else if (rule?.tool_results !== undefined) notes.push(render.mediaLeftOut(name));
          else if (m.data.bytes === 0) notes.push(`[${name} is empty (0 bytes), so nothing was sent to you]`);
          else {
            if (input.readBytes === undefined)
              throw new Error(`a tool result's attachment (${m.data.sha256.slice(0, 12)}) needs readBytes`);
            shown.push({
              type: "attachment",
              kind,
              name: m.name,
              mime: normalizeMime(mime) ?? mime,
              sha256: m.data.sha256,
              bytes: await input.readBytes(m.data),
            });
          }
        }
        const body = left ? outputLeftOut(textBytes(e.content)) : await text(e.content);
        raw.push({
          role: "result",
          result: {
            call_id: e.call_id,
            is_error: e.is_error,
            content: notes.length === 0 ? body : `${body}\n${notes.join("\n")}`,
            truncated: !left && e.truncated === true,
            ...(shown.length === 0 ? {} : { media: shown }),
          },
        });
        break;
      }
      case "compaction":
        userText(render.compaction(await text(e.summary)));
        break;
      case "subagent_result": {
        const summary = await text(e.summary);
        const code = await codeNotes(e.code);
        raw.push({
          role: "result",
          result: {
            call_id: e.call_id,
            is_error: false,
            content: render.subagentResult(summary, e.files, code),
            truncated: false,
            fallback: render.subagentResultUnattached(summary, e.files, code),
          },
        });
        break;
      }
      case "fork_merge": {
        const summary = await text(e.summary);
        const code = await codeNotes(e.code);
        if (e.call_id === undefined) userText(render.forkMerge(summary, e.files, code));
        else
          raw.push({
            role: "result",
            result: {
              call_id: e.call_id,
              is_error: false,
              content: render.subagentResult(summary, e.files, code),
              truncated: false,
              fallback: render.forkMerge(summary, e.files, code),
            },
          });
        break;
      }
      case "job_event":
        userText(render.jobEvent(e.job, e.status, await text(e.summary), e.output === undefined ? undefined : await text(e.output)));
        break;
      case "interrupted": {
        const blocks: Block[] = [];
        for (const b of e.partial) {
          if (b.$tag === "text") blocks.push({ type: "text", text: await text(b.text) });
          else if (b.$tag === "tool_call") blocks.push({ type: "text", text: render.cutOffCall(b.name) });
        }
        if (blocks.length > 0) raw.push({ role: "assistant", provider: "", model: "", blocks });
        break;
      }
    }
  }

  // Pair calls with results.
  const turns: Turn[] = [];
  let open = new Map<string, true>(); // calls of the last assistant turn still waiting for a result
  const answered = new Set<string>();
  const closeOpen = (): void => {
    if (open.size === 0) return;
    const results = [...open.keys()].map((call_id) => ({ call_id, is_error: true, content: render.toolDidNotRun(), truncated: false }));
    const last = turns.at(-1);
    if (last?.role === "tool_results") last.results.push(...results);
    else turns.push({ role: "tool_results", results });
    open = new Map();
  };
  let pendingResults: Pending[] = [];
  // Messages sent while the thread was working wait for the results that close the open turn, and are shown right after
  // them.
  let queued: { id: string; turn: Turn }[] = [];
  /**
   * Show the queued messages now, except those the request behind `unseenAfter` (the assistant entry that comes next)
   * was built before: they follow its turn.
   */
  const flushQueued = (unseenAfter?: string): void => {
    const now = queued.filter((q) => unseenAfter === undefined || q.id <= unseenAfter);
    if (now.length === 0) return;
    closeOpen();
    turns.push(...now.map((q) => q.turn));
    queued = queued.filter((q) => !now.includes(q));
  };
  const flushResults = (): void => {
    if (pendingResults.length === 0) return;
    const results: Omit<Pending, "fallback">[] = [];
    const orphans: Pending[] = [];
    for (const r of pendingResults) {
      if (open.has(r.call_id) && !answered.has(r.call_id)) {
        const { fallback: _f, ...plain } = r;
        results.push(plain);
        open.delete(r.call_id);
        answered.add(r.call_id);
      } else orphans.push(r);
    }
    // Anything the call never got a result for is answered now, in call order, before the result turn closes.
    pendingResults = [];
    if (results.length > 0) turns.push({ role: "tool_results", results });
    for (const o of orphans) if (o.fallback !== undefined) turns.push({ role: "user", parts: [{ type: "text", text: o.fallback }] });
  };
  for (const r of raw) {
    if (r.role === "result") {
      pendingResults.push(r.result);
      continue;
    }
    if (r.role === "user" && r.queued !== undefined) {
      queued.push({ id: r.queued, turn: { role: "user", parts: r.parts } });
      continue;
    }
    flushResults();
    flushQueued(r.role === "assistant" ? r.tip : undefined);
    if (r.role === "assistant") {
      closeOpen();
      const { tip: _tip, ...turn } = r;
      turns.push(turn);
      open = new Map(r.blocks.flatMap((b) => (b.type === "tool_call" ? ([[b.call_id, true]] as const) : [])));
    } else {
      closeOpen();
      turns.push(r);
    }
  }
  flushResults();
  closeOpen();
  flushQueued();

  // Merge consecutive user turns.
  const merged: Turn[] = [];
  for (const t of turns) {
    const last = merged.at(-1);
    if (t.role === "user" && last?.role === "user") last.parts.push(...t.parts);
    else merged.push(t);
  }

  // Cache hints: the end of the previous exchange (the last assistant turn before the final turn), and the last turn.
  const hints: number[] = [];
  const lastIdx = merged.length - 1;
  for (let i = lastIdx - 1; i >= 0; i--) {
    if (merged[i]?.role === "assistant") {
      hints.push(i);
      break;
    }
  }
  if (lastIdx >= 0) hints.push(lastIdx);

  return { system: input.system, instructions: input.instructions, turns: merged, tools: input.tools ?? [], cacheHints: hints };
}

/** The structural rules every built context must satisfy (used by tests and the turn runner as a last check). */
export function contextProblems(ctx: ModelContext): string[] {
  const out: string[] = [];
  const open = new Set<string>();
  ctx.turns.forEach((t, i) => {
    if (t.role === "assistant") {
      if (open.size > 0) out.push(`turn ${i}: tool calls without results: ${[...open].join(", ")}`);
      open.clear();
      for (const b of t.blocks) if (b.type === "tool_call") open.add(b.call_id);
      if (t.blocks.length === 0) out.push(`turn ${i}: empty assistant turn`);
    } else if (t.role === "tool_results") {
      for (const r of t.results) {
        if (!open.delete(r.call_id)) out.push(`turn ${i}: result for ${r.call_id} has no call`);
      }
      if (open.size > 0) out.push(`turn ${i}: calls left unanswered: ${[...open].join(", ")}`);
    } else {
      if (open.size > 0) out.push(`turn ${i}: user turn while tool calls are unanswered: ${[...open].join(", ")}`);
      if (ctx.turns[i - 1]?.role === "user") out.push(`turn ${i}: consecutive user turns`);
      if (t.parts.length === 0) out.push(`turn ${i}: empty user turn`);
    }
  });
  if (open.size > 0) out.push(`end: tool calls without results: ${[...open].join(", ")}`);
  return out;
}
