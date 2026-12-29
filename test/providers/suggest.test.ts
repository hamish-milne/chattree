import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyEdits,
  completionFormat,
  fimWindow,
  diffEdits,
  joinEdits,
  minimalEdit,
  suggest,
  type SuggestInput,
  type SuggestTarget,
} from "../../providers/completion/index.ts";

/** A llama-server that answers every request with `reply` (a completion's text, or a chat message) and keeps what it was asked. */
function server(reply: string): { fetch: typeof fetch; asked: { path: string; body: Record<string, unknown> }[] } {
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  const fake: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    asked.push({ path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const body = path.includes("chat")
      ? { choices: [{ message: { content: reply }, finish_reason: "stop" }] }
      : { content: reply, stop_type: "eos", timings: { prompt_n: 10, predicted_n: 3 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fake, asked };
}

const target = (format: string, s: ReturnType<typeof server>, more: Partial<SuggestTarget> = {}): SuggestTarget => ({
  format: completionFormat(format),
  call: { baseUrl: "http://x", fetch: s.fetch, model: "m" },
  ...more,
});

const at = (text: string, mode: SuggestInput["mode"] = "auto"): SuggestInput => {
  const cursor = text.indexOf("|");
  return { mode, path: "a.js", text: text.replace("|", ""), cursor };
};

describe("the smallest change", () => {
  test("leaves out what the replacement keeps at the start and the end, and says nothing when nothing changes", () => {
    const text = "const a = 1;\nconst b = 2;\n";
    assert.deepEqual(minimalEdit(text, 0, text.length, "const a = 1;\nconst b = 3;\n"), { start: 23, end: 24, text: "3" });
    assert.deepEqual(minimalEdit(text, 0, 13, "const a = 1;\nconst c = 9;\n"), { start: 13, end: 13, text: "const c = 9;\n" });
    assert.equal(minimalEdit(text, 0, text.length, text), undefined);
  });

  test("applyEdits makes edits in order of position, those at one position in the order they are written", () => {
    assert.equal(
      applyEdits("abcdef", [
        { start: 1, end: 2, text: "X" },
        { start: 4, end: 4, text: "Y" },
        { start: 4, end: 4, text: "Z" },
      ]),
      "aXcdYZef",
    );
  });
});

describe("the window of a fill-in request", () => {
  test("is the whole file when it fits, and otherwise whole lines either side of the cursor", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
    const cursor = lines.indexOf("line 50");
    assert.deepEqual(fimWindow("ab|cd", 3, { before: 100, after: 100 }), { prefix: "ab|", suffix: "cd" });
    const w = fimWindow(lines, cursor, { before: 40, after: 40 });
    assert.ok(w.prefix.startsWith("line ") && !w.prefix.startsWith("ine"), w.prefix);
    assert.ok(!w.suffix.endsWith("lin"), w.suffix);
    assert.ok(w.prefix.length <= 40 && w.suffix.length <= 40);
  });
});

describe("a suggestion from a fill-in model", () => {
  test("is an insertion at the cursor, with the end that repeats the text after it cut off", async () => {
    const s = server("1, 2)");
    const input = at("const x = f(|);\nnext();\n");
    const out = await suggest(input, target("qwen2.5-coder", s));
    assert.equal(s.asked[0]?.path, "/completion");
    assert.deepEqual(out.edits, [{ start: input.cursor, end: input.cursor, text: "1, 2" }]);
    assert.equal(applyEdits(input.text, out.edits), "const x = f(1, 2);\nnext();\n");
    assert.equal(out.stopType, "eos");
    assert.equal(out.timings?.promptTokens, 10);
  });

  test("has no edit, and says why, when the answer is nothing or is what is already there", async () => {
    const empty = await suggest(at("const x = |;"), target("qwen2.5-coder", server("")));
    assert.deepEqual(empty.edits, []);
    assert.match(empty.problems.join(), /empty/);
    const same = await suggest(at("const x = |foo();"), target("qwen2.5-coder", server("foo();")));
    assert.deepEqual(same.edits, []);
    assert.match(same.problems.join(), /empty|no change/);
  });

  test("puts the notes in the prompt as a comment on the line above, and the edit is still in the numbers of the person's file", async () => {
    const s = server("1");
    const input = { ...at("function f() {\n  return |;\n}\n"), notes: "Money is in cents." };
    const out = await suggest(input, target("qwen2.5-coder", s));
    assert.match(String(s.asked[0]?.body["prompt"]), /\/\/ Money is in cents\.\n {2}return /);
    assert.deepEqual(out.edits, [{ start: input.cursor, end: input.cursor, text: "1" }]);
  });

  test("does not send what is far from the cursor, and cannot rewrite", async () => {
    const s = server("x");
    const long = `${"a\n".repeat(20_000)}b = |\n${"c\n".repeat(20_000)}`;
    await suggest(at(long), target("qwen2.5-coder", s, { window: { before: 100, after: 50 } }));
    assert.ok(String(s.asked[0]?.body["prompt"]).length < 600);
    const r = await suggest(at("x = |", "rewrite"), target("qwen2.5-coder", s));
    assert.deepEqual(r.edits, []);
    assert.equal(s.asked.length, 1);
  });

  test("can be asked through /infill", async () => {
    const s = server("1");
    await suggest(at("x = |;"), target("qwen2.5-coder", s, { infill: true }));
    assert.equal(s.asked[0]?.path, "/infill");
  });
});

describe("a suggestion from a next-edit model", () => {
  test("is the lines it rewrote as the smallest edit of the file", async () => {
    const input = at("const a = 1;\nconst b = |2;\nconst c = 3;\n", "next_edit");
    const s = server("\nconst a = 1;\nconst b = 20;\nconst c = 3;\n");
    const out = await suggest(input, target("sweep-next-edit-1.5b", s));
    assert.equal(applyEdits(input.text, out.edits), "const a = 1;\nconst b = 20;\nconst c = 3;\n");
    assert.equal(out.edits.length, 1);
    assert.equal(out.edits[0]?.text, "0");
  });

  test("is shown the person's recent changes for a next edit and not for a completion", async () => {
    const changes = [{ path: "a.js", start: 1, end: 1, original: "const a = 1;", updated: "const a = 2;" }];
    const asked = async (mode: SuggestInput["mode"]): Promise<string> => {
      const s = server("\nx\n");
      await suggest({ ...at("const a = 2;\n|", mode), changes }, target("sweep-next-edit-1.5b", s));
      return String(s.asked[0]?.body["prompt"]);
    };
    assert.match(await asked("next_edit"), /original:\nconst a = 1;\nupdated:\nconst a = 2;/);
    assert.doesNotMatch(await asked("complete"), /original:\nconst a = 1;/);
  });

  test("has no edit when the model gives the file back as it was", async () => {
    const input = at("const a = 1;\n|", "complete");
    const out = await suggest(input, target("sweep-next-edit-1.5b", server("\nconst a = 1;\n")));
    assert.deepEqual(out.edits, []);
    assert.match(out.problems.join(), /no change/);
  });
});

describe("a suggestion from an instruct model", () => {
  test("is the insertion and the edits of the answer, in the numbers of the file as it was", async () => {
    const input = at("function f(x) {\n  return |;\n}\n", "complete");
    const s = server('<insert>x * 2</insert>\n<edit after="0">"use strict";</edit>');
    const out = await suggest(input, target("instruct", s));
    assert.equal(s.asked[0]?.path, "/v1/chat/completions");
    assert.equal(applyEdits(input.text, out.edits), '"use strict";\nfunction f(x) {\n  return x * 2;\n}\n');
  });

  test("as tool calls goes through the provider, and the calls are the answer", async () => {
    const input = at("let a = |;\n", "complete");
    let asked: unknown;
    const adapter = {
      stream: (req: unknown) => {
        asked = req;
        return (async function* () {
          yield { type: "start" };
        })();
      },
    };
    await assert.rejects(
      suggest(
        input,
        target("instruct-tools", server(""), { asCalls: true, provider: { adapter: adapter as never, model: "m", settings: {} } }),
      ),
    );
    assert.ok(asked !== undefined);
    await assert.rejects(suggest(input, target("instruct-tools", server(""), { asCalls: true })), /no provider/);
    await assert.rejects(suggest(input, target("instruct", server(""), { asCalls: true })), /cannot be asked for as tool calls/);
  });

  test("a stopped request is an error, not a suggestion", async () => {
    const stop = new AbortController();
    const slow: typeof fetch = (_u, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const pending = suggest(
      { ...at("a = |"), signal: stop.signal },
      { format: completionFormat("qwen2.5-coder"), call: { baseUrl: "http://x", fetch: slow } },
    );
    stop.abort();
    await assert.rejects(pending);
  });
});

describe("several edits as one", () => {
  const text = "a\nb\nc\nd\ne\nf";
  test("spans from the first change to the last, in whole lines, and leaves out what comes out the same", () => {
    const j = joinEdits(text, [
      { start: 2, end: 3, text: "B" },
      { start: 8, end: 9, text: "D" },
    ]);
    assert.deepEqual(j, { start: 2, end: 9, text: "B\nc\nd\nD" });
    assert.equal(applyEdits(text, j === undefined ? [] : [j]), "a\nB\nc\nd\nD\nf");
  });
  test("makes a rewrite of the whole file the lines that changed", () => {
    const j = joinEdits(text, [{ start: 0, end: text.length, text: "a\nb\nX\nd\ne\nf" }]);
    assert.deepEqual(j, { start: 4, end: 5, text: "X" });
  });
  test("is nothing when nothing changes", () => {
    assert.equal(joinEdits(text, [{ start: 0, end: 1, text: "a" }]), undefined);
    assert.equal(joinEdits(text, []), undefined);
  });
});

describe("an edit as hunks of lines", () => {
  const text = "a\nb\nc\nd\ne\nf";
  const whole = (edit: { start: number; end: number; text: string }) => ({ start: edit.start, end: edit.end, text: edit.text });
  const check = (edit: { start: number; end: number; text: string }, hunks: number) => {
    const h = diffEdits(text, edit);
    assert.equal(h.length, hunks);
    assert.equal(applyEdits(text, h), applyEdits(text, [edit]));
    return h;
  };
  test("splits a rewrite at the lines that stay", () => {
    const h = check(whole({ start: 0, end: text.length, text: "a\nB\nc\nd\nE\nf" }), 2);
    assert.deepEqual(h, [
      { start: 2, end: 3, text: "B" },
      { start: 8, end: 9, text: "E" },
    ]);
  });
  test("makes added lines an insertion and removed lines a deletion", () => {
    check(whole({ start: 0, end: text.length, text: "a\nb\nX\nc\nd\ne\nf" }), 1);
    check(whole({ start: 0, end: text.length, text: "a\nb\nd\ne\nf" }), 1);
    check(whole({ start: 0, end: text.length, text: "b\nc\nd\ne\nf" }), 1);
    check(whole({ start: 0, end: text.length, text: "a\nb\nc\nd\ne\nf\ng" }), 1);
    check(whole({ start: 0, end: text.length, text: "a\nb\nc\nd\ne" }), 1);
  });
  test("leaves one hunk for a change that has no line in common", () => {
    check(whole({ start: 0, end: text.length, text: "x\ny" }), 1);
  });
});

describe("an edit that undoes the person's change", () => {
  const text = "function bar(x) {\n  return x;\n}\nfoo(1);\n";
  const renamed = {
    path: "a.js",
    start: 1,
    end: 1,
    original: "function foo(x) {",
    updated: "function bar(x) {",
  };
  const reply = '<edit line="1">function foo(x) {</edit>\n<edit line="4">bar(1);</edit>';
  const input = (changes: SuggestInput["changes"]): SuggestInput => ({
    mode: "next_edit",
    path: "a.js",
    text,
    cursor: 0,
    changes,
  });

  test("is left out of the suggestion and counted, and the rest is kept", async () => {
    const out = await suggest(input([{ ...renamed, source: "user" }]), target("instruct", server(reply)));
    assert.equal(applyEdits(text, out.edits), "function bar(x) {\n  return x;\n}\nbar(1);\n");
    assert.equal(out.reverted?.length, 1);
    assert.match(out.problems.join(), /undoes the person's own recent change/);
  });

  test("is not looked for without changes, in another file's changes, or in a change they rejected", async () => {
    for (const changes of [undefined, [{ ...renamed, path: "b.js" }], [{ ...renamed, source: "rejected" as const }]]) {
      const out = await suggest(input(changes), target("instruct", server(reply)));
      assert.equal(out.reverted, undefined);
      assert.equal(out.edits.length, 2);
    }
  });

  test("leaves nothing, and says why, when that was all the model had", async () => {
    const out = await suggest(input([renamed]), target("instruct", server('<edit line="1">function foo(x) {</edit>')));
    assert.deepEqual(out.edits, []);
    assert.equal(out.reverted?.length, 1);
  });
});
