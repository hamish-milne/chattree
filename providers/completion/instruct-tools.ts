/**
 * The instruct format asked for as tool calls. The request is the same as the instruct format's (the same notes, files, log of changes, numbered
 * window and task), but the model is given three tools and answers by calling them, in whatever syntax its dialect writes calls in (or its server's
 * template, for a model with no dialect): so a model trained to call tools is asked in the way it was trained, and there is no grammar of ours to
 * teach it. The calls are the same job as the blocks: `insert` is `<insert>`, `replace_lines` and `add_after` are the two forms of `<edit>`.
 */
import type { ToolDefinition } from "../../transcript/definitions.ts";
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
  for (const c of calls) {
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

export const instructTools: InstructFormat = {
  kind: "instruct",
  id: "instruct-tools",
  multiFile: true,
  render: (req) => ({ ...renderInstruct(req), system: INSTRUCT_TOOLS_SYSTEM }),
  // A model that writes the blocks of the other format instead of calling a tool is still understood.
  parse: (output, rendered) => finishInstruct(parseInstruct(output), rendered),
  calls: { tools: INSTRUCT_TOOLS, answer: (calls, rendered) => finishInstruct(answerFromCalls(calls), rendered) },
};
