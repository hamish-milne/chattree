/**
 * What the edit-session panel shows: the timeline of one session, as rows, newest first. A change is a row of the kind of who made it
 * (the person, a suggestion, something outside the editor, going back), a file added or removed is a row between the changes it came
 * between, and the start closes the list. A row says whether a prompt is made from it (`inWindow`) and the point in the session going
 * back to it means.
 */
import { lineHunk, type EditSession, type LedgerEntry } from "../providers/completion/index.ts";
import type { MultiFileSupport } from "./completions.ts";
import type { PanelFile, PanelRow, PanelState } from "../ui/model/session-panel.ts";

/** How many rows are sent: a session can hold ten thousand changes. */
export const MAX_ROWS = 300;

export interface PanelInput {
  /** The file in front, and the session it has. */
  active: string | undefined;
  session: EditSession | undefined;
  /** The paths of the files that are open, and how to show each. */
  open: readonly string[];
  name: (path: string) => string;
  several: MultiFileSupport;
  now: number;
}

interface Summary {
  added: number;
  removed: number;
  text: string;
  line: number;
}

const summaries = new WeakMap<LedgerEntry, Summary>();
const summarize = (e: LedgerEntry): Summary => {
  let s = summaries.get(e);
  if (s === undefined) {
    const h = lineHunk(e.before, e.after);
    s = { added: h.ins.length, removed: h.del.length, text: (h.ins[0] ?? h.del[0] ?? "").trim().slice(0, 120), line: h.line + 1 };
    summaries.set(e, s);
  }
  return s;
};

export function panelState(i: PanelInput): PanelState {
  const file = (path: string, open: boolean): PanelFile => ({ path, name: i.name(path), open });
  const s = i.session;
  const members = new Set(s?.files ?? []);
  const open = new Set(i.open);
  const base: PanelState = {
    active: i.active,
    session: s === undefined ? undefined : { id: s.id, paused: s.state === "paused" },
    files: [...members].map((p) => file(p, open.has(p))),
    rows: [],
    hidden: 0,
    addable: i.open.filter((p) => !members.has(p)).map((p) => file(p, true)),
    several: i.several.ok ? { ok: true } : { ok: false, reason: i.several.reason },
  };
  if (s === undefined) return base;

  const inWindow = s.windowIds(i.now);
  const last = s.ledger.at(-1)?.id ?? 0;
  const rows: PanelRow[] = [];
  const event = (e: (typeof s.events)[number], n: number): PanelRow => ({
    key: `m${n}`,
    kind: e.in ? "join" : "leave",
    path: e.path,
    at: e.at,
    added: 0,
    removed: 0,
    text: "",
    line: 0,
    member: members.has(e.path),
    inWindow: false,
    point: undefined,
  });
  // Oldest first: the events that came before every change, then each change with the events that came after it.
  const events = s.events.map((e, n) => ({ e, n }));
  const firstId = s.ledger[0]?.id ?? 0;
  for (const { e, n } of events) if (e.after < firstId || s.ledger.length === 0) rows.push(event(e, n));
  for (const e of s.ledger) {
    const kind = e.source ?? "user";
    // A suggestion rejected is a signal for the prompt, and no change to the file: it has no row.
    if (kind !== "rejected") {
      const member = members.has(e.path);
      rows.push({
        key: `e${e.id}`,
        kind,
        path: e.path,
        at: e.at,
        ...summarize(e),
        member,
        inWindow: inWindow.has(e.id),
        point: member && e.id < last ? e.id : undefined,
      });
    }
    for (const { e: ev, n } of events) if (ev.after === e.id && e.id >= firstId) rows.push(event(ev, n));
  }
  rows.reverse();
  const cut = rows.slice(0, MAX_ROWS);
  const hidden = rows.length - cut.length;
  const start: PanelRow = {
    key: "start",
    kind: "start",
    path: "",
    at: 0,
    added: 0,
    removed: 0,
    text: "",
    line: 0,
    member: true,
    inWindow: false,
    point: s.ledger.length > 0 && hidden === 0 ? 0 : undefined,
  };
  return { ...base, rows: [...cut, start], hidden };
}

/** The smallest single replacement that turns `from` into `to`: the offsets in `from` it replaces, and what it puts there. */
export function minimalChange(from: string, to: string): { start: number; end: number; text: string } {
  const max = Math.min(from.length, to.length);
  let a = 0;
  while (a < max && from[a] === to[a]) a++;
  let b = 0;
  while (b < max - a && from[from.length - 1 - b] === to[to.length - 1 - b]) b++;
  return { start: a, end: from.length - b, text: to.slice(a, to.length - b) };
}
