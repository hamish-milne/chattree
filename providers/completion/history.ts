/**
 * Line changes, as the next-edit formats are shown them (`recentChangeOf`: the lines that differ between a file before a change and after it),
 * and a check that a suggestion does not undo one (`withoutReverts`). What keeps the changes as they happen is `EditSession`
 * (`session.ts`). `tools/exec-suite.ts` builds the bench's changes with the same `recentChangeOf`.
 */
import type { RecentChange, TextEdit } from "./format.ts";

/** The lines that differ between two texts, exactly: `line` lines (from 0) are the same at the start, `del` are the lines of `before` after them that are not in `after`, `ins` those that are. */
export interface LineHunk {
  line: number;
  del: string[];
  ins: string[];
}

/** The hunk that makes `after` of `before`; `applyLineHunk(before, lineHunk(before, after)) === after` for any two texts. */
export function lineHunk(before: string, after: string): LineHunk {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { line: head, del: a.slice(head, a.length - tail), ins: b.slice(head, b.length - tail) };
}

/** `text` with the hunk made; undefined if the lines it takes out are not there. */
export function applyLineHunk(text: string, h: LineHunk): string | undefined {
  const lines = text.split("\n");
  const there = lines.slice(h.line, h.line + h.del.length);
  if (there.length !== h.del.length || there.some((l, i) => l !== h.del[i])) return undefined;
  return [...lines.slice(0, h.line), ...h.ins, ...lines.slice(h.line + h.del.length)].join("\n");
}

/** The hunk that undoes `h`, for the text it made. */
export const invertLineHunk = (h: LineHunk): LineHunk => ({ line: h.line, del: h.ins, ins: h.del });

/** The change between two texts: the lines that differ, numbered from 1 in the new text. */
export function recentChangeOf(path: string, before: string, after: string): RecentChange {
  const h = lineHunk(before, after);
  return {
    path,
    start: h.line + 1,
    end: Math.max(h.line + 1, h.line + h.ins.length),
    original: h.del.join("\n"),
    updated: h.ins.join("\n"),
  };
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
