/**
 * What an editor asks for and gets back, whatever kind of format the model is given: the file, the cursor and what the person did go in,
 * and edits of the file come out. Each kind of format gets the request it takes (the text before and after the cursor; the file with the
 * person's recent changes; the file as the instruct format lays it out), the answer is read and checked as that kind is, and what is left is
 * the same list of `TextEdit`s, which the editor can show (an insertion at the cursor is ghost text) and apply without knowing how it was made.
 * `tools/exec-bench.ts` measures the formats and the clients (`providers/completion/*.ts`) this builds on.
 */
import type { ProviderAdapter } from "../types.ts";
import { completeCalls } from "./calls.ts";
import { completeChat, completeInfill, completeRaw, type ChatOptions, type CompletionResult, type Timings } from "./client.ts";
import { shown } from "./filters.ts";
import { applyEdits, type CompletionFormat, type ContextFile, type InstructFormat, type RecentChange, type TextEdit } from "./format.ts";
import { instructEdits, type InstructChange, type InstructKind } from "./instruct.ts";
import { withoutReverts } from "./history.ts";
import { noteNear } from "./notes.ts";

/** What the person is doing: `auto` is a pause in typing; the others are something they asked for. */
export type SuggestMode = InstructKind;

export interface SuggestInput {
  mode: SuggestMode;
  /** The file as a path from the project's root, and its text as it is now. */
  path: string;
  text: string;
  /** The cursor, as an offset into `text`. */
  cursor: number;
  /** The project's name, for the formats that name the repository. */
  repo?: string | undefined;
  /** For `rewrite`: what the person asked for, and the part of the text (offsets) it is about; no part means "at the cursor". */
  instruction?: string | undefined;
  selection?: { start: number; end: number } | undefined;
  /** The person's recent changes, oldest first; a next edit is made from them. */
  changes?: readonly InstructChange[] | undefined;
  /** The file as it was before the last change, for the format that is shown both. */
  before?: string | undefined;
  /** Other files, whole, most relevant first. */
  files?: readonly ContextFile[] | undefined;
  /** Conventions of the project, for the format that has a place for them. */
  notes?: string | undefined;
  /** For the instruct format: the notes are said again just above the task. */
  remindNotes?: boolean | undefined;
  /** For the instruct format: the prompt says the changes are meant, and are to be carried through the file, not undone. */
  keepChanges?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

/** How a request reaches the model: a format chosen for the request's kind, and the server or provider that runs it. */
export interface SuggestTarget {
  format: CompletionFormat;
  /** The server's address and the sampler fields (`maxTokens`, `temperature`, `extra`, `timeoutMs`); the request's `signal` is added to it. */
  call: ChatOptions;
  /** Whether a fill-in model is asked through `/infill` (the server writes its sentinels) rather than `/completion` (default). */
  infill?: boolean | undefined;
  /** What an instruct format asked for as tool calls goes through: the provider, the model's name and its settings. */
  provider?: { adapter: ProviderAdapter; model: string; settings: Record<string, unknown> } | undefined;
  /** How many characters of the file a fill-in format is given, before the cursor and after it (default 6,000 and 2,000). */
  window?: { before: number; after: number } | undefined;
  /** For the instruct format: whether it is asked for tool calls (the format must have them). */
  asCalls?: boolean | undefined;
}

export interface Suggestion {
  /** Changes to `input.text`, in order of position; none when there is nothing to suggest. */
  edits: TextEdit[];
  /** Why there is nothing, or what was left out, in words, for logs. */
  problems: string[];
  format: string;
  stopType?: string | undefined;
  timings?: Timings | undefined;
  /** What the model wrote, as the format read it (a fill-in's text, an edit's lines, an instruct answer's text, a call's JSON), before the edits were made from it; for logs and the bench. */
  raw?: string | undefined;
  /** For the instruct format: whether the answer had an insertion at the cursor. */
  inserted?: boolean | undefined;
  /** Edits the model proposed that undid a change the person had just made, and that are not in `edits`; for logs and the bench. */
  reverted?: TextEdit[] | undefined;
}

/** The text at the start of `text` that `edit` would leave as it is, and the same at the end: the change as small as it can be made. */
export function minimalEdit(text: string, start: number, end: number, replacement: string): TextEdit | undefined {
  const old = text.slice(start, end);
  let head = 0;
  while (head < old.length && head < replacement.length && old[head] === replacement[head]) head++;
  let tail = 0;
  while (
    tail < old.length - head &&
    tail < replacement.length - head &&
    old[old.length - 1 - tail] === replacement[replacement.length - 1 - tail]
  )
    tail++;
  if (head === old.length && head === replacement.length) return undefined;
  return { start: start + head, end: end - tail, text: replacement.slice(head, replacement.length - tail) };
}

/**
 * Several edits as the one change they make together, for an editor that shows one edit at a time: from the first thing changed to the last, whole
 * lines, with the lines either end that come out the same left out. Edits must not overlap. Undefined when they change nothing.
 */
export function joinEdits(text: string, edits: readonly TextEdit[]): TextEdit | undefined {
  if (edits.length === 0) return undefined;
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const start = sorted[0]?.start ?? 0;
  const end = Math.max(...sorted.map((e) => e.end));
  const body = applyEdits(
    text.slice(start, end),
    sorted.map((e) => ({ ...e, start: e.start - start, end: e.end - start })),
  );
  const m = minimalEdit(text, start, end, body);
  if (m === undefined) return undefined;
  const from = m.start === 0 ? 0 : text.lastIndexOf("\n", m.start - 1) + 1;
  const nl = text.indexOf("\n", m.end);
  const to = nl < 0 ? text.length : nl;
  return { start: from, end: to, text: text.slice(from, m.start) + m.text + text.slice(m.end, to) };
}

/**
 * One edit of whole lines as the separate hunks of lines it changes, for a display that marks them one by one: the lines of the old text and
 * the new are matched (the longest common run of lines), and each stretch between matches is a hunk. Applying all the hunks makes the same text.
 */
export function diffEdits(text: string, edit: TextEdit): TextEdit[] {
  const old = text.slice(edit.start, edit.end).split("\n");
  const now = edit.text.split("\n");
  const starts = [edit.start];
  for (const l of old) starts.push((starts.at(-1) ?? 0) + l.length + 1);
  // starts[i] is where old line i begins; the last entry is one past the edit's end.
  const lineStart = (i: number): number => starts[i] ?? edit.end + 1;
  const lineEnd = (i: number): number => lineStart(i + 1) - 1;
  // A very long rewrite is one hunk: the table below is the product of the two lengths.
  if (old.length * now.length > 4_000_000) return [edit];
  const table: number[][] = Array.from({ length: old.length + 1 }, () => new Array<number>(now.length + 1).fill(0));
  const len = (i: number, j: number): number => table[i]?.[j] ?? 0;
  for (let i = old.length - 1; i >= 0; i--) {
    const row = table[i] ?? [];
    for (let j = now.length - 1; j >= 0; j--) row[j] = old[i] === now[j] ? len(i + 1, j + 1) + 1 : Math.max(len(i + 1, j), len(i, j + 1));
  }
  const hunks: TextEdit[] = [];
  let i = 0;
  let j = 0;
  while (i < old.length || j < now.length) {
    if (i < old.length && j < now.length && old[i] === now[j]) {
      i++;
      j++;
      continue;
    }
    const [i0, j0] = [i, j];
    while ((i < old.length || j < now.length) && !(i < old.length && j < now.length && old[i] === now[j])) {
      if (j >= now.length || (i < old.length && len(i + 1, j) >= len(i, j + 1))) i++;
      else j++;
    }
    const added = now.slice(j0, j);
    if (i === i0) {
      // Lines added: at the start of the line they come before, or after the last line.
      if (i0 < old.length) hunks.push({ start: lineStart(i0), end: lineStart(i0), text: `${added.join("\n")}\n` });
      else hunks.push({ start: lineEnd(old.length - 1), end: lineEnd(old.length - 1), text: `\n${added.join("\n")}` });
    } else if (j === j0) {
      // Lines removed, with the line break that went with them.
      if (i < old.length) hunks.push({ start: lineStart(i0), end: lineStart(i), text: "" });
      else hunks.push({ start: Math.max(edit.start, lineStart(i0) - 1), end: lineEnd(i - 1), text: "" });
    } else hunks.push({ start: lineStart(i0), end: lineEnd(i - 1), text: added.join("\n") });
  }
  return hunks;
}

/** Whole lines before the cursor and after it, at most this many characters each (a line is not cut: the window starts and ends at line breaks). */
export function fimWindow(text: string, cursor: number, w: { before: number; after: number }): { prefix: string; suffix: string } {
  let from = Math.max(0, cursor - w.before);
  if (from > 0) {
    const nl = text.indexOf("\n", from);
    from = nl >= 0 && nl < cursor ? nl + 1 : from;
  }
  let to = Math.min(text.length, cursor + w.after);
  if (to < text.length) {
    const nl = text.lastIndexOf("\n", to);
    to = nl >= cursor ? nl : to;
  }
  return { prefix: text.slice(from, cursor), suffix: text.slice(cursor, to) };
}

const lineOffsets = (text: string): number[] => {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
};

const done = (format: string, edits: TextEdit[], problems: string[], r?: CompletionResult, more: Partial<Suggestion> = {}): Suggestion => ({
  edits,
  problems,
  format,
  ...(r === undefined ? {} : { stopType: r.stopType, timings: r.timings }),
  ...more,
});

/**
 * The suggestion for a request: one request to the model, its answer read and checked, and the result as edits of the text, without any that
 * turn back a change the person just made (`withoutReverts`): those are in `reverted`.
 */
export async function suggest(input: SuggestInput, target: SuggestTarget): Promise<Suggestion> {
  const s = await ask(input, target);
  const mine = (input.changes ?? []).filter((c) => c.path === input.path && c.source !== "rejected");
  if (s.edits.length === 0 || mine.length === 0) return s;
  const { edits, reverted } = withoutReverts(input.text, s.edits, mine);
  if (reverted.length === 0) return s;
  const n = reverted.length;
  return {
    ...s,
    edits,
    reverted,
    problems: [...s.problems, `left out ${n} edit${n === 1 ? "" : "s"} that undo${n === 1 ? "es" : ""} the person's own recent change`],
  };
}

async function ask(input: SuggestInput, target: SuggestTarget): Promise<Suggestion> {
  const call: ChatOptions = { ...target.call, ...(input.signal === undefined ? {} : { signal: input.signal }) };
  const f = target.format;
  switch (f.kind) {
    case "fim": {
      if (input.mode === "rewrite") return done(f.id, [], [`${f.id} cannot rewrite lines: it only completes at the cursor`]);
      const w = fimWindow(input.text, input.cursor, target.window ?? { before: 6000, after: 2000 });
      // A note goes as a comment just above the line being written: nearer the cursor than anywhere else it can be put, and so read.
      const prefix = input.notes === undefined || input.notes === "" ? w.prefix : noteNear(input.notes, w.prefix);
      const req = { path: input.path, repo: input.repo, prefix, suffix: w.suffix, files: input.files };
      const rendered = f.render(req);
      const r = target.infill === true ? await completeInfill(req, call, rendered.stop) : await completeRaw(rendered, call);
      const raw = target.infill === true ? r.text : f.parse(r.text);
      const s = shown(raw, prefix, w.suffix);
      if ("problem" in s) return done(f.id, [], [`nothing to show: ${s.problem}`], r, { raw });
      return done(f.id, [{ start: input.cursor, end: input.cursor, text: s.text }], [], r, { raw });
    }
    case "edit": {
      if (input.mode === "rewrite") return done(f.id, [], [`${f.id} cannot rewrite lines: it rewrites the lines round the cursor`]);
      const history: RecentChange[] = input.mode === "next_edit" ? [...(input.changes ?? [])] : [];
      const req = {
        path: input.path,
        text: input.text,
        before: input.before ?? input.text,
        cursor: input.cursor,
        recentChanges: history,
        files: input.files,
      };
      const rendered = f.render(req);
      const r = await completeRaw(rendered, call);
      const s = f.parse(r.text, rendered);
      const starts = lineOffsets(input.text);
      const start = starts[s.startLine] ?? input.text.length;
      const end = s.endLine >= starts.length ? input.text.length : (starts[s.endLine] ?? input.text.length);
      const body = s.text === "" || s.text.endsWith("\n") || end >= input.text.length ? s.text : `${s.text}\n`;
      const edit = minimalEdit(input.text, start, end, body);
      return edit === undefined
        ? done(f.id, [], ["nothing to show: no change"], r, { raw: s.text })
        : done(f.id, [edit], [], r, { raw: s.text });
    }
    case "instruct":
      return suggestInstruct(f, input, target, call);
    default:
      return f satisfies never;
  }
}

async function suggestInstruct(f: InstructFormat, input: SuggestInput, target: SuggestTarget, call: ChatOptions): Promise<Suggestion> {
  const rendered = f.render({
    path: input.path,
    text: input.text,
    cursor: input.cursor,
    kind: input.mode,
    instruction: input.instruction,
    selection: input.selection,
    notes: input.notes,
    remindNotes: input.remindNotes,
    keepChanges: input.keepChanges,
    files: input.files,
    changes: input.changes,
  });
  let r: CompletionResult;
  let answer;
  let raw: string;
  if (target.asCalls === true) {
    if (f.calls === undefined || target.provider === undefined) {
      throw new Error(`${f.id} cannot be asked for as tool calls${f.calls === undefined ? "" : ": no provider was given"}`);
    }
    const c = await completeCalls(rendered.system, rendered.user, f.calls.tools, {
      ...target.provider,
      timeoutMs: call.timeoutMs,
      signal: call.signal,
    });
    r = c;
    answer = f.calls.answer(c.calls, rendered);
    raw = [
      ...c.calls.map((x) => JSON.stringify(x)),
      ...c.unreadable.map((u) => `unreadable: ${u}`),
      ...(c.text === "" ? [] : [c.text]),
    ].join("\n");
  } else {
    r = await completeChat(
      [
        { role: "system", content: rendered.system },
        { role: "user", content: rendered.user },
      ],
      call,
    );
    answer = f.parse(r.text, rendered);
    raw = r.text;
  }
  const edits = instructEdits(input.text, input.cursor, answer);
  return done(f.id, edits, answer.problems, r, { raw, inserted: answer.insert !== "" });
}

/**
 * A shown insertion after the person has typed on: what is left of it if what they typed is its start, so the ghost text stays and shrinks; undefined
 * when they typed something else, moved away, or the suggestion is not one insertion at the cursor.
 */
export function advanceSuggestion(
  s: Suggestion,
  was: { text: string; cursor: number },
  now: { text: string; cursor: number },
): Suggestion | undefined {
  const [only] = s.edits;
  if (s.edits.length !== 1 || only === undefined || only.start !== was.cursor || only.end !== was.cursor) return undefined;
  const typed = now.text.slice(was.cursor, now.cursor);
  // The text round the typing is as it was: nothing else changed.
  if (
    now.cursor < was.cursor ||
    now.text.slice(0, was.cursor) !== was.text.slice(0, was.cursor) ||
    now.text.slice(now.cursor) !== was.text.slice(was.cursor)
  )
    return undefined;
  if (!only.text.startsWith(typed) || typed.length >= only.text.length) return undefined;
  return { ...s, edits: [{ start: now.cursor, end: now.cursor, text: only.text.slice(typed.length) }] };
}
