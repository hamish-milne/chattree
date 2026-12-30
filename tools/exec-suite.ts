/**
 * The tasks of `tools/exec-bench.ts`: small JavaScript modules (`tools/exec-suite/*.fn`) with tests, from which two kinds of task are made and
 * both are judged by running the result, not by comparing it with a reference text, since many different texts are right.
 *
 * - **fill-in-the-middle**: a span marked `⟦ ... ⟧` in the module is taken out, the model writes it again, and the module is run against the
 *   tests. A module with two marked spans makes two tasks (the other span is put back each time).
 * - **next edit**: the module as it was is the reference. The person has made the first part of a change (renamed a variable at its declaration, or
 *   changed a function's parameters or return value) and the rest of the module has not caught up, so it no longer works. The model is shown the
 *   change and the file and writes the lines again; the result must give the reference's outputs.
 *
 * A file starts with `//! key value` lines, which are not part of the module: `entry` (the function the tests call), `tests` (a JavaScript array of
 * argument lists), `rename OLD NEW` (any number: one task each), and for edits written by hand `change OLD ==> NEW` (what the person did first) and
 * `follow OLD ==> NEW` (what has to follow: every place the text occurs); `\n` in those is a line break. The expected outputs are not written down: they are what the
 * module gives with the spans in place, so the tests can only be wrong in what they cover, never in the figures.
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { recentChangeOf, type RecentChange } from "../providers/completion/index.ts";

export { recentChangeOf };

const run = promisify(execFile);
const RUNNER = new URL("./exec-runner.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
export const SUITE_DIR = new URL("./exec-suite/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

export type Outcome =
  | { kind: "ok"; results: string[] }
  | { kind: "syntax"; message: string }
  | { kind: "timeout" }
  | { kind: "crash"; message: string };

/**
 * Run the module's tests: each result is the JSON of what the call returned, or `throws NAME`. Done in a child process that may not touch files or
 * start others (node's permission model), in a context that has no process or network, and under a time limit: enough for code a local model wrote
 * for a test, not a defence against code written to attack.
 */
export async function runTests(source: string, entry: string, tests: string, timeoutMs = 3000): Promise<Outcome> {
  const payload = JSON.stringify({ source, entry, tests, timeout: timeoutMs });
  try {
    const child = run(process.execPath, ["--permission", "--allow-fs-read=" + RUNNER, "--no-warnings", RUNNER], {
      timeout: timeoutMs + 5000,
      maxBuffer: 1024 * 1024,
    });
    child.child.stdin?.end(payload);
    const { stdout } = await child;
    return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Outcome;
  } catch (e) {
    return { kind: "crash", message: e instanceof Error ? e.message.slice(0, 200) : String(e) };
  }
}

export interface Hole {
  /** Where the span starts and ends in the reference. */
  start: number;
  end: number;
  text: string;
}

export interface Spec {
  id: string;
  entry: string;
  tests: string;
  /** The module with the spans in place and no markers. */
  reference: string;
  holes: Hole[];
  renames: [from: string, to: string][];
  change: [old: string, replacement: string][];
  follow: [old: string, replacement: string][];
  /**
   * For a cross-file edit task: what the person changed in a context file (`name`, the text it had and the text it has now: the context
   * file holds the new text). The module is written for the new state, so it is `stale` until its own lines are brought up to date.
   */
  upstream: { name: string; was: string; now: string }[];
  /** For a cross-file edit task: how the module still says it before the model brings it up to date, as `[what it says now, what it said]`. */
  stale: [fixed: string, stale: string][];
  /** Other files the module uses without defining (run before it, and what a model may be shown). */
  context: ExecContext[];
  /**
   * Code that runs before the module and is never shown to a model: it breaks a function of the platform, so that an answer that uses it
   * fails, and the note says not to.
   */
  prelude?: string | undefined;
  /** A convention of the project that the right answer follows, which nothing in the module says. */
  notes?: string | undefined;
  /** For a span (1-based): an answer that is plausible without the context or the notes, and wrong. */
  wrong: Map<number, string>;
}

export interface ExecContext {
  path: string;
  text: string;
}

export type ExecSet = "single" | "cross" | "notes" | "broken";

/** Which part of the suite a module belongs to, by its name. */
export const setOf = (id: string): ExecSet =>
  id.startsWith("cross-") ? "cross" : id.startsWith("notes-") ? "notes" : id.startsWith("broken-") ? "broken" : "single";

const OPEN = "⟦";
const CLOSE = "⟧";

/** Take the markers out of a module's text, noting where each span was. */
export function parseHoles(source: string): { reference: string; holes: Hole[] } {
  let reference = "";
  const holes: Hole[] = [];
  let at = 0;
  for (;;) {
    const open = source.indexOf(OPEN, at);
    if (open < 0) break;
    const close = source.indexOf(CLOSE, open);
    if (close < 0) throw new Error("a span is not closed");
    reference += source.slice(at, open);
    const text = source.slice(open + 1, close);
    holes.push({ start: reference.length, end: reference.length + text.length, text });
    reference += text;
    at = close + 1;
  }
  return { reference: reference + source.slice(at), holes };
}

const unescape = (s: string): string => s.replace(/\\n/g, "\n");
const pair = (v: string): [string, string] => {
  const i = v.indexOf(" ==> ");
  if (i < 0) throw new Error(`needs OLD ==> NEW: ${v}`);
  return [unescape(v.slice(0, i)), unescape(v.slice(i + 5))];
};

export function parseSpec(id: string, text: string, contexts: Readonly<Record<string, string>> = {}): Spec {
  const header = new Map<string, string[]>();
  const body: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\/\/! (\w+) (.*)$/.exec(line);
    if (m === null) body.push(line);
    else header.set(m[1] as string, [...(header.get(m[1] as string) ?? []), m[2] as string]);
  }
  const one = (k: string): string => {
    const v = header.get(k)?.[0];
    if (v === undefined) throw new Error(`${id}: no ${k}`);
    return v;
  };
  const { reference, holes } = parseHoles(body.join("\n"));
  return {
    id,
    entry: one("entry"),
    tests: one("tests"),
    reference,
    holes,
    renames: (header.get("rename") ?? []).map((r) => {
      const [from, to] = r.split(" ");
      if (from === undefined || to === undefined) throw new Error(`${id}: rename needs two names`);
      return [from, to];
    }),
    change: (header.get("change") ?? []).map(pair),
    follow: (header.get("follow") ?? []).map(pair),
    upstream: (header.get("upstream") ?? []).map((u) => {
      const space = u.indexOf(" ");
      if (space < 0) throw new Error(`${id}: upstream needs NAME OLD ==> NEW`);
      const [was, now] = pair(u.slice(space + 1));
      return { name: u.slice(0, space), was, now };
    }),
    stale: (header.get("stale") ?? []).map(pair),
    context: (header.get("context") ?? []).map((name) => {
      const t = contexts[name];
      if (t === undefined) throw new Error(`${id}: no context file ${name}`);
      return { path: `${name}.js`, text: t };
    }),
    notes: header.get("notes")?.[0],
    prelude: header.get("prelude")?.[0],
    wrong: new Map(
      (header.get("wrong") ?? []).map((w) => {
        const m = /^(\d+) ==> (.*)$/.exec(w);
        if (m === null) throw new Error(`${id}: wrong needs N ==> TEXT`);
        return [Number(m[1]), unescape(m[2] as string)];
      }),
    ),
  };
}

export async function loadSuite(dir = SUITE_DIR): Promise<Spec[]> {
  const all = await readdir(dir);
  const contexts: Record<string, string> = {};
  for (const n of all.filter((x) => x.endsWith(".ctx"))) contexts[n.slice(0, -4)] = await readFile(join(dir, n), "utf8");
  const names = all.filter((n) => n.endsWith(".fn")).sort();
  return Promise.all(names.map(async (n) => parseSpec(n.slice(0, -3), await readFile(join(dir, n), "utf8"), contexts)));
}

/**
 * What is run: the files the module uses, then the module. They are one script, so a line of the module that imports one of those files
 * (`import { x } from "./repo.js"`, `const { x } = require("./repo")`) is dropped: the names are already in scope, and the import is what
 * a person would write in a project with modules, so it must not count against a model that adds it.
 */
export const fullSource = (spec: Spec, module: string): string => {
  const names = spec.context.map((c) => c.path.replace(/\.js$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const body =
    names.length === 0
      ? module
      : module
          .split("\n")
          .filter((l) => !isImportOf(l, names))
          .join("\n");
  return [...(spec.prelude === undefined ? [] : [spec.prelude]), ...spec.context.map((c) => c.text), body].join("\n");
};

/** A one-line import or require of `./name` or `./name.js` for one of the (escaped) names. */
function isImportOf(line: string, names: string[]): boolean {
  const target = `["']\\./(?:${names.join("|")})(?:\\.js)?["']`;
  return new RegExp(
    `^\\s*(?:import\\b.*\\bfrom\\s*${target}|import\\s*${target}|(?:const|let|var)\\b.*=\\s*require\\(\\s*${target}\\s*\\))\\s*;?\\s*$`,
  ).test(line);
}

// ---- fill-in-the-middle tasks -------------------------------------------------------------------------------------

export type ExecKind = "line" | "mid-line" | "block";

export interface ExecFimTask {
  id: string;
  spec: string;
  kind: ExecKind;
  path: string;
  prefix: string;
  suffix: string;
  /** What was taken out. */
  expected: string;
  set: ExecSet;
  context: ExecContext[];
  notes?: string | undefined;
}

export function fimTasksOf(spec: Spec): ExecFimTask[] {
  return spec.holes.map((h, i) => {
    const prefix = spec.reference.slice(0, h.start);
    const lineStart = prefix.lastIndexOf("\n") + 1;
    const kind: ExecKind = h.text.includes("\n") ? "block" : prefix.slice(lineStart).trim() === "" ? "line" : "mid-line";
    return {
      id: `${spec.id}/fim${i + 1}`,
      spec: spec.id,
      kind,
      path: `${spec.id}.js`,
      prefix,
      suffix: spec.reference.slice(h.end),
      expected: h.text,
      set: setOf(spec.id),
      context: spec.context,
      notes: spec.notes,
    };
  });
}

// ---- next-edit tasks ----------------------------------------------------------------------------------------------

export interface ExecEditTask {
  id: string;
  spec: string;
  kind: "rename" | "call-site" | "cross-file";
  path: string;
  /** The module as the person has it, the first part of the change made. */
  stale: string;
  /** The module before the person's last edit (for a format that is shown both); for a cross-file task, as it is: the edit was to another file. */
  before: string;
  /** For a cross-file task: the other files as they are now, which `recent` changed. The module is graded against these. */
  context: ExecContext[];
  /** The module with the whole change made. */
  after: string;
  /** Just after what the person typed. */
  cursor: number;
  recent: RecentChange;
  /** Lines below the cursor's that the change reaches, and so how far the block the model rewrites has to go (at least 10, the usual). */
  linesAfter: number;
}

/** How many lines below the cursor's the last difference between the two texts is. */
function reach(stale: string, after: string, cursor: number): number {
  const a = stale.split("\n");
  const b = after.split("\n");
  const cursorLine = stale.slice(0, cursor).split("\n").length - 1;
  let last = cursorLine;
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) last = Math.max(last, i);
  return Math.max(10, last - cursorLine + 1);
}

const isComment = (line: string): boolean => line.trimStart().startsWith("//");

function renameTask(spec: Spec, from: string, to: string): ExecEditTask {
  const re = new RegExp(`\\b${from}\\b`, "g");
  const lines = spec.reference.split("\n");
  let first = true;
  let cursor = -1;
  let offset = 0;
  const stale: string[] = [];
  const after: string[] = [];
  for (const line of lines) {
    if (isComment(line) || !re.test(line)) {
      stale.push(line);
      after.push(line);
    } else {
      re.lastIndex = 0;
      after.push(line.replace(re, to));
      if (first) {
        first = false;
        const m = re.exec(line);
        re.lastIndex = 0;
        const at = m?.index ?? 0;
        stale.push(line.slice(0, at) + to + line.slice(at + from.length));
        cursor = offset + at + to.length;
      } else stale.push(line);
    }
    offset += line.length + 1;
    re.lastIndex = 0;
  }
  if (cursor < 0) throw new Error(`${spec.id}: ${from} is not in the module`);
  const path = `${spec.id}.js`;
  const staleText = stale.join("\n");
  return {
    id: `${spec.id}/rename-${from}`,
    spec: spec.id,
    kind: "rename",
    path,
    stale: staleText,
    before: spec.reference,
    context: [],
    after: after.join("\n"),
    cursor,
    recent: recentChangeOf(path, spec.reference, staleText),
    linesAfter: reach(staleText, after.join("\n"), cursor),
  };
}

function once(text: string, old: string, replacement: string, id: string): string {
  const i = text.indexOf(old);
  if (i < 0 || text.indexOf(old, i + 1) >= 0) throw new Error(`${id}: ${JSON.stringify(old)} must be in the module exactly once`);
  return text.slice(0, i) + replacement + text.slice(i + old.length);
}

function handTask(spec: Spec): ExecEditTask {
  let stale = spec.reference;
  let cursor = 0;
  for (const [old, replacement] of spec.change) {
    stale = once(stale, old, replacement, spec.id);
    cursor = Math.max(cursor, stale.indexOf(replacement) + replacement.length);
  }
  let after = stale;
  for (const [old, replacement] of spec.follow) {
    if (!after.includes(old)) throw new Error(`${spec.id}: ${JSON.stringify(old)} is not in the module`);
    after = after.replaceAll(old, replacement);
  }
  const path = `${spec.id}.js`;
  return {
    id: `${spec.id}/call-site`,
    spec: spec.id,
    kind: "call-site",
    path,
    stale,
    before: spec.reference,
    context: [],
    after,
    cursor,
    recent: recentChangeOf(path, spec.reference, stale),
    linesAfter: reach(stale, after, cursor),
  };
}

/**
 * The person changed another file and has now opened this module, which still says what the other file used to: the model is shown the change
 * to the other file (a change of a file the session holds, with that file's path) and has to bring the module's lines up to date. The cursor is
 * at the end of the first line that is out of date, where the person has put it.
 */
function crossTask(spec: Spec): ExecEditTask {
  const names = [...new Set(spec.upstream.map((u) => u.name))];
  const name = names[0];
  const file = spec.context.find((c) => c.path === `${name}.js`);
  if (names.length !== 1 || name === undefined || file === undefined)
    throw new Error(`${spec.id}: upstream must change one file, which the module has as its context`);
  let was = file.text;
  for (const u of spec.upstream) was = once(was, u.now, u.was, spec.id);
  let stale = spec.reference;
  for (const [fixed, old] of spec.stale) {
    if (!stale.includes(fixed)) throw new Error(`${spec.id}: ${JSON.stringify(fixed)} is not in the module`);
    stale = stale.replaceAll(fixed, old);
  }
  const now = stale.split("\n");
  const fixedLines = spec.reference.split("\n");
  const first = now.findIndex((l, i) => l !== fixedLines[i]);
  if (first < 0) throw new Error(`${spec.id}: the module is the same before and after`);
  const cursor = now.slice(0, first + 1).join("\n").length;
  const path = `${spec.id}.js`;
  return {
    id: `${spec.id}/cross-file`,
    spec: spec.id,
    kind: "cross-file",
    path,
    stale,
    before: stale,
    context: spec.context,
    after: spec.reference,
    cursor,
    recent: recentChangeOf(file.path, was, file.text),
    linesAfter: reach(stale, spec.reference, cursor),
  };
}

export function editTasksOf(spec: Spec): ExecEditTask[] {
  const tasks = spec.renames.map(([from, to]) => renameTask(spec, from, to));
  if (spec.change.length > 0) tasks.push(handTask(spec));
  if (spec.upstream.length > 0) tasks.push(crossTask(spec));
  return tasks;
}

/** Put the lines the model wrote in place of lines `[start, end)` (0-based) of the text. */
export function applyLines(text: string, start: number, end: number, replacement: string): string {
  const lines = text.split("\n");
  const body = replacement.endsWith("\n") ? replacement.slice(0, -1) : replacement;
  return [...lines.slice(0, start), ...(replacement === "" ? [] : body.split("\n")), ...lines.slice(end)].join("\n");
}

// ---- grading ------------------------------------------------------------------------------------------------------

export type Verdict = "pass" | "wrong" | "syntax" | "timeout" | "crash";

const referenceCache = new Map<string, Promise<Outcome>>();

/** What the reference gives: the outputs a candidate has to match. */
export function referenceOutcome(spec: Spec): Promise<Outcome> {
  let o = referenceCache.get(spec.id);
  if (o === undefined) {
    o = runTests(fullSource(spec, spec.reference), spec.entry, spec.tests);
    referenceCache.set(spec.id, o);
  }
  return o;
}

export async function grade(spec: Spec, candidate: string): Promise<Verdict> {
  const want = await referenceOutcome(spec);
  if (want.kind !== "ok") throw new Error(`${spec.id}: the reference does not run (${want.kind})`);
  const got = await runTests(fullSource(spec, candidate), spec.entry, spec.tests);
  if (got.kind !== "ok") return got.kind;
  return got.results.length === want.results.length && got.results.every((r, i) => r === want.results[i]) ? "pass" : "wrong";
}

/** The module with the model's text where the span was. */
export function withFill(spec: Spec, task: ExecFimTask, text: string): string {
  return task.prefix + text + task.suffix;
}
