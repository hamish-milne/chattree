/**
 * The instruct format: a general chat model, not one trained for completion, is shown the project and the file in a fixed layout and answers in a
 * small grammar that covers all the jobs of a code editor at once.
 *
 *   <insert>TEXT</insert>              text to put at the cursor
 *   <edit line="N">TEXT</edit>         replace line N (or lines "N-M") with TEXT
 *   <edit after="N">TEXT</edit>        add TEXT after line N (0: at the top of the file)
 *
 * so a completion, the import it needs, a next edit, and "rewrite this selection as I say" are the same request with a different `kind`, which
 * only frames the task: the same data goes in. The model answers with what it thinks fit, an insertion first if it uses one and then any edits,
 * or nothing at all. Nothing is written for it (a prefill makes a model answer what the prefill says, not what it would have said). The editor
 * can show the insertion as ghost text as soon as `</insert>` arrives; edits are checked against the file before they are offered.
 *
 * The prompt is laid out for a server that keeps the start of the last prompt: what does not change comes first (instructions, notes, other files),
 * then the log of the person's changes, which only grows, and the window of the file last, numbered as the file is now, so a line number in an
 * answer never depends on the model having applied a diff in its head.
 */
import { shown } from "./filters.ts";
import { applyEdits, type ContextFile, type InstructFormat, type RecentChange, type TextEdit } from "./format.ts";

/**
 * What the model is asked for. `auto` (the default, the person has paused): whatever it thinks fit. `complete` (a command): what goes at the cursor.
 * `next_edit` (a command): what else the changes call for, wherever it is, whatever the cursor. `rewrite`: do what the instruction says.
 */
export type InstructKind = "auto" | "complete" | "next_edit" | "rewrite";

/** A change in the person's log: who made it says whether to trust it as a direction. */
export interface InstructChange extends RecentChange {
  /**
   * Who made the change: the person (`user`, the default), a suggestion they took (`assistant`), something outside the editor (`external`:
   * a file changed on disk while it was closed), the person going back to an earlier point in the session (`revert`), or a suggestion they
   * turned down (`rejected`). The prompt calls an assistant's change a "suggestion", as it was measured with, and an external or a revert
   * the person's.
   */
  source?: "user" | "assistant" | "external" | "revert" | "rejected" | undefined;
}

export interface InstructRequest {
  /** The file being edited, and its text now. */
  path: string;
  text: string;
  /** The cursor, as an offset into `text`. */
  cursor: number;
  kind: InstructKind;
  /** For `rewrite`: what the person asked for, and the lines (from 1, inclusive) it is about; no lines means "at the cursor". */
  instruction?: string | undefined;
  selection?: { start: number; end: number } | undefined;
  /** Conventions of the project, and whether to say them once more just above the task, where the model reads them last. */
  notes?: string | undefined;
  remindNotes?: boolean | undefined;
  /** Other files, whole, most relevant first. */
  files?: readonly ContextFile[] | undefined;
  /** The person's changes, oldest first. */
  changes?: readonly InstructChange[] | undefined;
  /** How many characters of the file to show (default 24,000): all of it if it fits, else the largest window round the cursor, with the head. */
  budgetChars?: number | undefined;
}

export interface RenderedInstruct {
  system: string;
  user: string;
  /** The lines shown, as ranges from 1, inclusive, and how many lines the file has. */
  shown: readonly (readonly [number, number])[];
  lineCount: number;
  cursorLine: number;
  /** The text before and after the cursor, for taking off an insertion's end that repeats what is already there. */
  before: string;
  after: string;
}

export type InstructEdit = { kind: "replace"; start: number; end: number; text: string } | { kind: "after"; line: number; text: string };

export interface InstructAnswer {
  insert: string;
  edits: InstructEdit[];
  /** What was left out or went wrong, in words, for logs. */
  problems: string[];
}

const OPEN = "<insert>";
const DEFAULT_BUDGET = 24_000;

export const INSTRUCT_SYSTEM = `You are the editing engine of a code editor. You are shown the project notes, some read-only files, the person's recent changes, and the file being edited, with its lines numbered and the cursor marked <cursor/>. Each line is shown as N| followed at once by the line's own text, so "12|  x = 1;" is line 12, indented by two spaces. The changes are the person's own recent edits and are already in the file shown: "-" lines are what was there before, "+" lines are what is there now. The cursor is where they stopped typing, usually just after the last thing they changed; the line it is in is not unfinished just because the cursor is not at its end.

Answer ONLY with these blocks, with no explanation and no code fences. Give what is useful: at most one <insert>, which comes first, then any number of <edit>s. Prefer an <insert> to an <edit> where text simply goes at the cursor. If nothing is needed, write nothing at all.

<insert>TEXT</insert>          text to put at the cursor.
<edit line="N">TEXT</edit>     replace line N, or lines "N-M", with TEXT.
<edit after="N">TEXT</edit>    add TEXT after line N (0 is the top of the file).

TEXT is exact code with its indentation, without the line numbers. Follow the project notes. Never change a line you were not asked about. Keep the answer short.

The task says what is wanted:
- auto: the person has paused. Suggest what would help them most: if the line at the cursor is unfinished, the rest of it; and any changes elsewhere that their recent changes call for. If neither is needed, nothing.
- complete: write what the person is about to type at the cursor. If it needs something elsewhere in the file (an import, a declaration), add an edit block for it after the insert.
- next_edit: the person's changes may need more changes elsewhere in the file. This does not depend on the cursor: give one edit block for each line that must change, and no insert.
- rewrite: do what the instruction says to the lines named (or insert at the cursor if none).

Examples (the file shown is not the one you will be given):

cursor in "const d = parseISO(<cursor/>" and no import of parseISO:
<insert>day);</insert>
<edit after="1">import { parseISO } from "date-fns";</edit>

after "- 12|  sum(items)" became "+ 12|  sumCents(items)" and line 30 is "30|  return sum(rows);":
<edit line="30">  return sumCents(rows);</edit>

rewrite lines 5-6, instruction "return null on a parse error":
<edit line="5-6">  const d = parse(day) ?? null;
  return { total, d };</edit>`;

// ---- the window ---------------------------------------------------------------------------------------------------

const IMPORT_LINE = /^\s*(import\b|export .* from\b|from\b .* import\b|using\b|#include\b|use\b|package\b|(const|let|var)\b.*\brequire\()/;

/** The lines to show, as sorted ranges from 1 inclusive: the whole file if it fits, else the head with the largest window round the cursor. */
export function chooseWindow(lines: readonly string[], cursorLine: number, budgetChars: number): [number, number][] {
  const n = lines.length;
  const cost = (i: number): number => (lines[i - 1]?.length ?? 0) + 8;
  let total = 0;
  for (let i = 1; i <= n; i++) total += cost(i);
  if (total <= budgetChars) return [[1, n]];

  // The head: the imports at the top of the file, which an added import is placed by.
  let head = 0;
  for (let i = 1; i <= Math.min(n, 60); i++) if (IMPORT_LINE.test(lines[i - 1] ?? "")) head = i;
  let left = budgetChars;
  for (let i = 1; i <= head; i++) left -= cost(i);
  if (left < 0) {
    head = 0;
    left = budgetChars;
  }
  const at = Math.min(Math.max(cursorLine, 1), n);
  let from = at;
  let to = at;
  left -= cost(at);
  // Grow one line each way in turn until nothing more fits (the side that has run out of lines or room stops).
  for (;;) {
    let grew = false;
    if (from > 1 && cost(from - 1) <= left) {
      from--;
      left -= cost(from);
      grew = true;
    }
    if (to < n && cost(to + 1) <= left) {
      to++;
      left -= cost(to);
      grew = true;
    }
    if (!grew) break;
  }
  const ranges: [number, number][] = head > 0 && from > head + 1 ? [[1, head]] : [];
  if (ranges.length === 0 && head > 0) from = 1;
  ranges.push([from, to]);
  return ranges;
}

const lineStarts = (text: string): number[] => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
};

/** The line (from 1) an offset is on. */
function lineOf(starts: readonly number[], offset: number): number {
  let line = 1;
  for (let i = 0; i < starts.length; i++) {
    if ((starts[i] ?? 0) <= offset) line = i + 1;
    else break;
  }
  return line;
}

// ---- the prompt ---------------------------------------------------------------------------------------------------

const sourceWord = (s: InstructChange["source"]): string =>
  s === "assistant" ? "suggestion" : s === "external" || s === "revert" || s === undefined ? "user" : s;

const diffBlock = (c: InstructChange): string => {
  const side = (text: string, mark: string, from: number): string =>
    text === ""
      ? ""
      : text
          .replace(/\n$/, "")
          .split("\n")
          .map((l, i) => `${mark} ${from + i}|${l}\n`)
          .join("");
  return `<changes path="${c.path}" source="${sourceWord(c.source)}">\n${side(c.original, "-", c.start)}${side(c.updated, "+", c.start)}</changes>\n`;
};

export function renderInstruct(req: InstructRequest): RenderedInstruct {
  const lines = req.text.split("\n");
  const starts = lineStarts(req.text);
  const cursorLine = lineOf(starts, req.cursor);
  const windows = chooseWindow(lines, cursorLine, req.budgetChars ?? DEFAULT_BUDGET);

  const body: string[] = [];
  windows.forEach(([from, to], k) => {
    if (k > 0) body.push("…");
    for (let i = from; i <= to; i++) {
      let line = lines[i - 1] ?? "";
      if (i === cursorLine) {
        const col = req.cursor - (starts[i - 1] ?? 0);
        line = `${line.slice(0, col)}<cursor/>${line.slice(col)}`;
      }
      body.push(`${i}|${line}`);
    }
  });
  const whole = windows.length === 1 && windows[0]?.[0] === 1 && windows[0]?.[1] === lines.length;
  const range = whole ? "" : ` lines="${windows.map(([a, b]) => `${a}-${b}`).join(",")} of ${lines.length}"`;

  const parts: string[] = [];
  if (req.notes !== undefined && req.notes !== "") parts.push(`<notes>\n${req.notes}\n</notes>\n`);
  for (const f of req.files ?? []) parts.push(`<file path="${f.path}">\n${f.text.replace(/\n$/, "")}\n</file>\n`);
  for (const c of req.changes ?? []) parts.push(diffBlock(c));
  parts.push(`<current path="${req.path}"${range}>\n${body.join("\n")}\n</current>\n`);
  if (req.remindNotes === true && req.notes !== undefined && req.notes !== "") parts.push(`Remember: ${req.notes.replace(/\n/g, " ")}\n`);
  const sel =
    req.selection === undefined
      ? ""
      : ` lines="${req.selection.start === req.selection.end ? req.selection.start : `${req.selection.start}-${req.selection.end}`}"`;
  parts.push(req.kind === "rewrite" ? `<task kind="rewrite"${sel}>${req.instruction ?? ""}</task>` : `<task kind="${req.kind}"/>`);
  return {
    system: INSTRUCT_SYSTEM,
    user: parts.join(""),
    shown: windows,
    lineCount: lines.length,
    cursorLine,
    before: req.text.slice(0, req.cursor),
    after: req.text.slice(req.cursor),
  };
}

// ---- the answer ---------------------------------------------------------------------------------------------------

const oneNewlineOff = (s: string): string => s.replace(/^\n/, "").replace(/\n$/, "");

/** The start of an edit block: only this exact shape counts, so `<edit-form>` or `<edit>` in the code the model writes is just code. */
const EDIT_OPEN = /<edit\s+(line|after)="(\d+)(?:-(\d+))?"\s*>/g;
const EDIT_START = /<edit\s+(?:line|after)="/;

/**
 * Where the block that starts at `from` ends: the first `</tag>` that is followed by nothing, or by the start of the next edit block. A `</edit>`
 * or `</insert>` inside the text (code about this format, a string, a comment) is followed by more of the text, so it does not end the block.
 * If no closing tag is like that, the first one (the output has something else after the last block), and -1 where there is none.
 */
function blockEnd(text: string, from: number, tag: "insert" | "edit"): number {
  const close = `</${tag}>`;
  for (let at = text.indexOf(close, from); at >= 0; at = text.indexOf(close, at + 1)) {
    const after = text.slice(at + close.length);
    if (/^\s*$/.test(after) || /^\s*<edit\s+(?:line|after)="/.test(after)) return at;
  }
  // None ends the output or meets another block: the model wrote something else after the block, so the first closing tag is the best guess.
  return text.indexOf(close, from);
}

/** What the model wrote as an insertion and edits; nothing here is checked against the file yet. */
export function parseInstruct(output: string): InstructAnswer {
  const problems: string[] = [];
  let text = output.replace(/^```[a-z]*\n/, "").replace(/\n```\s*$/, "");
  text = text.replace(/^\s+/, "");
  let insert = "";
  let rest = text;
  if (text.startsWith(OPEN)) {
    const open = OPEN.length;
    const close = blockEnd(text, open, "insert");
    const firstEdit = text.slice(open).search(EDIT_START);
    if (close >= 0) {
      insert = text.slice(open, close);
      rest = text.slice(close + "</insert>".length);
    } else if (firstEdit >= 0) {
      insert = text.slice(open, open + firstEdit).replace(/\n$/, "");
      problems.push("the insertion was not closed");
      rest = text.slice(open + firstEdit);
    } else {
      problems.push("the insertion was not closed and nothing followed it: left out as probably cut short");
      rest = "";
    }
  }
  const edits: InstructEdit[] = [];
  let at = 0;
  for (;;) {
    EDIT_OPEN.lastIndex = at;
    const m = EDIT_OPEN.exec(rest);
    if (m === null) break;
    const bodyAt = m.index + m[0].length;
    const end = blockEnd(rest, bodyAt, "edit");
    if (end < 0) {
      problems.push("the last edit was not closed: left out as probably cut short");
      break;
    }
    at = end + "</edit>".length;
    const a = Number(m[2]);
    const content = oneNewlineOff(rest.slice(bodyAt, end));
    if (m[1] === "after") edits.push({ kind: "after", line: a, text: content });
    else {
      const b = m[3] === undefined ? a : Number(m[3]);
      if (b < a) problems.push(`edit of lines ${a}-${b} runs backwards`);
      else edits.push({ kind: "replace", start: a, end: b, text: content });
    }
  }
  return { insert, edits, problems };
}

/** The answer's blocks that fit the file: the lines exist and were shown, no two edits meet, and an edit does not touch the line the insertion is in. */
export function checkInstruct(
  answer: InstructAnswer,
  rendered: Pick<RenderedInstruct, "shown" | "lineCount" | "cursorLine">,
): InstructAnswer {
  const problems = [...answer.problems];
  // An edit that rewrites the line the cursor is in has the last word on that line: the insertion beside it is a model completing the end of
  // a changed word (`let funds<cursor/>` becoming `; history.push`) and is left out.
  const rewritesCursorLine = answer.edits.some(
    (e) => e.kind === "replace" && e.start <= rendered.cursorLine && rendered.cursorLine <= e.end,
  );
  const insert = rewritesCursorLine && answer.insert !== "" ? "" : answer.insert;
  if (insert !== answer.insert) problems.push("the insertion was left out: an edit rewrites its line");
  const isShown = (n: number): boolean => rendered.shown.some(([a, b]) => n >= a && n <= b);
  const kept: InstructEdit[] = [];
  const taken: [number, number][] = [];
  for (const e of answer.edits) {
    const [a, b] = e.kind === "replace" ? [e.start, e.end] : [e.line, e.line];
    const label = e.kind === "replace" ? `lines ${a}-${b}` : `after ${a}`;
    const lines = e.kind === "replace" ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : e.line === 0 ? [] : [e.line];
    if (e.kind === "replace" && (a < 1 || b > rendered.lineCount)) problems.push(`edit of ${label} is outside the file`);
    else if (e.kind === "after" && e.line > rendered.lineCount) problems.push(`edit ${label} is outside the file`);
    else if (!lines.every(isShown)) problems.push(`edit of ${label} is outside what was shown`);
    else {
      // Two replacements may not share a line; an addition may sit beside anything but inside a replaced range.
      const span: [number, number] = e.kind === "replace" ? [a, b] : [a + 0.5, a + 0.5];
      if (taken.some(([x, y]) => span[0] <= y && x <= span[1])) problems.push(`edit of ${label} overlaps another`);
      else {
        taken.push(span);
        kept.push(e);
      }
    }
  }
  return { insert, edits: kept, problems };
}

/**
 * The answer as edits of `text`, in order of position, in the numbering of `text` as it was: the insertion at the cursor and each edit. Where an
 * edit and the insertion meet at one position the edit comes first.
 */
export function instructEdits(text: string, cursor: number, answer: InstructAnswer): TextEdit[] {
  const starts = lineStarts(text);
  const count = starts.length;
  const lineStart = (n: number): number => (n > count ? text.length : (starts[n - 1] ?? text.length));
  const ops: (TextEdit & { order: number })[] = [];
  if (answer.insert !== "") ops.push({ start: cursor, end: cursor, text: answer.insert, order: 1 });
  for (const e of answer.edits) {
    if (e.kind === "replace") {
      const start = lineStart(e.start);
      const endsWithNewline = e.end < count;
      const end = endsWithNewline ? lineStart(e.end + 1) : text.length;
      ops.push({ start, end, text: endsWithNewline ? `${e.text}\n` : e.text, order: 0 });
    } else if (e.line >= count) {
      // After the last line, which may or may not end in a newline (an empty last line is the end of the newline before it).
      const lastEmpty = text.endsWith("\n");
      ops.push({ start: text.length, end: text.length, text: lastEmpty ? `${e.text}\n` : `\n${e.text}`, order: 0 });
    } else ops.push({ start: lineStart(e.line + 1), end: lineStart(e.line + 1), text: `${e.text}\n`, order: 0 });
  }
  ops.sort((a, b) => a.start - b.start || a.order - b.order);
  return ops.map(({ start, end, text: t }) => ({ start, end, text: t }));
}

/** The text with the answer made. */
export const applyInstruct = (text: string, cursor: number, answer: InstructAnswer): string =>
  applyEdits(text, instructEdits(text, cursor, answer));

/**
 * An answer, read from the text or from tool calls, checked against the file and cut as the other formats are cut: what repeats the text after
 * the cursor (the `;` that is already there), an insert that is nothing.
 */
export function finishInstruct(given: InstructAnswer, rendered: RenderedInstruct): InstructAnswer {
  const answer = checkInstruct(given, rendered);
  if (answer.insert === "") return answer;
  const f = shown(answer.insert, rendered.before, rendered.after);
  return { ...answer, insert: "text" in f ? f.text : "" };
}

export const instruct: InstructFormat = {
  kind: "instruct",
  id: "instruct",
  multiFile: true,
  render: renderInstruct,
  parse: (output, rendered) => finishInstruct(parseInstruct(output), rendered),
};
