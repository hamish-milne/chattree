/**
 * Completion formats: how a request to complete code at a cursor (or to predict the next edit) becomes one raw prompt for a model that
 * was trained for it, and how the text it writes comes back. A format is a declaration, like a dialect family (`providers/dialect.ts`),
 * and not a dialect: there is no conversation, no tools and no reasoning, one request has one answer, and the whole round trip has
 * a budget of a few hundred milliseconds. The prompt goes to a server's `/completion` (`client.ts`).
 *
 * Two kinds. `fim`: fill in the middle: the text before and after the cursor, in the model's own sentinels, and the model writes what
 * goes between. `edit`: the model is shown a window of the file and the person's recent edits and writes the window again.
 */

import type { ToolDefinition } from "../../transcript/definitions.ts";

/** A file given as context: where it is in the project, and its text. */
export interface ContextFile {
  path: string;
  text: string;
}

/** A change to the text of a file, as offsets into the text it is made to; `start` equal to `end` is an insertion. */
export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/**
 * The text with the edits made. They are in order of position and do not overlap; edits at one position are in the order their texts come in
 * the result.
 */
export function applyEdits(text: string, edits: readonly TextEdit[]): string {
  let out = "";
  let at = 0;
  for (const e of edits) {
    const start = Math.max(e.start, at);
    out += text.slice(at, start) + e.text;
    at = Math.max(at, e.end);
  }
  return out + text.slice(at);
}

export interface FimRequest {
  /** The file being completed, as a path from the project's root. */
  path: string;
  /** The project's name, for formats that name the repository. */
  repo?: string | undefined;
  /** Everything before the cursor, and everything after it (the formats do not trim; the caller chooses the window). */
  prefix: string;
  suffix: string;
  /** Other files, most relevant first. A format with no place for them ignores them (`FimFormat.files`). */
  files?: readonly ContextFile[] | undefined;
}

export interface RenderedCompletion {
  prompt: string;
  /** Strings that end generation, besides the model's own end token. */
  stop: string[];
}

export interface FimFormat {
  kind: "fim";
  id: string;
  /** Whether the format has a place for other files. */
  files: boolean;
  /** The sentinel tokens it writes, as text: each should be one token in the model's vocabulary (the bench checks with `/tokenize`). */
  tokens: readonly string[];
  render(req: FimRequest): RenderedCompletion;
  /** The text to insert, from what the model wrote: cut at the first sentinel if the server let one through. */
  parse(output: string): string;
}

/** One edit the person made, as the next-edit models are shown it. Lines are numbered from 1 and the range is inclusive. */
export interface RecentChange {
  path: string;
  start: number;
  end: number;
  original: string;
  updated: string;
}

export interface EditRequest {
  path: string;
  /** The whole file as it is now. */
  text: string;
  /** The whole file as it was before the last edit, for a format that is shown both (the 1.5B Sweep). */
  before?: string | undefined;
  /** The cursor, as an offset into `text`. */
  cursor: number;
  /** The person's recent edits, oldest first. */
  recentChanges?: readonly RecentChange[] | undefined;
  /** Chunks from other files that look related, and whole files for context. */
  retrieval?: readonly ContextFile[] | undefined;
  files?: readonly ContextFile[] | undefined;
  /** Lines of the block to rewrite above and below the cursor's line (default 10 each). */
  linesBefore?: number | undefined;
  linesAfter?: number | undefined;
  /** The last edit was an insertion above the cursor: let the model rewrite the lines between it and the cursor. */
  changesAboveCursor?: boolean | undefined;
}

/** The lines the model rewrote: `[startLine, endLine)`, 0-based, and what to put there. */
export interface EditSuggestion {
  startLine: number;
  endLine: number;
  text: string;
}

/** What an edit format wrote: the prompt, the lines it lets the model rewrite, and what `parse` needs to read the answer. */
export type RenderedEdit = RenderedCompletion & {
  block: { startLine: number; endLine: number };
  prefill: string;
  /** For a format whose answer names where it starts and ends by numbered markers: the line each marker is at. */
  markers?: readonly number[] | undefined;
};

export interface EditFormat {
  kind: "edit";
  id: string;
  tokens: readonly string[];
  render(req: EditRequest): RenderedEdit;
  parse(output: string, rendered: RenderedEdit): EditSuggestion;
  /**
   * Whether the format can be shown the changes to more than one file, each with its path (an edit session of several files). Declared where the
   * prompt writes the path of every change and is not known to read them against the file being edited; no format has been measured on it yet.
   */
  multiFile?: boolean | undefined;
}

/**
 * A chat model given the project in a fixed layout, answering in blocks (`instruct.ts`). It goes through the chat endpoint, with the start of
 * the answer written for it, and covers every job of the other two kinds: completion, next edit, and both together.
 */
export interface InstructFormat {
  kind: "instruct";
  id: string;
  render(req: InstructRequest): RenderedInstruct;
  /**
   * Whether the format can be shown the changes to more than one file, each with its path (an edit session of several files). Declared where the
   * prompt writes the path of every change and is not known to read them against the file being edited; no format has been measured on it yet.
   */
  multiFile?: boolean | undefined;
  /** The answer, checked against the file: blocks that do not fit it are left out. */
  parse(output: string, rendered: RenderedInstruct): InstructAnswer;
  /**
   * The same job asked for as tool calls, in whatever syntax the model's dialect (or the server's template) uses for them: the request carries
   * these tools, and the calls the model makes are the answer. The text it writes is not read.
   */
  calls?: {
    tools: readonly ToolDefinition[];
    answer(calls: readonly { name: string; args: Record<string, unknown> }[], rendered: RenderedInstruct): InstructAnswer;
  };
}

export type CompletionFormat = FimFormat | EditFormat | InstructFormat;

/** The text up to the first of `markers`, if any is in it. */
export function cutAtMarker(text: string, markers: readonly string[]): string {
  let end = text.length;
  for (const m of markers) {
    const i = text.indexOf(m);
    if (i >= 0 && i < end) end = i;
  }
  return text.slice(0, end);
}

export interface FimShape {
  id: string;
  /** The sentinels. */
  prefix: string;
  suffix: string;
  middle: string;
  /** The order the prompt has them in: prefix first (`psm`) or suffix first (`spm`). */
  order: "psm" | "spm";
  /** Other tokens the format writes, and what ends the answer besides the model's end token. */
  extraTokens?: readonly string[];
  stop?: readonly string[];
  /** How other files are written before the file being completed, if the format has a place for them. */
  files?: {
    /** Written once first, naming the repository. */
    repo?: (name: string) => string;
    /** One file: written before its text (the text and a newline follow) and between files. */
    header: (path: string) => string;
    /** The header of the file being completed: written just before the sentinels. */
    target: (path: string) => string;
    /** Name the file being completed even when there are no other files (default: only then, so one file is the plain format). */
    nameAlone?: boolean;
  };
}

/** A fill-in-the-middle format from its shape: the prompt is the files, then the target file's header, then the sentinels. */
export function defineFim(s: FimShape): FimFormat {
  const tokens = [s.prefix, s.suffix, s.middle, ...(s.extraTokens ?? [])];
  return {
    kind: "fim",
    id: s.id,
    files: s.files !== undefined,
    tokens,
    render(req) {
      let head = "";
      const f = s.files;
      const others = f === undefined ? [] : (req.files ?? []);
      if (f !== undefined && (others.length > 0 || f.nameAlone === true)) {
        if (f.repo !== undefined && req.repo !== undefined) head += f.repo(req.repo);
        for (const file of others) head += `${f.header(file.path)}${file.text.endsWith("\n") ? file.text : `${file.text}\n`}`;
        head += f.target(req.path);
      }
      const body =
        s.order === "psm"
          ? `${s.prefix}${req.prefix}${s.suffix}${req.suffix}${s.middle}`
          : `${s.suffix}${req.suffix}${s.prefix}${req.prefix}${s.middle}`;
      return { prompt: head + body, stop: [...(s.stop ?? [])] };
    },
    parse: (output) => cutAtMarker(output, tokens),
  };
}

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
