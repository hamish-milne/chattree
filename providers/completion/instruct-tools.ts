/**
 * The instruct format asked for as tool calls. The request is the same as the instruct format's (the same notes, files, log of changes, numbered
 * window and task), but the model is given three tools and answers by calling them, in whatever syntax its dialect writes calls in (or its server's
 * template, for a model with no dialect): so a model trained to call tools is asked in the way it was trained, and there is no grammar of ours to
 * teach it. The calls are the same job as the blocks: `insert` is `<insert>`, `replace_lines` and `add_after` are the two forms of `<edit>`.
 */
import type { ToolDefinition } from "../../harness/definitions.ts";
import type { InstructFormat } from "./format.ts";
import { finishInstruct, INSTRUCT_SYSTEM, parseInstruct, renderInstruct, type InstructAnswer, type InstructEdit } from "./instruct.ts";

const INSERT: ToolDefinition = {
  name: "insert",
  description: "Put text at the cursor. At most once, and first.",
  input_schema: {
    type: "object",
    properties: { text: { type: "string", description: "The exact code to put at the cursor, with its indentation." } },
    required: ["text"],
  },
};

export const INSTRUCT_TOOLS: readonly ToolDefinition[] = [
  INSERT,
  {
    name: "replace_lines",
    description: "Replace one line, or a run of lines, with new text.",
    input_schema: {
      type: "object",
      properties: {
        first: { type: "integer", description: "The first line to replace." },
        last: { type: "integer", description: "The last line to replace. Leave it out to replace only the first." },
        text: { type: "string", description: "The exact code that takes their place, with its indentation and no line numbers." },
      },
      required: ["first", "text"],
    },
  },
  {
    name: "add_after",
    description: "Add text after a line.",
    input_schema: {
      type: "object",
      properties: {
        line: { type: "integer", description: "The line to add after; 0 is the top of the file." },
        text: { type: "string", description: "The exact code to add, with its indentation and no line numbers." },
      },
      required: ["line", "text"],
    },
  },
];

// The first paragraph of the instruct prompt describes the layout and is the same here; the rest says how to answer.
const INTRO = INSTRUCT_SYSTEM.slice(0, INSTRUCT_SYSTEM.indexOf("\n\n"));

export const INSTRUCT_TOOLS_SYSTEM = `${INTRO}

Answer ONLY by calling the tools, with no other text. Give what is useful: at most one insert call, which comes first, then any number of replace_lines and add_after calls, all in the same turn. Prefer insert to replace_lines where text simply goes at the cursor. If nothing is needed, call no tool at all.

The text of a call is exact code with its indentation, without the line numbers. Follow the project notes. Never change a line you were not asked about. Keep the answer short.

The task says what is wanted:
- auto: the person has paused. Suggest what would help them most: if the line at the cursor is unfinished, the rest of it; and any changes elsewhere that their recent changes call for. If neither is needed, no call.
- complete: write what the person is about to type at the cursor. If it needs something elsewhere in the file (an import, a declaration), add an add_after call for it after the insert.
- next_edit: the person's changes may need more changes elsewhere in the file. This does not depend on the cursor: make one replace_lines call for each line that must change, and no insert.
- rewrite: do what the instruction says to the lines named (or insert at the cursor if none).

Examples (the file shown is not the one you will be given):

cursor in "const d = parseISO(<cursor/>" and no import of parseISO: insert "day);", then add_after line 1 with the text 'import { parseISO } from "date-fns";'.

after "- 12|  sum(items)" became "+ 12|  sumCents(items)" and line 30 is "30|  return sum(rows);": replace_lines first 30 with the text "  return sumCents(rows);".

rewrite lines 5-6, instruction "return null on a parse error": replace_lines first 5, last 6, with the two lines "  const d = parse(day) ?? null;" and "  return { total, d };".`;

/** A list a model wrote as a list or, where the dialect leaves a structured argument as the text it was written in, as JSON. */
const listOf = (v: unknown): unknown[] | undefined => {
  if (Array.isArray(v)) return [...(v as unknown[])];
  if (typeof v !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : {};

/** `7`, `"7"` or `"5-7"`: the first and last line of a run. */
const runOf = (v: unknown): [number, number] | undefined => {
  const m = typeof v === "string" ? /^\s*(\d+)\s*(?:[-–]\s*(\d+)\s*)?$/.exec(v) : undefined;
  if (m !== null && m !== undefined) return [Number(m[1]), Number(m[2] ?? m[1])];
  const n = whole(v);
  return n === undefined ? undefined : [n, n];
};

const whole = (v: unknown): number | undefined => {
  const n = typeof v === "string" && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : undefined;
};

/** The answer the calls make; what is not a call of ours, or is missing an argument, is left out and said. */
export function answerFromCalls(calls: readonly { name: string; args: Record<string, unknown> }[]): InstructAnswer {
  const problems: string[] = [];
  let insert = "";
  let inserted = false;
  const edits: InstructEdit[] = [];
  const replace = (run: [number, number] | undefined, text: unknown, what: string): void => {
    if (typeof text !== "string") problems.push(`${what} has no text`);
    else if (run === undefined) problems.push(`${what} has no usable line numbers`);
    else if (run[1] < run[0]) problems.push(`${what} of lines ${run[0]}-${run[1]} runs backwards`);
    else edits.push({ kind: "replace", start: run[0], end: run[1], text });
  };
  const add = (line: unknown, text: unknown, what: string): void => {
    const n = whole(line);
    if (typeof text !== "string") problems.push(`${what} has no text`);
    else if (n === undefined) problems.push(`${what} has no usable line number`);
    else edits.push({ kind: "after", line: n, text });
  };
  for (const c of calls) {
    if (c.name === "edit") {
      const replaced = c.args["replace"] === undefined ? [] : listOf(c.args["replace"]);
      const added = c.args["add"] === undefined ? [] : listOf(c.args["add"]);
      if (replaced === undefined) problems.push("edit has a replace that is not a list");
      if (added === undefined) problems.push("edit has an add that is not a list");
      for (const r of replaced ?? []) {
        const o = record(r);
        replace(runOf(o["lines"] ?? o["line"]), o["text"], "a replacement");
      }
      for (const a of added ?? []) {
        const o = record(a);
        add(o["after"] ?? o["line"], o["text"], "an addition");
      }
      continue;
    }
    const text = c.args["text"];
    if (typeof text !== "string") {
      problems.push(`${c.name} has no text`);
      continue;
    }
    if (c.name === "insert") {
      if (inserted) problems.push("a second insert was left out");
      else {
        insert = text;
        inserted = true;
      }
    } else if (c.name === "replace_lines") {
      const first = whole(c.args["first"]);
      const last = c.args["last"] === undefined || c.args["last"] === null ? first : whole(c.args["last"]);
      if (first === undefined || last === undefined) problems.push("replace_lines has no usable line numbers");
      else if (last < first) problems.push(`replace_lines of lines ${first}-${last} runs backwards`);
      else edits.push({ kind: "replace", start: first, end: last, text });
    } else if (c.name === "add_after") {
      const line = whole(c.args["line"]);
      if (line === undefined) problems.push("add_after has no usable line number");
      else edits.push({ kind: "after", line, text });
    } else problems.push(`${c.name} is not a tool of this format`);
  }
  return { insert, edits, problems };
}

// ---- the terse form --------------------------------------------------------------------------------------------------------

/**
 * The same job with one call for all the changes. A call costs the model its dialect's wrapping (for the XML dialects a dozen tokens or more
 * before and after each argument), and an edit task wants several changes, so asking for them as lists in one call takes a third of the
 * tokens of one call each.
 */
export const INSTRUCT_TERSE_TOOLS: readonly ToolDefinition[] = [
  INSERT,
  {
    name: "edit",
    description: "Change lines of the file: replace lines with new text, and add text after lines. One call for all the changes.",
    input_schema: {
      type: "object",
      properties: {
        replace: {
          type: "array",
          description: "Replacements.",
          items: {
            type: "object",
            properties: {
              lines: { type: "string", description: 'The line to replace, "6", or a run of lines, "5-7".' },
              text: { type: "string", description: "The exact code that takes their place, with its indentation and no line numbers." },
            },
            required: ["lines", "text"],
          },
        },
        add: {
          type: "array",
          description: "Additions.",
          items: {
            type: "object",
            properties: {
              after: { type: "integer", description: "The line to add after; 0 is the top of the file." },
              text: { type: "string", description: "The exact code to add, with its indentation and no line numbers." },
            },
            required: ["after", "text"],
          },
        },
      },
    },
  },
];

export const INSTRUCT_TERSE_SYSTEM = `${INTRO}

Answer ONLY by calling the tools, with no other text. Give what is useful: at most one insert call, which comes first, and one edit call that holds all the other changes (every replacement and every addition in the one call). Prefer insert to a replacement where text simply goes at the cursor. If nothing is needed, call no tool at all.

The text of a change is exact code with its indentation, without the line numbers. Follow the project notes. Never change a line you were not asked about. Keep the answer short.

The task says what is wanted:
- auto: the person has paused. Suggest what would help them most: if the line at the cursor is unfinished, the rest of it; and any changes elsewhere that their recent changes call for. If neither is needed, no call.
- complete: write what the person is about to type at the cursor. If it needs something elsewhere in the file (an import, a declaration), add it after the right line in the edit call.
- next_edit: the person's changes may need more changes elsewhere in the file. This does not depend on the cursor: one replacement in the edit call for each line that must change, and no insert.
- rewrite: do what the instruction says to the lines named (or insert at the cursor if none).

Examples (the file shown is not the one you will be given):

cursor in "const d = parseISO(<cursor/>" and no import of parseISO: insert "day);", and an edit with one addition, after line 1, of 'import { parseISO } from "date-fns";'.

after "- 12|  sum(items)" became "+ 12|  sumCents(items)" and lines 30 and 41 are "30|  return sum(rows);" and "41|  const total = sum(all);": one edit with two replacements, of "30" by "  return sumCents(rows);" and of "41" by "  const total = sumCents(all);".

rewrite lines 5-6, instruction "return null on a parse error": one edit with one replacement, of "5-6" by the two lines "  const d = parse(day) ?? null;" and "  return { total, d };".`;

export const instructToolsTerse: InstructFormat = {
  kind: "instruct",
  id: "instruct-tools-terse",
  render: (req) => ({ ...renderInstruct(req), system: INSTRUCT_TERSE_SYSTEM }),
  parse: (output, rendered) => finishInstruct(parseInstruct(output), rendered),
  calls: { tools: INSTRUCT_TERSE_TOOLS, answer: (calls, rendered) => finishInstruct(answerFromCalls(calls), rendered) },
};

export const instructTools: InstructFormat = {
  kind: "instruct",
  id: "instruct-tools",
  render: (req) => ({ ...renderInstruct(req), system: INSTRUCT_TOOLS_SYSTEM }),
  // A model that writes the blocks of the other format instead of calling a tool is still understood.
  parse: (output, rendered) => finishInstruct(parseInstruct(output), rendered),
  calls: { tools: INSTRUCT_TOOLS, answer: (calls, rendered) => finishInstruct(answerFromCalls(calls), rendered) },
};
