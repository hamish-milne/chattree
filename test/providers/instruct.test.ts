import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyInstruct,
  checkInstruct,
  chooseFormat,
  chooseWindow,
  completeChat,
  completionFormat,
  instruct,
  INSTRUCT_KEEP,
  INSTRUCT_SYSTEM,
  instructTools,
  parseInstruct,
  renderInstruct,
  type InstructRequest,
} from "../../providers/completion/index.ts";

const FILE = [
  'import { sumCents } from "./money";',
  "",
  "export function checkout(items, day) {",
  "  const total = sumCents(items);",
  "  const d = parseISO(",
  "  return { total, d };",
  "}",
].join("\n");
const at = (marker: string): number => FILE.indexOf(marker) + marker.length;

describe("the instruct prompt", () => {
  const req: InstructRequest = { path: "src/cart.ts", text: FILE, cursor: at("parseISO("), kind: "complete" };

  test("shows the file numbered, with the cursor in its line, and frames the task", () => {
    const r = renderInstruct(req);
    assert.match(r.user, /<current path="src\/cart\.ts">\n1\|import \{ sumCents \}/);
    assert.match(r.user, /\n5\|  const d = parseISO\(<cursor\/>\n/);
    assert.ok(r.user.endsWith('<task kind="complete"/>'));
    assert.equal(r.cursorLine, 5);
    assert.deepEqual(r.shown, [[1, 7]]);
    assert.match(r.system, /<edit after="N">/);
  });

  test("puts what does not change first: notes, then files, then the log of changes, then the window, then the task", () => {
    const r = renderInstruct({
      ...req,
      notes: "Money is integer cents.",
      remindNotes: true,
      files: [{ path: "src/money.ts", text: "export const toCents = (d) => d * 100;\n" }],
      changes: [
        {
          path: "src/cart.ts",
          start: 4,
          end: 4,
          original: "  const total = sum(items);\n",
          updated: "  const total = sumCents(items);\n",
          source: "user",
        },
      ],
    });
    const order = ["<notes>", '<file path="src/money.ts">', "<changes ", "<current ", "Remember: Money is integer cents.", "<task "].map(
      (x) => r.user.indexOf(x),
    );
    assert.ok(
      order.every((x) => x >= 0),
      JSON.stringify(order),
    );
    assert.deepEqual(
      [...order].sort((a, b) => a - b),
      order,
    );
    assert.match(
      r.user,
      /<changes path="src\/cart\.ts" source="user">\n- 4\| {2}const total = sum\(items\);\n\+ 4\| {2}const total = sumCents\(items\);\n<\/changes>/,
    );
  });

  test("a change that only adds or only removes lines shows the one side, each side in its own numbers", () => {
    const r = renderInstruct({
      ...req,
      changes: [
        { path: "a.ts", start: 3, end: 2, original: "", updated: "x\ny\n" },
        { path: "a.ts", start: 8, end: 9, original: "p\nq\n", updated: "" },
      ],
    });
    assert.match(r.user, /<changes path="a\.ts" source="user">\n\+ 3\|x\n\+ 4\|y\n<\/changes>/);
    assert.match(r.user, /<changes path="a\.ts" source="user">\n- 8\|p\n- 9\|q\n<\/changes>/);
  });

  test("a rewrite names its lines and carries the instruction; a next edit has neither", () => {
    assert.ok(
      renderInstruct({ ...req, kind: "rewrite", selection: { start: 5, end: 6 }, instruction: "return null on error" }).user.endsWith(
        '<task kind="rewrite" lines="5-6">return null on error</task>',
      ),
    );
    assert.ok(renderInstruct({ ...req, kind: "rewrite", selection: { start: 5, end: 5 }, instruction: "x" }).user.includes('lines="5"'));
    assert.ok(renderInstruct({ ...req, kind: "next_edit" }).user.endsWith('<task kind="next_edit"/>'));
  });
});

describe("the window of the file", () => {
  const lines = Array.from({ length: 200 }, (_, i) => (i < 3 ? `import x${i} from "y";` : `line ${i + 1} ${"x".repeat(20)}`));

  test("is the whole file when it fits", () => {
    assert.deepEqual(chooseWindow(lines, 100, 100_000), [[1, 200]]);
  });

  test("is, when it does not fit, the import block and the largest window round the cursor that does", () => {
    const w = chooseWindow(lines, 120, 1500);
    assert.deepEqual(w[0], [1, 3]);
    assert.equal(w.length, 2);
    const [from, to] = w[1] as [number, number];
    assert.ok(from <= 120 && to >= 120 && from > 4);
    const cost = (a: number, b: number): number => lines.slice(a - 1, b).reduce((n, l) => n + l.length + 8, 0);
    assert.ok(cost(1, 3) + cost(from, to) <= 1500);
    assert.ok(cost(1, 3) + cost(from - 1, to + 1) > 1500 || (from === 4 && to === 200), "no larger window fits");
  });

  test("starts at the top, with no gap, when the cursor is near it, and survives a budget smaller than one line", () => {
    const near = chooseWindow(lines, 5, 1500);
    assert.equal(near.length, 1);
    assert.equal(near[0]?.[0], 1);
    assert.deepEqual(chooseWindow(lines, 120, 5), [[120, 120]]);
  });

  test("marks what is left out, and says which lines are shown", () => {
    const text = lines.join("\n");
    const r = renderInstruct({ path: "a.ts", text, cursor: text.indexOf("line 120"), kind: "complete", budgetChars: 1500 });
    assert.match(r.user, /<current path="a\.ts" lines="1-3,\d+-\d+ of 200">/);
    assert.match(r.user, /\n…\n/);
  });
});

describe("the answer", () => {
  test("is an insertion, then edits, with or without a newline between", () => {
    for (const raw of [
      '<insert>day);</insert>\n<edit after="1">import { parseISO } from "date-fns";</edit>',
      '<insert>day);</insert><edit after="1">import { parseISO } from "date-fns";</edit>',
    ]) {
      const a = parseInstruct(raw);
      assert.equal(a.insert, "day);");
      assert.deepEqual(a.edits, [{ kind: "after", line: 1, text: 'import { parseISO } from "date-fns";' }]);
      assert.deepEqual(a.problems, []);
    }
  });

  test("the task is only a framing: the same data goes in for each, and nothing is written for the model", () => {
    const base = { path: "a.ts", text: FILE, cursor: at("parseISO(") };
    const auto = renderInstruct({ ...base, kind: "auto" });
    const complete = renderInstruct({ ...base, kind: "complete" });
    const next = renderInstruct({ ...base, kind: "next_edit" });
    assert.ok(auto.user.endsWith('<task kind="auto"/>'));
    assert.ok(next.user.endsWith('<task kind="next_edit"/>'));
    const head = (u: string): string => u.slice(0, u.lastIndexOf("<task"));
    assert.equal(head(auto.user), head(complete.user));
    assert.equal(head(auto.user), head(next.user));
    assert.equal(auto.system, next.system);
    assert.equal("prefill" in auto, false);
    assert.match(auto.system, /Prefer an <insert> to an <edit>/);
    assert.match(auto.system, /next_edit: .*does not depend on the cursor/);
  });

  test("the answer may be an insertion and edits, edits alone, or nothing", () => {
    const both = parseInstruct('<insert>day);</insert>\n<edit after="1">import x;</edit>');
    assert.equal(both.insert, "day);");
    assert.equal(both.edits.length, 1);
    const only = parseInstruct('\n<edit line="6">  return total;</edit>');
    assert.equal(only.insert, "");
    assert.equal(only.edits.length, 1);
    assert.deepEqual(parseInstruct(""), { insert: "", edits: [], problems: [] });
  });

  test("an insertion repeating what follows the cursor has it cut off", () => {
    const text = "const x = 1;\nconst y = f();\n";
    const r = renderInstruct({ path: "a.ts", text, cursor: text.indexOf(")"), kind: "complete" });
    const a = instruct.parse("<insert>x + 1)</insert>", r);
    assert.equal(a.insert, "x + 1");
  });

  test("an empty insertion is nothing at the cursor; an edit of lines has its newlines around the tag taken off, one each", () => {
    const a = parseInstruct('<insert></insert>\n<edit line="5-6">\n  a();\n  b();\n</edit>');
    assert.equal(a.insert, "");
    assert.deepEqual(a.edits, [{ kind: "replace", start: 5, end: 6, text: "  a();\n  b();" }]);
  });

  test("an insertion keeps its text exactly, blank space and all", () => {
    assert.equal(parseInstruct("<insert>\n  next();\n</insert>").insert, "\n  next();\n");
  });

  test("an answer that was cut short leaves out what is unfinished and says so", () => {
    const unclosed = parseInstruct("<insert>day);");
    assert.equal(unclosed.insert, "");
    assert.match(unclosed.problems.join(), /cut short/);
    const cutEdit = parseInstruct('<insert>day);</insert><edit line="2">x</edit><edit line="4">half');
    assert.equal(cutEdit.edits.length, 1);
    assert.match(cutEdit.problems.join(), /last edit was not closed/);
    const missingClose = parseInstruct('<insert>day);\n<edit line="2">x</edit>');
    assert.equal(missingClose.insert, "day);");
    assert.match(missingClose.problems.join(), /was not closed/);
  });

  test("a code fence round the answer and a backwards range are dealt with", () => {
    const a = parseInstruct('```xml\n<insert>x</insert>\n<edit line="6-5">y</edit>\n```');
    assert.equal(a.insert, "x");
    assert.deepEqual(a.edits, []);
    assert.match(a.problems.join(), /runs backwards/);
  });

  test("blocks that do not fit the file are left out: lines that do not exist, lines not shown, two that meet; an insertion on a line an edit rewrites", () => {
    const small = renderInstruct({
      path: "a.ts",
      text: Array.from({ length: 50 }, (_, i) => `l${i + 1}`).join("\n"),
      cursor: 100,
      kind: "complete",
      budgetChars: 120,
    });
    const [a, b] = small.shown[0] as [number, number];
    assert.ok(b < 50);
    const mk = (edits: Parameters<typeof checkInstruct>[0]["edits"], insert = ""): ReturnType<typeof checkInstruct> =>
      checkInstruct({ insert, edits, problems: [] }, small);
    assert.equal(mk([{ kind: "replace", start: 49, end: 60, text: "x" }]).edits.length, 0, "past the end");
    assert.equal(mk([{ kind: "replace", start: b + 2, end: b + 2, text: "x" }]).edits.length, 0, "not shown");
    assert.equal(mk([{ kind: "after", line: 0, text: "top" }]).edits.length, 1, "the top is always addressable");
    assert.equal(
      mk([
        { kind: "replace", start: a, end: a + 1, text: "x" },
        { kind: "replace", start: a + 1, end: a + 2, text: "y" },
      ]).edits.length,
      1,
      "overlap",
    );
    assert.equal(
      mk([
        { kind: "replace", start: a, end: a + 1, text: "x" },
        { kind: "after", line: a, text: "y" },
      ]).edits.length,
      1,
      "an addition inside a replaced range",
    );
    assert.equal(
      mk([
        { kind: "replace", start: a, end: a, text: "x" },
        { kind: "after", line: a, text: "y" },
      ]).edits.length,
      2,
      "an addition after a replaced line is beside it, not inside",
    );
    const cursorLine = small.cursorLine;
    const both = mk([{ kind: "replace", start: cursorLine, end: cursorLine, text: "x" }], "ins");
    assert.equal(both.edits.length, 1, "an edit of the insertion's line is kept");
    assert.equal(both.insert, "", "and the insertion beside it is left out");
    assert.equal(mk([{ kind: "replace", start: cursorLine, end: cursorLine, text: "x" }], "").edits.length, 1, "fine with no insertion");
  });
});

describe("code that contains the format's own tags", () => {
  test("markup is just text: HTML, JSX and a component named like a tag, in an insertion and in an edit", () => {
    const a = parseInstruct(
      '<insert><EditForm onSave={save} />\n<edit-form name="a"></edit-form>\n<p>x</p></insert>\n<edit line="4"><div className="a">{x}</div></edit>',
    );
    assert.equal(a.insert, '<EditForm onSave={save} />\n<edit-form name="a"></edit-form>\n<p>x</p>');
    assert.deepEqual(a.edits, [{ kind: "replace", start: 4, end: 4, text: '<div className="a">{x}</div>' }]);
    assert.deepEqual(a.problems, []);
  });

  test("a closing tag inside the text does not end the block; only one followed by the next block or by the end does", () => {
    const a = parseInstruct(
      '<insert>const s = "</insert>";</insert>\n<edit line="3">const t = "</edit>";\nfoo();</edit>\n<edit after="9">x</edit>',
    );
    assert.equal(a.insert, 'const s = "</insert>";');
    assert.deepEqual(a.edits, [
      { kind: "replace", start: 3, end: 3, text: 'const t = "</edit>";\nfoo();' },
      { kind: "after", line: 9, text: "x" },
    ]);
  });

  test("with something else after the last block, the first closing tag ends it; no closing tag is a cut-short answer", () => {
    const a = parseInstruct('<edit line="3">x</edit>\n<edit-form></edit-form>');
    assert.deepEqual(a.edits, [{ kind: "replace", start: 3, end: 3, text: "x" }]);
    assert.deepEqual(parseInstruct('<edit line="3">x').edits, []);
    assert.equal(parseInstruct('<edit line="3">x').problems.length, 1);
  });
});

describe("making the answer", () => {
  const text = "a\nb\nc\nd\n";
  const make = (insert: string, edits: Parameters<typeof applyInstruct>[2]["edits"], cursor = 1): string =>
    applyInstruct(text, cursor, { insert, edits, problems: [] });

  test("puts the insertion at the cursor and replaces whole lines", () => {
    assert.equal(make("X", []), "aX\nb\nc\nd\n");
    assert.equal(make("", [{ kind: "replace", start: 2, end: 3, text: "B\nC\nC2" }]), "a\nB\nC\nC2\nd\n");
    assert.equal(make("", [{ kind: "replace", start: 2, end: 2, text: "" }]), "a\n\nc\nd\n");
  });

  test("adds after a line, after line 0 (the top), and after the last line, with or without a newline at the end", () => {
    assert.equal(make("", [{ kind: "after", line: 0, text: "top" }]), "top\na\nb\nc\nd\n");
    assert.equal(make("", [{ kind: "after", line: 2, text: "x" }]), "a\nb\nx\nc\nd\n");
    assert.equal(make("", [{ kind: "after", line: 5, text: "end" }]), "a\nb\nc\nd\nend\n");
    assert.equal(applyInstruct("a\nb", 0, { insert: "", edits: [{ kind: "after", line: 2, text: "z" }], problems: [] }), "a\nb\nz");
    assert.equal(applyInstruct("a\nb", 0, { insert: "", edits: [{ kind: "replace", start: 2, end: 2, text: "B" }], problems: [] }), "a\nB");
  });

  test("all of it is in the numbering of the text as it was, whatever order the blocks come in", () => {
    assert.equal(
      make("X", [
        { kind: "after", line: 0, text: "top" },
        { kind: "replace", start: 3, end: 3, text: "C" },
      ]),
      "top\naX\nb\nC\nd\n",
    );
    assert.equal(
      make("X", [
        { kind: "replace", start: 3, end: 3, text: "C" },
        { kind: "after", line: 0, text: "top" },
      ]),
      "top\naX\nb\nC\nd\n",
    );
  });
});

describe("the chat request", () => {
  test("asks the chat endpoint with the start of the answer as the last message, and takes the start off if it comes back", async () => {
    const seen: Record<string, unknown>[] = [];
    const fake: typeof fetch = (_url, init) => {
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "<insert>x</insert>" }, finish_reason: "stop" }],
            timings: { prompt_n: 10, cache_n: 90, predicted_n: 5 },
          }),
        ),
      );
    };
    const r = await completeChat(
      [
        { role: "user", content: "q" },
        { role: "assistant", content: "<insert>" },
      ],
      { baseUrl: "http://x", fetch: fake, model: "m", maxTokens: 50 },
    );
    assert.equal(r.text, "x</insert>");
    assert.equal(r.stopType, "stop");
    assert.equal(r.timings.cachedTokens, 90);
    const body = seen[0] ?? {};
    assert.equal(body["max_tokens"], 50);
    assert.equal(body["n_predict"], undefined);
    assert.deepEqual(body["chat_template_kwargs"], { enable_thinking: false });
    assert.equal((body["messages"] as unknown[]).length, 2);
  });

  test("leaves out an empty assistant message: it would close the turn and the model would go on from nowhere", async () => {
    const seen: Record<string, unknown>[] = [];
    const fake: typeof fetch = async (_u, init) => {
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
    };
    await completeChat(
      [
        { role: "user", content: "q" },
        { role: "assistant", content: "" },
      ],
      { baseUrl: "http://x", fetch: fake, model: "m" },
    );
    assert.equal(((seen[0]?.["messages"] ?? []) as unknown[]).length, 1);
  });

  test("is a format of its own kind", () => {
    assert.equal(completionFormat("instruct").kind, "instruct");
  });
});

describe("the instruct format asked for as tool calls", () => {
  const req: InstructRequest = { path: "a.ts", text: FILE, cursor: at("parseISO("), kind: "auto" };

  test("is the same request with a system prompt that asks for calls, and carries the three tools", () => {
    const f = completionFormat("instruct-tools");
    assert.equal(f.kind, "instruct");
    const a = renderInstruct(req);
    const b = f.render(req);
    assert.equal(b.user, a.user);
    assert.deepEqual(f.kind === "instruct" ? f.calls?.tools.map((t) => t.name) : [], ["insert", "replace_lines", "add_after"]);
    assert.ok(b.system.startsWith(a.system.slice(0, a.system.indexOf("\n\n"))), "the layout is described as for the blocks");
    assert.ok(!b.system.includes("<insert>") && !b.system.includes("<edit"), "no grammar of ours is taught");
    assert.match(b.system, /Answer ONLY by calling the tools/);
  });

  test("the calls make the answer: an insertion first, replacements with the last line optional, additions, numbers read as numbers", () => {
    const f = completionFormat("instruct-tools");
    if (f.kind !== "instruct" || f.calls === undefined) throw new Error("no calls");
    const rendered = f.render(req);
    const answer = f.calls.answer(
      [
        { name: "insert", args: { text: "day);" } },
        { name: "add_after", args: { line: 1, text: 'import { parseISO } from "date-fns";' } },
        { name: "replace_lines", args: { first: "6", text: "  return { total, d };" } },
        { name: "replace_lines", args: { first: 3, last: 3, text: "export function checkout(items, day) {" } },
      ],
      rendered,
    );
    assert.equal(answer.insert, "day);");
    assert.deepEqual(answer.edits, [
      { kind: "after", line: 1, text: 'import { parseISO } from "date-fns";' },
      { kind: "replace", start: 6, end: 6, text: "  return { total, d };" },
      { kind: "replace", start: 3, end: 3, text: "export function checkout(items, day) {" },
    ]);
    assert.deepEqual(answer.problems, []);
  });

  test("what cannot be used is left out and said: a second insert, a missing text, bad numbers, an unknown tool, lines outside the file", () => {
    const f = completionFormat("instruct-tools");
    if (f.kind !== "instruct" || f.calls === undefined) throw new Error("no calls");
    const answer = f.calls.answer(
      [
        { name: "insert", args: { text: "a" } },
        { name: "insert", args: { text: "b" } },
        { name: "replace_lines", args: { first: 3 } },
        { name: "replace_lines", args: { first: "x", text: "t" } },
        { name: "replace_lines", args: { first: 5, last: 4, text: "t" } },
        { name: "add_after", args: { line: -1, text: "t" } },
        { name: "read", args: { path: "a" } },
        { name: "replace_lines", args: { first: 90, text: "t" } },
      ],
      f.render(req),
    );
    assert.equal(answer.insert, "a");
    assert.deepEqual(answer.edits, []);
    assert.equal(answer.problems.length, 7);
  });

  test("the text the model writes in the blocks of the other format is still understood", () => {
    const answer = instructTools.parse("<insert>day);</insert>", instructTools.render(req));
    assert.equal(answer.insert, "day);");
  });
});

describe("choosing the format from a model's settings", () => {
  test("one format is for every request, two are for the pause and for what the person asked, and a side left out takes the other", () => {
    assert.equal(chooseFormat(undefined, "auto"), undefined);
    assert.equal(chooseFormat("instruct", "next_edit"), "instruct");
    const both = { auto: "instruct", explicit: "instruct-tools" };
    assert.equal(chooseFormat(both, "auto"), "instruct");
    for (const k of ["complete", "next_edit", "rewrite"] as const) assert.equal(chooseFormat(both, k), "instruct-tools");
    assert.equal(chooseFormat({ explicit: "instruct-tools" }, "auto"), "instruct-tools");
    assert.equal(chooseFormat({ auto: "instruct" }, "complete"), "instruct");
  });
});

describe("keeping the person's changes", () => {
  const change = {
    path: "a.ts",
    start: 1,
    end: 1,
    original: "a",
    updated: "b",
  };
  const base = { path: "a.ts", text: "b\n", cursor: 0, kind: "auto" as const };
  test("adds a line to the system prompt only when asked, and only when there are changes", () => {
    assert.equal(renderInstruct({ ...base, changes: [change] }).system, INSTRUCT_SYSTEM);
    assert.equal(renderInstruct({ ...base, keepChanges: true }).system, INSTRUCT_SYSTEM);
    assert.equal(renderInstruct({ ...base, changes: [change], keepChanges: true }).system, INSTRUCT_SYSTEM + INSTRUCT_KEEP);
  });
});
