/**
 * The person's recent edits as the next-edit formats are shown them: what the editor reports as it happens (the text of a file before a change and
 * after it) becomes a short list of line changes, oldest first. Typing in one place is one change, not one for every key; an edit that undoes
 * the last is no change; a change the person's own suggestion made, or that they rejected, says so, because a format treats those differently
 * from a direction the person gave. `tools/exec-suite.ts` builds the bench's changes with the same `recentChangeOf`.
 */
import type { RecentChange } from "./format.ts";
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
