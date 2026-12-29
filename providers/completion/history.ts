/**
 * The person's recent edits as the next-edit formats are shown them: what the editor reports as it happens (the text of a file before a change and
 * after it) becomes a short list of line changes, oldest first. Typing in one place is one change, not one for every key; an edit that undoes
 * the last is no change; a change the person's own suggestion made, or that they rejected, says so, because a format treats those differently
 * from a direction the person gave. `tools/exec-suite.ts` builds the bench's changes with the same `recentChangeOf`.
 */
import type { RecentChange, TextEdit } from "./format.ts";
import type { InstructChange } from "./instruct.ts";

/** The change between two texts: the lines that differ, numbered from 1 in the new text. */
export function recentChangeOf(path: string, before: string, after: string): RecentChange {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return {
    path,
    start: head + 1,
    end: Math.max(head + 1, b.length - tail),
    original: a.slice(head, a.length - tail).join("\n"),
    updated: b.slice(head, b.length - tail).join("\n"),
  };
}

export interface EditHistoryOptions {
  /** How many changes are kept (default 8; the oldest go first). */
  max?: number | undefined;
  /** A change this long after the last, or later, is a new one even in the same place (default 2,000 ms). */
  mergeMs?: number | undefined;
  /** A change older than this is forgotten (default ten minutes). */
  maxAgeMs?: number | undefined;
}

interface Entry {
  path: string;
  /** The file before the first edit of this change, and after the last. */
  before: string;
  after: string;
  at: number;
  source: InstructChange["source"];
}

export class EditHistory {
  readonly #entries: Entry[] = [];
  readonly #max: number;
  readonly #mergeMs: number;
  readonly #maxAgeMs: number;

  constructor(o: EditHistoryOptions = {}) {
    this.#max = o.max ?? 8;
    this.#mergeMs = o.mergeMs ?? 2000;
    this.#maxAgeMs = o.maxAgeMs ?? 600_000;
  }

  /** The file `path` went from `before` to `after` at time `at` (ms); `source` says who changed it (default: the person). */
  record(path: string, before: string, after: string, at: number, source: InstructChange["source"] = "user"): void {
    if (before === after) return;
    const last = this.#entries.at(-1);
    if (last !== undefined && last.path === path && last.source === source && at - last.at < this.#mergeMs && last.after === before) {
      const was = recentChangeOf(path, last.before, last.after);
      const step = recentChangeOf(path, before, after);
      // The edit is a continuation if it is in, or next to, the lines the last change left: typing on, and not an edit elsewhere.
      const near = step.start <= was.end + 1 && step.end >= was.start - 1;
      if (near) {
        if (last.before === after) this.#entries.pop();
        else this.#entries[this.#entries.length - 1] = { ...last, after, at };
        return;
      }
    }
    this.#entries.push({ path, before, after, at, source });
    while (this.#entries.length > this.#max) this.#entries.shift();
  }

  /** The changes still worth showing as of `now`, oldest first. */
  changes(now: number): InstructChange[] {
    return this.#entries
      .filter((e) => now - e.at <= this.#maxAgeMs)
      .map((e) => ({ ...recentChangeOf(e.path, e.before, e.after), source: e.source }));
  }

  /** The text of the file as it was before the latest change in it, for a format that is shown both. */
  before(path: string): string | undefined {
    return this.#entries.findLast((e) => e.path === path)?.before;
  }

  clear(): void {
    this.#entries.length = 0;
  }
}

const linesOf = (s: string): string[] => (s === "" ? [] : s.split("\n"));
const sameLine = (a: string | undefined, b: string | undefined): boolean =>
  a !== undefined && b !== undefined && a.trimEnd() === b.trimEnd();
const sameLines = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((l, i) => sameLine(l, b[i]));

/**
 * The edits with those that turn back a change the person just made taken out, and those that were taken out. A model that sees a half-made rename
 * (the name changed here, not yet elsewhere) sometimes proposes the old name back on the line that was just changed; that is not a next edit, it is
 * the person's own work undone, and they can undo it themselves. An edit is one that reverts when the lines it replaces are the lines a change made
 * and the lines it writes are the lines that change replaced, compared by text and not by line number, which moves. One edit that does this for some
 * of its lines and not others is split, and only those lines are taken out. `changes` are the person's (their own, or a suggestion they took):
 * a change they rejected says nothing about what they want.
 */
export function withoutReverts(
  text: string,
  edits: readonly TextEdit[],
  changes: readonly RecentChange[],
): { edits: TextEdit[]; reverted: TextEdit[] } {
  const kept: TextEdit[] = [];
  const reverted: TextEdit[] = [];
  const made = changes.map((c) => ({
    was: linesOf(c.original),
    now: linesOf(c.updated),
  }));
  const undone = (removed: string[], added: string[]): boolean =>
    removed.length + added.length > 0 && made.some((c) => sameLines(removed, c.now) && sameLines(added, c.was));
  const undoneLine = (removed: string, added: string): boolean =>
    made.some((c) => c.was.length === c.now.length && c.now.some((n, m) => sameLine(n, removed) && sameLine(c.was[m], added)));
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineAt = (offset: number): number => starts.findLastIndex((s) => s <= offset);
  const lineEnd = (i: number): number => (i + 1 < starts.length ? (starts[i + 1] ?? text.length) - 1 : text.length);

  for (const e of edits) {
    if (made.length === 0) {
      kept.push(e);
      continue;
    }
    // The edit as whole lines, less the lines at either end it leaves as they are.
    const first = lineAt(e.start);
    const last = lineAt(e.end);
    const before = text.slice(starts[first] ?? 0, e.start);
    const removed = text.slice(starts[first] ?? 0, lineEnd(last)).split("\n");
    const added = (before + e.text + text.slice(e.end, lineEnd(last))).split("\n");
    let head = 0;
    while (head < removed.length && head < added.length && removed[head] === added[head]) head++;
    let tail = 0;
    while (
      tail < removed.length - head &&
      tail < added.length - head &&
      removed[removed.length - 1 - tail] === added[added.length - 1 - tail]
    )
      tail++;
    const out = removed.slice(head, removed.length - tail);
    const into = added.slice(head, added.length - tail);
    const lines = out.length === into.length ? out.map((l, i) => ({ l, a: into[i] ?? "", at: first + head + i })) : [];
    const changed = lines.filter((x) => !sameLine(x.l, x.a));
    const gone = changed.filter((x) => undoneLine(x.l, x.a));
    if (gone.length > 0 && gone.length < changed.length) {
      // Line by line: a change in one line says nothing of its neighbour.
      for (const x of changed)
        (gone.includes(x) ? reverted : kept).push({
          start: starts[x.at] ?? 0,
          end: lineEnd(x.at),
          text: x.a,
        });
    } else (gone.length > 0 || undone(out, into) ? reverted : kept).push(e);
  }
  return { edits: kept, reverted };
}
