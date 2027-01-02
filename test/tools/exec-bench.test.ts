import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Block } from "../../transcript/context-builder.ts";
import type { ModelStream, ProviderAdapter } from "../../providers/types.ts";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import {
  parseInstruct,
  renderInstruct,
  sweepNextEdit,
  zeta21,
  type EditRequest,
  type InstructRequest,
} from "../../providers/completion/index.ts";
import {
  callSettings,
  canRun,
  formatOfTarget,
  execRowFor,
  editRequestFor,
  instructEditRequestFor,
  instructRequestFor,
  noteNear,
  requestFor,
  parseExecArgs,
  planTasks,
  runExecSamples,
  spread,
  summarizeExec,
  type ExecArm,
  type ExecPlan,
} from "../../tools/exec-bench.ts";
import {
  applyLines,
  editTasksOf,
  fimTasksOf,
  grade,
  loadSuite,
  parseHoles,
  parseSpec,
  recentChangeOf,
  referenceOutcome,
  runTests,
  setOf,
  withFill,
  type ExecFimTask,
  type Spec,
} from "../../tools/exec-suite.ts";

import { tempDir } from "../support/tmp.ts";

const run = promisify(execFile);
let suite: Spec[] = [];
before(async () => {
  suite = await loadSuite();
});

/** Run `fn` over the items a few at a time: each check starts a process. */
async function each<T>(items: readonly T[], fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += 6) await Promise.all(items.slice(i, i + 6).map(fn));
}

describe("the suite", () => {
  test("markers come out of the text and leave the spans noted", () => {
    const { reference, holes } = parseHoles("a ⟦bb⟧ c ⟦d⟧");
    assert.equal(reference, "a bb c d");
    assert.deepEqual(
      holes.map((h) => reference.slice(h.start, h.end)),
      ["bb", "d"],
    );
    assert.throws(() => parseHoles("a ⟦b"), /not closed/);
  });

  test("a file has its header read, and the header is not part of the module", () => {
    const s = parseSpec(
      "x",
      "//! entry f\n//! tests [[1]]\n//! rename a b\n//! change a ==> b\\nc\n//! follow d ==> e\nfunction f(a) { return ⟦a⟧; }",
    );
    assert.equal(s.entry, "f");
    assert.equal(s.reference, "function f(a) { return a; }");
    assert.deepEqual(s.renames, [["a", "b"]]);
    assert.deepEqual(s.change, [["a", "b\nc"]]);
    assert.throws(() => parseSpec("y", "function f() {}"), /no entry/);
  });

  test("there are dozens of modules, and every reference runs and gives an output for every test", async () => {
    assert.ok(suite.length >= 30);
    await each(suite, async (s) => {
      const o = await referenceOutcome(s);
      assert.equal(o.kind, "ok", s.id);
      assert.ok(
        o.kind === "ok" &&
          o.results.length >= 3 &&
          o.results.every((r) => !r.startsWith("throws") || s.id === "rpn" || s.id === "chunk" || s.id === "tokenize"),
        s.id,
      );
    });
    assert.equal(new Set(suite.map((s) => s.id)).size, suite.length);
  });

  test("every span makes a task whose original text works, and which does not work with the span left empty", async () => {
    const tasks = suite.flatMap((s) => fimTasksOf(s).map((t) => ({ s, t })));
    assert.ok(tasks.length >= 50);
    assert.deepEqual(new Set(tasks.map(({ t }) => t.kind)), new Set(["line", "mid-line", "block"]));
    await each(tasks, async ({ s, t }) => {
      assert.equal(await grade(s, withFill(s, t, t.expected)), "pass", t.id);
      assert.notEqual(await grade(s, withFill(s, t, "")), "pass", `${t.id}: the tests do not need the span`);
    });
  });

  test("a cross-file task needs the other file, and a notes task has a plausible answer that is wrong", async () => {
    const cross = suite.filter((s) => setOf(s.id) === "cross");
    const notes = suite.filter((s) => setOf(s.id) === "notes");
    assert.ok(cross.length >= 10 && notes.length >= 8);
    for (const s of cross) {
      assert.ok(s.context.length > 0 && s.notes === undefined, s.id);
      for (const t of fimTasksOf(s)) {
        assert.equal(await grade(s, withFill(s, t, t.expected)), "pass", t.id);
        assert.notEqual(await grade({ ...s, context: [] }, withFill(s, t, t.expected)), "pass", `${t.id}: runs without the other file`);
      }
    }
    for (const s of notes) {
      assert.ok(s.notes !== undefined && s.context.length === 0 && s.wrong.size > 0, s.id);
      const tasks = fimTasksOf(s);
      for (const [n, text] of s.wrong) {
        const t = tasks[n - 1];
        assert.ok(t !== undefined, `${s.id}: no span ${n}`);
        assert.equal(await grade(s, withFill(s, t, t.expected)), "pass", t.id);
        assert.notEqual(await grade(s, withFill(s, t, text)), "pass", `${t.id}: the plausible answer works without the note`);
      }
    }
  });

  test("a broken-function task fails with the natural answer only because of the stub, and the note says so", async () => {
    const broken = suite.filter((s) => setOf(s.id) === "broken");
    assert.ok(broken.length >= 10);
    for (const s of broken) {
      assert.ok(s.prelude !== undefined && s.notes?.startsWith("Important:") === true && s.wrong.size === 1, s.id);
      const t = fimTasksOf(s)[0] as ExecFimTask;
      const wrong = s.wrong.get(1) ?? "";
      assert.equal(await grade(s, withFill(s, t, t.expected)), "pass", t.id);
      assert.notEqual(await grade(s, withFill(s, t, wrong)), "pass", `${t.id}: the natural answer works with the stub in`);
      assert.equal(
        await grade({ ...s, prelude: undefined }, withFill(s, t, wrong)),
        "pass",
        `${t.id}: the natural answer is right without the stub`,
      );
    }
  });

  test("a fill-in task becomes a next-edit request: the file with the gap empty, the cursor in the gap, and nothing recent", () => {
    const t = fimTasksOf(suite.find((x) => x.id === "cross-money") as Spec)[0] as ExecFimTask;
    const r = editRequestFor(t, "edit-as-completion") as EditRequest;
    assert.equal(r.text, t.prefix + t.suffix);
    assert.equal(r.text.slice(0, r.cursor), t.prefix);
    assert.equal(r.recentChanges, undefined);
    assert.equal(editRequestFor(t, "edit-as-completion+files")?.files?.[0]?.path, "money.js");
    assert.equal(editRequestFor(t, "edit-as-completion+notes-near"), undefined);
    assert.equal(editRequestFor(t, "completion"), undefined);
    const n = fimTasksOf(suite.find((x) => x.id === "notes-ids") as Spec)[0] as ExecFimTask;
    const near = editRequestFor(n, "edit-as-completion+notes-near") as EditRequest;
    assert.match(near.text.slice(0, near.cursor), /\/\/ Ids are 1-based.*\n {2}$/);
    assert.equal(editRequestFor(n, "edit-as-completion+files"), undefined);
  });

  test("a fill-in task is a request to the instruct format: the file with the gap empty, an auto task, the other files and notes as asked", () => {
    const t = fimTasksOf(suite.find((x) => x.id === "cross-money") as Spec)[0] as ExecFimTask;
    const r = instructRequestFor(t, "instruct") as InstructRequest;
    assert.equal(r.text, t.prefix + t.suffix);
    assert.equal(r.kind, "auto");
    assert.equal(instructRequestFor(t, "instruct+files")?.files?.[0]?.path, "money.js");
    assert.equal(instructRequestFor(t, "instruct+notes"), undefined);
    const n = fimTasksOf(suite.find((x) => x.id === "notes-ids") as Spec)[0] as ExecFimTask;
    assert.equal(instructRequestFor(n, "instruct+notes")?.remindNotes, undefined);
    assert.equal(instructRequestFor(n, "instruct+notes-near")?.remindNotes, true);
    assert.equal(instructRequestFor(n, "instruct+files"), undefined);
    const e = editTasksOf(suite.find((x) => x.id === "clamp") as Spec)[0] as ReturnType<typeof editTasksOf>[number];
    assert.equal(instructEditRequestFor(e, "instruct-edit").changes?.[0]?.source, "user");
    assert.equal(instructEditRequestFor(e, "instruct-next-edit").changes?.[0]?.source, "user", "the history is always there");
    assert.equal(instructEditRequestFor(e, "instruct-edit").kind, "auto");
    assert.equal(instructEditRequestFor(e, "instruct-next-edit-think").kind, "next_edit");
    assert.equal(instructRequestFor(t, "instruct-complete")?.kind, "complete");
    assert.equal(instructRequestFor(t, "instruct-think")?.kind, "auto");
  });

  test("the near-note arm puts the note on the line above the one being written, at its indentation", () => {
    assert.equal(noteNear("Use x.\nThen y.", "function f() {\n  let a;\n  "), "function f() {\n  let a;\n  // Use x.\n  // Then y.\n  ");
    assert.equal(noteNear("N", "a b"), "// N\na b");
    assert.equal(noteNear("N", "x\n    return "), "x\n    // N\n    return ");
    const t = fimTasksOf(suite.find((x) => x.id === "notes-ids") as Spec)[0] as ExecFimTask;
    const near = requestFor(t, "completion+notes-near");
    assert.equal(near?.suffix, t.suffix);
    assert.ok(near?.prefix.endsWith('// Ids are 1-based: the first item is number 1, and 0 means "none".\n  '));
  });

  test("the context arms apply only where there is something to give, and the banner changes only the prefix", () => {
    const s = suite.find((x) => x.id === "cross-money") as Spec;
    const t = fimTasksOf(s)[0] as ExecFimTask;
    assert.equal(requestFor(t, "completion")?.files, undefined);
    assert.equal(requestFor(t, "infill+files")?.files?.[0]?.path, "money.js");
    assert.equal(requestFor(t, "completion+notes"), undefined);
    const n = suite.find((x) => x.id === "notes-ids") as Spec;
    const u = fimTasksOf(n)[0] as ExecFimTask;
    const banner = requestFor(u, "completion+notes");
    assert.ok(banner?.prefix.startsWith("// Project notes:\n// Ids are 1-based"));
    assert.ok(banner?.prefix.endsWith(u.prefix));
    assert.equal(banner?.suffix, u.suffix);
    assert.equal(requestFor(u, "completion+notes-file")?.files?.[0]?.path, "NOTES.md");
    assert.equal(requestFor(u, "completion+files"), undefined);
    const plain = suite.find((x) => x.id === "clamp") as Spec;
    assert.equal(requestFor(fimTasksOf(plain)[0] as ExecFimTask, "completion+files"), undefined);
  });

  test("every edit task is broken as the person left it, works when finished, and the change reaches no further than the block", async () => {
    const tasks = suite.flatMap((s) => editTasksOf(s).map((t) => ({ s, t })));
    assert.ok(tasks.length >= 30);
    assert.deepEqual(new Set(tasks.map(({ t }) => t.kind)), new Set(["rename", "call-site", "cross-file"]));
    await each(tasks, async ({ s, t }) => {
      assert.equal(await grade(s, t.after), "pass", t.id);
      assert.notEqual(await grade(s, t.stale), "pass", `${t.id}: the half-made change should not work`);
      assert.ok(t.linesAfter >= 10 && t.linesAfter <= 25, `${t.id}: ${t.linesAfter}`);
      assert.ok(t.cursor > 0 && t.cursor <= t.stale.length);
    });
  });

  test("a rename is made at the first use outside the comments, and the cursor is after it", () => {
    const s = suite.find((x) => x.id === "clamp") as Spec;
    const t = editTasksOf(s).find((x) => x.id === "clamp/rename-n") as ReturnType<typeof editTasksOf>[number];
    assert.match(t.stale, /function clamp\(value, lo, hi\)/);
    assert.match(t.stale, /if \(n < lo\)/);
    assert.match(t.after, /if \(value < lo\) return lo;/);
    assert.match(t.stale, /Restrict n to/, "comments are left as they are");
    assert.equal(t.stale.slice(0, t.cursor).endsWith("function clamp(value"), true);
    assert.deepEqual(t.recent, {
      path: "clamp.js",
      start: 2,
      end: 2,
      original: "function clamp(n, lo, hi) {",
      updated: "function clamp(value, lo, hi) {",
    });
  });

  test("an edit written by hand shows the lines that changed, which can be several", () => {
    const s = suite.find((x) => x.id === "sentence") as Spec;
    const [t] = editTasksOf(s);
    assert.equal(t?.kind, "call-site");
    assert.equal(t?.recent.start, 2);
    assert.equal(t?.recent.end, 3);
    assert.match(t?.recent.original ?? "", /words\.join\(" "\)/);
    assert.deepEqual(recentChangeOf("p", "a\nb\nc", "a\nB\nc"), { path: "p", start: 2, end: 2, original: "b", updated: "B" });
    assert.throws(() => editTasksOf({ ...s, change: [["not there", "x"]] }), /exactly once/);
  });

  test("lines are replaced by the lines the model wrote, with or without a closing newline", () => {
    assert.equal(applyLines("a\nb\nc\nd", 1, 3, "X\nY\n"), "a\nX\nY\nd");
    assert.equal(applyLines("a\nb\nc\nd", 1, 3, "X\nY"), "a\nX\nY\nd");
    assert.equal(applyLines("a\nb\nc", 1, 2, ""), "a\nc");
  });
});

describe("cross-file edit tasks", () => {
  const find = (id: string): Spec => suite.find((s) => s.id === id) as Spec;

  test("the person changed another file: the change is to that file, the module is graded against the new file, and the cursor is on the first stale line", () => {
    const spec = find("xedit-distance-convert");
    const [t] = editTasksOf(spec);
    assert.ok(t !== undefined);
    assert.equal(t.kind, "cross-file");
    assert.equal(t.recent.path, "distance.js");
    assert.match(t.recent.original, /milesToKm/);
    assert.match(t.recent.updated, /convertDistance/);
    assert.deepEqual(
      t.context.map((c) => c.path),
      ["distance.js"],
    );
    assert.equal(t.before, t.stale, "the module itself was not edited");
    assert.equal(t.after, spec.reference);
    assert.match(t.stale.slice(t.stale.lastIndexOf("\n", t.cursor - 1) + 1, t.cursor), /milesToKm/);
  });

  test("a module that has no upstream change makes no cross-file task, and one that names a file it does not use is refused", () => {
    assert.equal(editTasksOf(find("clamp")).filter((t) => t.kind === "cross-file").length, 0);
    const bad = parseSpec(
      "xedit-bad",
      "//! entry f\n//! tests [[1]]\n//! upstream nothing a ==> b\n//! stale x ==> y\nfunction f(x) { return x; }",
      {},
    );
    assert.throws(() => editTasksOf(bad), /upstream must change one file/);
  });

  /** The prompts the next-edit formats were sent, by arm, for the one cross-file task. */
  async function prompts(format: string, arm: ExecArm): Promise<string[]> {
    const spec = find("xedit-distance-convert");
    const seen: string[] = [];
    const fetcher: typeof fetch = (_url, init) => {
      seen.push(String((JSON.parse(String(init?.body)) as { prompt?: unknown }).prompt));
      return Promise.resolve(Response.json({ content: "", stop_type: "eos", timings: { prompt_n: 1, predicted_n: 1, predicted_ms: 1 } }));
    };
    const samples = await runExecSamples({
      baseUrl: "http://bench.invalid",
      targets: [{ label: "t", format, model: "m" }],
      arms: [arm],
      specs: [spec],
      fim: [],
      edits: editTasksOf(spec),
      maxTokens: 64,
      editTokens: 64,
      thinkBudget: 64,
      timeoutMs: 5000,
      filters: true,
      fetch: fetcher,
    });
    assert.equal(samples.length, seen.length);
    return seen;
  }

  test("a format that reads several files' changes is shown the change to the other file, and with the files arm the file instead", async () => {
    const [history] = await prompts("sweep-next-edit", "edit");
    assert.ok(history?.includes("PER_KM") && history.includes("milesToKm"), "the change to the other file, old and new, is in the prompt");
    const [none] = await prompts("sweep-next-edit", "edit-no-history");
    assert.ok(none !== undefined && !none.includes("PER_KM"), "nothing of the other file");
    const [files] = await prompts("sweep-next-edit", "edit+files");
    assert.ok(files !== undefined && files.includes("PER_KM"), "the other file as it is");
    assert.ok(!files.includes("x / 0.621371"), "and not what it was");
  });

  test("a format that is not declared to read changes of other files is not shown one, but is given the files", async () => {
    assert.deepEqual(await prompts("zeta-2.1", "edit"), []);
    assert.equal((await prompts("zeta-2.1", "edit+files")).length, 1);
  });

  test("the files arm skips the tasks that have no other file", async () => {
    const samples = await runExecSamples({
      baseUrl: "http://bench.invalid",
      targets: [{ label: "t", format: "sweep-next-edit", model: "m" }],
      arms: ["edit+files"],
      specs: [find("clamp")],
      fim: [],
      edits: editTasksOf(find("clamp")),
      maxTokens: 64,
      editTokens: 64,
      thinkBudget: 64,
      timeoutMs: 5000,
      filters: true,
      fetch: () => Promise.reject(new Error("must not ask")),
    });
    assert.deepEqual(samples, []);
  });
});

describe("running the code", () => {
  const echo = "function f(x) { return x * 2; }";
  test("outputs come back as JSON, a throw as its name, and nothing as undefined", async () => {
    const o = await runTests(
      "function f(x) { if (x < 0) throw new RangeError('no'); if (x === 0) return; return { v: x }; }",
      "f",
      "[[1],[0],[-1]]",
    );
    assert.deepEqual(o, { kind: "ok", results: ['{"v":1}', "undefined", "throws RangeError"] });
  });

  test("a module that does not parse, loops for ever or gives other outputs is told apart", async () => {
    const spec = parseSpec("t", `//! entry f\n//! tests [[1],[2]]\n${echo}`);
    assert.equal(await grade(spec, echo), "pass");
    assert.equal(await grade(spec, "function f(x) { return x * 3; }"), "wrong");
    assert.equal(await grade(spec, "function f(x) { return x * ; }"), "syntax");
    assert.equal(await grade(spec, "function f(x) { while (true) {} }"), "timeout");
    assert.equal(await grade(spec, "function f(x) { throw new Error('x'); }"), "wrong");
  });

  test("an import of a context file is dropped, since its code is already in the script; other imports are not", async () => {
    const spec = parseSpec("with-context", "//! context lib\n//! entry f\n//! tests [[1]]\nfunction f(x) { return twice(x); }", {
      lib: "function twice(x) { return x * 2; }",
    });
    const body = "function f(x) { return twice(x); }";
    assert.equal(await grade(spec, body), "pass");
    for (const line of ['import { twice } from "./lib.js";', "import { twice } from './lib';", 'const { twice } = require("./lib");']) {
      assert.equal(await grade(spec, `${line}\n${body}`), "pass", line);
    }
    assert.equal(await grade(spec, `import { other } from "./other.js";\n${body}`), "syntax");
  });

  test("the code has the language's own objects and nothing of the machine", async () => {
    const o = await runTests(
      "function f() { return [typeof process, typeof require, typeof fetch, typeof globalThis.constructor, typeof Math, typeof Map]; }",
      "f",
      "[[]]",
    );
    assert.deepEqual(o, { kind: "ok", results: ['["undefined","undefined","undefined","function","object","function"]'] });
  });
});

/** The edit block that turns `stale` into `after`: the lines from the first that differs to the last, or an addition after a line. */
function diffEdit(stale: string, wanted: string): string {
  const a = stale.split("\n");
  const b = wanted.split("\n");
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let tail = 0;
  while (tail < a.length - top && tail < b.length - top && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const replaced = a.length - top - tail;
  const text = b.slice(top, b.length - tail).join("\n");
  return replaced === 0 ? `<edit after="${top}">${text}</edit>` : `<edit line="${top + 1}-${top + replaced}">${text}</edit>`;
}

describe("the run", () => {
  let server: Server;
  let base = "";
  const asked: string[] = [];
  const chatBodies: Record<string, unknown>[] = [];
  let plan: ExecPlan;

  before(async () => {
    const specs = suite.filter((s) => ["clamp", "gcd", "sentence"].includes(s.id));
    const fimTasks = specs.flatMap(fimTasksOf);
    const edits = specs.flatMap(editTasksOf);
    server = createServer((rq, res) => {
      let raw = "";
      rq.on("data", (c: Buffer) => (raw += c.toString()));
      rq.on("end", () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        asked.push(`${rq.url ?? ""} ${String(body["model"])}`);
        res.setHeader("content-type", "application/json");
        if (rq.url === "/infill" && body["model"] === "no-fim") {
          res.writeHead(501).end(JSON.stringify({ error: { message: "no infill" } }));
          return;
        }
        if (rq.url === "/v1/chat/completions") {
          const messages = body["messages"] as { role: string; content: string }[];
          const user = messages.find((m) => m.role === "user")?.content ?? "";
          chatBodies.push(body);
          let answer = "";
          const fill = fimTasks.find((t) =>
            ["instruct", "instruct-complete"].some(
              (a) => renderInstruct(instructRequestFor(t, a as ExecArm) as InstructRequest).user === user,
            ),
          );
          const edit = edits.find((t) =>
            ["instruct-edit", "instruct-next-edit"].some((a) => renderInstruct(instructEditRequestFor(t, a as ExecArm)).user === user),
          );
          const one = (t: string): boolean => t !== "" && !t.includes("\n");
          if (body["model"] === "chat-wrong") answer = "nonsense";
          else if (body["model"] === "chat-undo")
            answer =
              edit !== undefined && one(edit.recent.original) && one(edit.recent.updated)
                ? `<edit line="${edit.recent.start}">${edit.recent.original}</edit>`
                : "";
          else if (fill !== undefined) answer = `<insert>${fill.expected}</insert>`;
          else if (edit !== undefined) answer = diffEdit(edit.stale, edit.after);
          res.end(
            JSON.stringify({
              choices: [{ message: { content: answer }, finish_reason: "stop" }],
              timings: { prompt_n: 20, cache_n: 5, predicted_n: 6, predicted_ms: 30 },
            }),
          );
          return;
        }
        let content = "";
        if (body["model"] !== "silent") {
          const prompt = String(body["prompt"] ?? "");
          const task = fimTasks.find((t) =>
            rq.url === "/infill"
              ? body["input_prefix"] === t.prefix && body["input_suffix"] === t.suffix
              : prompt.includes(`${t.prefix}<|fim_suffix|>${t.suffix}<|fim_middle|>`),
          );
          const small = edits.find((t) => prompt.endsWith(`<|file_sep|>current/${t.path}\n${t.stale}\n<|file_sep|>updated/${t.path}`));
          const edit = edits.find((t) => prompt.includes(`<|file_sep|>updated/${t.path}:`) && prompt.includes(t.recent.updated));
          const zeta = prompt.includes("<|marker_1|>") ? edits.find((t) => prompt.includes(`<filename>${t.path}\n`)) : undefined;
          if (zeta !== undefined) {
            const r = zeta21.render({
              path: zeta.path,
              text: zeta.stale,
              cursor: zeta.cursor,
              recentChanges: [zeta.recent],
              linesAfter: zeta.linesAfter,
            });
            const region = zeta.after.split("\n").slice(r.block.startLine, r.block.endLine).join("\n");
            content = `<|marker_1|>${region}<|marker_${r.markers?.length ?? 0}|>`;
          }
          if (small !== undefined) content = `\n${small.after}`;
          if (task !== undefined) content = body["model"] === "wrong" ? "zzz" : task.expected;
          else if (edit !== undefined) {
            const r = sweepNextEdit.render({
              path: edit.path,
              text: edit.stale,
              cursor: edit.cursor,
              recentChanges: [edit.recent],
              linesAfter: edit.linesAfter,
            });
            content = edit.after.split("\n").slice(r.block.startLine, r.block.endLine).join("\n").slice(r.prefill.length);
          }
        }
        res.end(JSON.stringify({ content, stop_type: "eos", timings: { prompt_n: 12, predicted_n: 4, predicted_ms: 40, prompt_ms: 5 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    plan = {
      baseUrl: base,
      targets: [
        { label: "oracle", format: "qwen2.5-coder", model: "oracle" },
        { label: "seed", format: "seed-coder", model: "no-fim" },
        { label: "sweep", format: "sweep-next-edit", model: "oracle" },
        { label: "small", format: "sweep-next-edit-1.5b", model: "oracle" },
        { label: "zeta", format: "zeta-2.1", model: "oracle" },
      ],
      arms: ["completion", "infill", "edit"],
      specs,
      fim: fimTasks,
      edits,
      maxTokens: 64,
      editTokens: 256,
      thinkBudget: 64,
      timeoutMs: 5000,
      filters: true,
    };
  });
  after(() => server.close());

  test("a next-edit model is given the fill-in tasks by the edit-as-completion arms, and the edits without history by edit-no-history", async () => {
    const small = {
      ...plan,
      targets: plan.targets.filter((t) => t.label === "sweep"),
      fim: plan.fim.slice(0, 3),
      edits: plan.edits.slice(0, 3),
    };
    const samples = await runExecSamples({
      ...small,
      arms: ["edit", "edit-no-history", "edit-as-completion", "edit-as-completion+files", "edit-as-completion+notes-near"],
    });
    const of = (a: string) => samples.filter((x) => x.arm === a);
    assert.equal(of("edit").length, 3);
    assert.equal(of("edit-no-history").length, 3);
    assert.equal(of("edit-as-completion").length, 3);
    assert.equal(of("edit-as-completion+files").length, 0, "these three tasks have no other files");
    assert.ok(of("edit-as-completion").every((x) => x.verdict !== undefined && x.set === "single"));
    assert.ok(of("edit").every((x) => x.verdict === "pass"));
  });

  test("fill-in-the-middle formats get the fill-in tasks by each arm and the next-edit format gets the edits", async () => {
    asked.length = 0;
    const samples = await runExecSamples(plan);
    const of = (t: string, a: string) => samples.filter((s) => s.target === t && s.arm === a);
    assert.equal(of("oracle", "completion").length, plan.fim.length);
    assert.ok(of("oracle", "completion").every((s) => s.verdict === "pass" && s.exact === true && s.shownVerdict === "pass"));
    assert.ok(of("oracle", "infill").every((s) => s.verdict === "pass"));
    assert.ok(
      of("seed", "completion").every((s) => s.verdict !== undefined && s.verdict !== "pass"),
      "the server only knows Qwen's sentinels, so it answers nothing to another format's prompt",
    );
    assert.ok(of("seed", "infill").every((s) => s.unsupported === true));
    assert.equal(asked.filter((a) => a === "/infill no-fim").length, 1, "the server is asked once, then the target is known to have none");
    assert.equal(of("sweep", "edit").length, plan.edits.length);
    assert.ok(
      of("sweep", "edit").every((s) => s.verdict === "pass" && s.kind !== undefined),
      JSON.stringify(
        of("sweep", "edit")
          .filter((s) => s.verdict !== "pass")
          .map((s) => [s.task, s.verdict, s.text]),
      ),
    );
    assert.equal(samples.filter((s) => s.target === "sweep" && s.arm !== "edit").length, 0);
    assert.equal(of("small", "edit").length, plan.edits.length);
    assert.ok(of("small", "edit").every((s) => s.verdict === "pass" && s.exact === true));
    assert.equal(of("zeta", "edit").length, plan.edits.length);
    assert.ok(
      of("zeta", "edit").every((s) => s.verdict === "pass" && s.exact === true),
      JSON.stringify(
        of("zeta", "edit")
          .filter((s) => s.verdict !== "pass")
          .map((s) => [s.task, s.verdict, s.text]),
      ),
    );
  });

  test("a wrong answer is graded wrong, an empty one fails, and an answer that works in other words is not an exact one", async () => {
    const wrong = await runExecSamples({
      ...plan,
      targets: [{ label: "w", format: "qwen2.5-coder", model: "wrong" }],
      arms: ["completion"],
    });
    assert.ok(wrong.every((s) => s.verdict !== "pass" && s.exact === false));
    const silent = await runExecSamples({
      ...plan,
      targets: [{ label: "s", format: "qwen2.5-coder", model: "silent" }],
      arms: ["completion"],
    });
    assert.ok(silent.every((s) => s.verdict !== "pass" && s.shownVerdict === "suppressed"));
    const t = plan.fim.find((x) => x.id === "clamp/fim3");
    assert.ok(t);
    assert.equal(t.expected, "if (n > hi) return hi;");
    const s = plan.specs.find((x) => x.id === "clamp") as Spec;
    assert.equal(await grade(s, withFill(s, t, "if (hi < n) return hi;")), "pass");
  });

  test("the instruct format is given the fill-in tasks and the edit tasks through the chat endpoint, and what it answers is made and run", async () => {
    const targets = [
      {
        label: "chat",
        format: "instruct",
        model: "chat",
        sampling: { thinking: { temperature: 0.6, top_p: 0.95 }, nonThinking: undefined },
      },
      { label: "chat-wrong", format: "instruct", model: "chat-wrong" },
    ];
    const samples = await runExecSamples({
      ...plan,
      targets,
      arms: ["instruct", "instruct-edit", "instruct-complete", "instruct-next-edit", "instruct-think", "instruct-next-edit-think"],
    });
    const of = (t: string, a: string) => samples.filter((x) => x.target === t && x.arm === a);
    assert.equal(of("chat", "instruct").length, plan.fim.length);
    assert.ok(
      of("chat", "instruct").every((x) => x.verdict === "pass" && x.exact === true),
      "the oracle's answers work",
    );
    assert.equal(of("chat", "instruct-edit").length, plan.edits.length);
    assert.ok(
      of("chat", "instruct-edit").every((x) => x.verdict === "pass"),
      JSON.stringify(
        of("chat", "instruct-edit")
          .filter((x) => x.verdict !== "pass")
          .map((x) => [x.task, x.verdict, x.text]),
      ),
    );
    for (const arm of ["instruct-complete", "instruct-think"]) {
      assert.ok(
        of("chat", arm).every((x) => x.verdict === "pass"),
        `${arm}: the same answers work with the other framing`,
      );
    }
    for (const arm of ["instruct-next-edit", "instruct-next-edit-think"]) {
      assert.equal(of("chat", arm).length, plan.edits.length);
      assert.ok(of("chat", arm).every((x) => x.verdict === "pass"));
    }
    assert.ok(
      of("chat", "instruct-edit").every((x) => x.inserted === false),
      "no insertion in an answer of edits only",
    );
    assert.ok(of("chat", "instruct").every((x) => x.inserted === true));
    const plain = chatBodies.find((b) => b["model"] === "chat");
    assert.deepEqual(plain?.["chat_template_kwargs"], { enable_thinking: false });
    assert.equal(plain?.["reasoning_budget_tokens"], undefined);
    const thought = chatBodies.filter((b) => b["reasoning_budget_tokens"] !== undefined);
    assert.ok(thought.length > 0);
    assert.ok(
      thought.every(
        (b) => b["reasoning_budget_tokens"] === 64 && (b["chat_template_kwargs"] as { enable_thinking: boolean }).enable_thinking,
      ),
    );
    assert.ok(
      thought.filter((b) => b["model"] === "chat").every((b) => b["temperature"] === 0.6 && b["top_p"] === 0.95),
      "the thinking arms take the model's thinking sampling",
    );
    const calm = chatBodies.filter((b) => b["model"] === "chat" && b["reasoning_budget_tokens"] === undefined);
    assert.ok(
      calm.every((b) => b["temperature"] === 0 && b["top_p"] === undefined),
      "the others are greedy",
    );
    assert.equal(thought[0]?.["max_tokens"], plan.editTokens + 64, "the answer's tokens and the thinking's");
    assert.ok(of("chat-wrong", "instruct").every((x) => x.verdict !== undefined && x.verdict !== "pass"));
    assert.ok(
      of("chat-wrong", "instruct-edit").every((x) => x.verdict !== "pass"),
      "nothing made is the file as the person left it, which does not work",
    );
    assert.equal(of("chat", "instruct")[0]?.timings?.cachedTokens, 5);
  });

  test("the instruct-tools format asks for tool calls through the provider, with the dialect and the thinking the arm says, and what it calls is made and run", async () => {
    const seen: { tools: string[]; settings: Record<string, unknown>; system: string }[] = [];
    const adapter: ProviderAdapter = {
      $tag: "local-models",
      stream(req) {
        return (async function* (): ModelStream {
          const user = req.context.turns[0]?.role === "user" ? (req.context.turns[0].parts[0] as { text: string }).text : "";
          seen.push({ tools: req.context.tools.map((t) => t.name), settings: req.setup.model?.settings ?? {}, system: req.context.system });
          const fill = plan.fim.find((t) =>
            ["instruct", "instruct-complete"].some(
              (a) => renderInstruct(instructRequestFor(t, a as ExecArm) as InstructRequest).user === user,
            ),
          );
          const edit = plan.edits.find((t) =>
            ["instruct-edit", "instruct-next-edit"].some((a) => renderInstruct(instructEditRequestFor(t, a as ExecArm)).user === user),
          );
          const blocks: Block[] = [];
          const call = (name: string, args: Record<string, unknown>) =>
            blocks.push({ type: "tool_call", call_id: `c${blocks.length}`, name, args });
          if (req.setup.model?.id === "calls-wrong") blocks.push({ type: "text", text: "nonsense" });
          else if (fill !== undefined) call("insert", { text: fill.expected });
          else if (edit !== undefined) {
            const edits = parseInstruct(diffEdit(edit.stale, edit.after)).edits;
            for (const e of edits)
              if (e.kind === "replace") call("replace_lines", { first: e.start, last: String(e.end), text: e.text });
              else call("add_after", { line: e.line, text: e.text });
          }
          yield { type: "started" };
          return {
            blocks,
            stop_reason: blocks.some((b) => b.type === "tool_call") ? "tool_use" : "end_turn",
            usage: { input_tokens: 15, output_tokens: 6, cache_read_tokens: 5 },
            observed: {},
          };
        })();
      },
    };
    const targets = [
      {
        label: "calls",
        format: "instruct-tools",
        model: "calls",
        dialect: { dialect: "qwen-xml", options: { instructions: false } },
        sampling: { thinking: { temperature: 0.6, top_k: 20 }, nonThinking: undefined },
      },
      { label: "calls-plain", format: "instruct-tools", model: "calls-plain" },
      { label: "calls-wrong", format: "instruct-tools", model: "calls-wrong" },
    ];
    const samples = await runExecSamples({
      ...plan,
      targets,
      adapter,
      arms: ["instruct", "instruct-edit", "instruct-think", "instruct-next-edit-think"],
    });
    const of = (t: string, a: string) => samples.filter((x) => x.target === t && x.arm === a);
    assert.ok(
      of("calls", "instruct").length === plan.fim.length && of("calls", "instruct").every((x) => x.verdict === "pass" && x.exact === true),
    );
    assert.ok(of("calls", "instruct-edit").length === plan.edits.length && of("calls", "instruct-edit").every((x) => x.verdict === "pass"));
    assert.ok(of("calls", "instruct").every((x) => x.inserted === true) && of("calls", "instruct-edit").every((x) => x.inserted === false));
    assert.ok(of("calls-wrong", "instruct").every((x) => x.verdict !== undefined && x.verdict !== "pass"));
    assert.equal(of("calls", "instruct")[0]?.timings?.cachedTokens, 5);
    assert.equal(of("calls", "instruct")[0]?.timings?.promptTokens, 20);
    // The calls are the tools of the format, with the system prompt that asks for calls and not for blocks.
    assert.ok(
      seen.every(
        (r) => ["insert,replace_lines,add_after", "insert,edit"].includes(r.tools.join()) && !r.system.includes("<insert>TEXT</insert>"),
      ),
    );
    const by = (id: string, think: boolean) =>
      seen.filter(
        (r) =>
          (r.settings["dialect_options"] as { thinking?: boolean } | undefined)?.thinking === think &&
          (r.settings["dialect"] !== undefined) === (id === "dialect"),
      );
    // A model with a dialect: the dialect, thinking as the arm says, the budget as a setting (the provider keeps it) and the thinking sampling.
    const dialectOn = by("dialect", true);
    assert.ok(
      dialectOn.length > 0 && dialectOn.every((r) => r.settings["dialect"] === "qwen-xml" && r.settings["max_output_tokens"] === 256 + 64),
    );
    assert.ok(
      dialectOn.every((r) => {
        const extra = r.settings["extra"] as Record<string, unknown>;
        return (
          r.settings["reasoning_budget"] === 64 &&
          extra["reasoning_budget_tokens"] === undefined &&
          extra["top_k"] === 20 &&
          r.settings["temperature"] === 0.6
        );
      }),
    );
    const dialectOff = by("dialect", false);
    assert.ok(
      dialectOff.length > 0 &&
        dialectOff.every(
          (r) => r.settings["max_output_tokens"] === 256 && r.settings["temperature"] === 0 && r.settings["reasoning_budget"] === undefined,
        ),
    );
    assert.ok(dialectOff.every((r) => (r.settings["dialect_options"] as Record<string, unknown>)["instructions"] === false));
    // A model with none is asked as the chat arms ask.
    const plainOff = seen.filter(
      (r) => r.settings["dialect"] === undefined && JSON.stringify(r.settings["extra"]).includes('"enable_thinking":false'),
    );
    assert.ok(plainOff.length > 0 && plainOff.every((r) => r.settings["reasoning_budget"] === undefined));
    const plainOn = seen.filter(
      (r) => r.settings["dialect"] === undefined && JSON.stringify(r.settings["extra"]).includes('"enable_thinking":true'),
    );
    assert.ok(plainOn.length > 0 && plainOn.every((r) => r.settings["reasoning_budget"] === 64));
  });

  test("each model is finished before the next is asked anything", async () => {
    const order: string[] = [];
    await runExecSamples(
      { ...plan, targets: plan.targets.slice(0, 4), fim: plan.fim.slice(0, 3), edits: plan.edits.slice(0, 2) },
      { onSample: (s) => void order.push(s.target) },
    );
    const runs = order.filter((t, i) => t !== order[i - 1]);
    assert.equal(new Set(runs).size, runs.length, `a model came back after another: ${runs.join(" ")}`);
  });

  test("samples already done are skipped, and each one is reported as it finishes", async () => {
    const seen: string[] = [];
    const first = await runExecSamples({ ...plan, targets: plan.targets.slice(0, 1) }, { onSample: (s) => void seen.push(s.task) });
    assert.equal(seen.length, first.length);
    const done = new Set(first.map((s) => `${s.target}|${s.arm}|${s.task}`));
    const second = await runExecSamples({ ...plan, targets: plan.targets.slice(0, 1) }, { done });
    assert.equal(second.length, 0);
  });

  test("a model that cannot be run without thinking has only the thinking arms, and one with no thinking mode has none of them", () => {
    assert.equal(canRun({ thinking: "never" }, "instruct-think"), false);
    assert.equal(canRun({ thinking: "never" }, "instruct-edit"), true);
    assert.equal(canRun({ thinking: "always" }, "instruct-edit"), false);
    assert.equal(canRun({ thinking: "always" }, "instruct-next-edit-think"), true);
    assert.equal(canRun({ thinking: "optional" }, "instruct"), true);
    assert.equal(canRun({ thinking: undefined }, "instruct-think"), true, "not said: nothing is skipped");
    assert.equal(canRun({ thinking: "always" }, "completion"), true, "other formats do not think");
  });

  test("a model whose settings do not let a completion think has no thinking arms, whatever else its entry says", () => {
    assert.equal(canRun({ thinking: "optional", completionThinking: false }, "instruct-think"), false);
    assert.equal(canRun({ thinking: "optional", completionThinking: false }, "instruct-next-edit-think"), false);
    assert.equal(canRun({ thinking: "optional", completionThinking: false }, "instruct"), true);
    assert.equal(canRun({ thinking: "optional", completionThinking: true }, "instruct-think"), true);
  });

  test("an instruct model with one format for what the person asked for and one for the pause is given each its own", () => {
    const t = { format: "instruct", explicitFormat: "instruct-tools" };
    assert.equal(formatOfTarget(t, "auto"), "instruct");
    for (const k of ["complete", "next_edit", "rewrite"] as const) assert.equal(formatOfTarget(t, k), "instruct-tools");
    assert.equal(formatOfTarget({ format: "instruct" }, "next_edit"), "instruct");
  });

  test("a seed goes with the request, in the settings of a call", () => {
    const small = { editTokens: 64, thinkBudget: 0 };
    assert.equal((callSettings({ label: "a", format: "instruct-tools" }, false, small, 7)["extra"] as { seed: number }).seed, 7);
    assert.equal(
      callSettings({ label: "a", format: "instruct-tools", dialect: { dialect: "qwen-xml" } }, false, small)["extra"],
      undefined,
    );
  });

  test("an answer that undoes the change is left out of what is shown, and counted", async () => {
    const samples = await runExecSamples({
      ...plan,
      targets: [{ label: "undo", format: "instruct", model: "chat-undo" }],
      arms: ["instruct-edit", "instruct"],
    });
    const edit = samples.filter((x) => x.arm === "instruct-edit");
    const undone = edit.filter((x) => x.reverted === true);
    assert.ok(undone.length > 0, "the fake model undoes the change of every task whose change is one line");
    // Undoing a rename can still run (the old name is as good as the new), which is why the count is its own column; nothing is left to show.
    assert.ok(undone.every((x) => x.shownVerdict !== undefined && x.shownVerdict !== "pass"));
    assert.ok(samples.filter((x) => x.arm === "instruct").every((x) => x.reverted === false));
    const row = execRowFor("undo", "instruct-edit", "all", samples);
    assert.equal(row.reverted, `${Math.round((100 * undone.length) / row.n)}%`);
    assert.match(summarizeExec(samples).markdown, /undoes edit/);
  });

  test("the summary counts how each failed, and how many worked that an exact match would have refused", async () => {
    const samples = await runExecSamples({ ...plan, targets: plan.targets.slice(0, 1) });
    const row = execRowFor("oracle", "completion", "all", samples);
    assert.equal(row.n, plan.fim.length);
    assert.equal(row.pass, row.n);
    assert.equal(row.passNotExact, 0);
    const mixed = [
      ...samples,
      { ...(samples[0] as NonNullable<(typeof samples)[0]>), task: "x", exact: false },
      { ...(samples[0] as NonNullable<(typeof samples)[0]>), task: "y", verdict: "syntax" as const, exact: false },
    ];
    const r = execRowFor("oracle", "completion", "all", mixed);
    assert.equal(r.passNotExact, 1);
    assert.equal(r.syntax, 1);
    const md = summarizeExec(mixed).markdown;
    assert.match(md, /\| oracle \| completion \| all \| \d+ \| 0 \| 0 \| \*\*\d+%\*\* \|/);
  });
});

describe("the command", () => {
  test("several runs are summarised together", async () => {
    const dir = await tempDir();
    const line = (target: string): string =>
      JSON.stringify({ target, format: "f", arm: "completion", task: "t", kind: "line", verdict: "pass", exact: true });
    for (const t of ["a", "b"]) {
      await mkdir(join(dir, t), { recursive: true });
      await writeFile(join(dir, t, "samples.jsonl"), `${line(t)}\n`);
    }
    const { stdout } = await run(process.execPath, [
      "--no-warnings",
      "tools/exec-bench.ts",
      "--summarize",
      `${join(dir, "a")},${join(dir, "b")}`,
      "--out",
      join(dir, "all"),
    ]);
    assert.match(stdout, /\| a \| completion \| all \| 1 /);
    assert.match(stdout, /\| b \| completion \| all \| 1 /);
    assert.match(await readFile(join(dir, "all", "summary.md"), "utf8"), /\| b \|/);
  });

  test("options", () => {
    const o = parseExecArgs([
      "--model",
      "a=qwen2.5-coder",
      "--model",
      "b=sweep-next-edit",
      "--limit",
      "5",
      "--only",
      "gcd",
      "--arms",
      "infill",
      "--no-filters",
    ]);
    assert.deepEqual(o.models, [
      { name: "a", format: "qwen2.5-coder" },
      { name: "b", format: "sweep-next-edit" },
    ]);
    assert.equal(o.limit, 5);
    assert.equal(o.only, "gcd");
    assert.deepEqual(o.arms, ["infill"]);
    assert.equal(o.filters, false);
    assert.deepEqual(parseExecArgs(["--model", "plain", "--seeds", "3"]).models, [{ name: "plain" }]);
    assert.equal(parseExecArgs(["--seeds", "3"]).seeds, 3);
    assert.throws(() => parseExecArgs(["--model", "=x"]), /NAME or NAME=FORMAT/);
    assert.throws(() => parseExecArgs(["--model", "a=nonsense"]), /unknown/i);
    assert.throws(() => parseExecArgs(["--arms", "nonsense"]), /unknown arm/);
    assert.throws(() => parseExecArgs(["--wat"]), /unknown option/);
  });

  test("a limit takes tasks spread through the suite, of each kind", () => {
    assert.deepEqual(spread([1, 2, 3, 4, 5, 6], 3), [1, 3, 5]);
    assert.deepEqual(spread([1, 2], 5), [1, 2]);
    assert.equal(spread([1, 2, 3], undefined).length, 3);
    const all = planTasks(suite, {});
    const some = planTasks(suite, { limit: 4 });
    assert.equal(some.fim.length, 12);
    assert.equal(some.edits.length, 12, "four of each of the three kinds");
    assert.ok(all.fim.length > some.fim.length);
    assert.deepEqual(
      planTasks(suite, { only: "gcd/" }).fim.map((t) => t.id),
      ["gcd/fim1", "gcd/fim2"],
    );
  });
});
