/**
 * An edit session: the person's edits to a set of files as the editor reports them (the text of a file before a change and after it), kept in
 * order in a ledger, and the short window of the latest of them that a next-edit format is shown (`changes`). The two are apart because they
 * have different jobs: the window forgets, by count and by age, so that a prompt is made of what the person is doing now; the ledger keeps
 * what happened, for a timeline and, later, for going back to a point in it.
 *
 * Typing in one place is one change, not one for every key; an edit that undoes the last is no change; a change a suggestion made says so
 * (`source`), because a format treats it differently from a direction the person gave. A session is `active` (it takes the edits it is told of),
 * `paused` (it keeps what it has and takes no more: its files are not open) or `closed` (finished: it has nothing and takes nothing, and a closed
 * session is a deleted one). A session has files, the ones whose changes it takes: a file joins by being added or by being edited, and leaves
 * by being removed, and a file that left keeps its past changes in the ledger but is no longer in the window. Nothing here knows the editor, the disk or which files belong to which session; what writes a session to disk
 * (`app/session-store.ts`) follows it through `subscribe` and takes the changes that can no longer change with `drain`.
 */
import { recentChangeOf } from "./history.ts";
import type { InstructChange } from "./instruct.ts";

/** One change in a ledger: the file before the first edit of it, and after the last. */
export interface LedgerEntry {
  /** From 1, in the order the changes were first made, and never reused in a session. */
  id: number;
  path: string;
  before: string;
  after: string;
  /** When the last edit of the change was made (ms). */
  at: number;
  source: InstructChange["source"];
}

export interface EditSessionOptions {
  /** Default: a random id. */
  id?: string | undefined;
  /** How many of the latest changes the window holds (default 8). */
  max?: number | undefined;
  /** A change this long after the last, or later, is a new one even in the same place (default 2,000 ms). */
  mergeMs?: number | undefined;
  /** A change older than this is not in the window (default ten minutes). */
  maxAgeMs?: number | undefined;
  /** How many changes the ledger keeps before it lets the oldest go (default 10,000). */
  keep?: number | undefined;
  /** How many characters the ledger keeps, in the text after each change (default 20 million: tens of megabytes), before it lets the oldest go. */
  keepChars?: number | undefined;
}

/** A file joining a session or leaving it by being added or removed, and where in the ledger that was: after the change with id `after` (0: before all). */
export interface MemberEvent {
  path: string;
  in: boolean;
  at: number;
  after: number;
}

/** What going back to a point does to each file that is not already as it was then; or why it cannot be done. */
export type RevertPlan = { ok: true; files: { path: string; from: string; to: string }[] } | { ok: false; path: string; reason: string };

export type SessionChange = "edit" | "files" | "state" | "renaming" | "renamed";

export type EditSessionState = "active" | "paused" | "closed";

export class EditSession {
  readonly id: string;
  readonly #entries: LedgerEntry[] = [];
  readonly #max: number;
  readonly #mergeMs: number;
  readonly #maxAgeMs: number;
  readonly #keep: number;
  readonly #keepChars: number;
  /** The renames so far, oldest first. */
  readonly #renames: { from: string; to: string }[] = [];
  #state: EditSessionState = "active";
  readonly #files = new Set<string>();
  readonly #events: MemberEvent[] = [];
  /** Changes up to this id are not joined by a later edit: written down (`#drained`), or a file joined or left after them. */
  #sealed = 0;
  #next = 1;
  /** The id of the last change handed out by `drain`: that one and the ones before are written down, and are not changed again. */
  #drained = 0;
  readonly #listeners = new Set<(what: SessionChange) => void>();

  constructor(o: EditSessionOptions = {}) {
    this.id = o.id ?? crypto.randomUUID();
    this.#max = o.max ?? 8;
    this.#mergeMs = o.mergeMs ?? 2000;
    this.#maxAgeMs = o.maxAgeMs ?? 600_000;
    this.#keep = o.keep ?? 10_000;
    this.#keepChars = o.keepChars ?? 20_000_000;
  }

  /** A session as it was kept: the ledger (as `ledger` gave it) and the state. The changes in it count as drained. */
  static restore(
    kept: {
      id: string;
      state: "active" | "paused";
      entries: readonly LedgerEntry[];
      files: Iterable<string>;
      events?: readonly MemberEvent[];
    },
    o: EditSessionOptions = {},
  ): EditSession {
    const s = new EditSession({ ...o, id: kept.id });
    for (const f of kept.files) s.#files.add(f);
    s.#entries.push(...kept.entries.slice(-s.#keep));
    s.#trim();
    s.#next = (s.#entries.at(-1)?.id ?? 0) + 1;
    s.#drained = s.#next - 1;
    s.#sealed = s.#drained;
    s.#events.push(...(kept.events ?? []));
    s.#state = kept.state;
    return s;
  }

  get state(): EditSessionState {
    return this.#state;
  }

  /** The files the session takes changes of. */
  get files(): ReadonlySet<string> {
    return this.#files;
  }

  /** When files joined and left by being added and removed, oldest first (a file that joined by being edited is not here). */
  get events(): readonly MemberEvent[] {
    return this.#events;
  }

  #event(path: string, joined: boolean, at: number): void {
    const after = this.#entries.at(-1)?.id ?? 0;
    // The changes before it are not joined by an edit after it: the timeline has them on either side.
    this.#sealed = Math.max(this.#sealed, after);
    this.#events.push({ path, in: joined, at, after });
    this.#notify("files");
  }

  /** Take the changes of a file from now on (`at`: when, ms; default now). Returns whether it was not one already; nothing happens to a closed session. */
  addFile(path: string, at: number = Date.now()): boolean {
    if (this.#state === "closed" || this.#files.has(path)) return false;
    this.#files.add(path);
    this.#event(path, true, at);
    return true;
  }

  /** Take the changes of a file without it being an event: the file the session was made for. */
  adopt(path: string): void {
    if (this.#state !== "closed") this.#files.add(path);
  }

  /** Stop taking the changes of a file (what it has done stays in the ledger). Returns whether it was one. */
  removeFile(path: string, at: number = Date.now()): boolean {
    if (!this.#files.delete(path)) return false;
    this.#event(path, false, at);
    return true;
  }

  /** How long after its last edit a change can still take another: until then it is not settled. */
  get mergeMs(): number {
    return this.#mergeMs;
  }

  /** Whether there are changes `drain` has not given yet. */
  get undrained(): boolean {
    return (this.#entries.at(-1)?.id ?? 0) > this.#drained;
  }

  /**
   * Call `listener` after every change to the session, until the function returned is called, with what changed: `edit` (a change was made or
   * extended; a file that joins by being edited is not told of separately), `files` (a file was added or removed), `state`.
   */
  subscribe(listener: (what: SessionChange) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #notify(what: SessionChange): void {
    for (const l of [...this.#listeners]) {
      try {
        l(what);
      } catch {
        /* a listener must not break the session */
      }
    }
  }

  /**
   * The changes not yet given by an earlier `drain`, oldest first, that can no longer change: all but the latest, which another edit may still
   * join until `mergeMs` after its last edit; with `force`, that one too. A change given here is never changed again.
   */
  drain(now: number, force = false): LedgerEntry[] {
    const last = this.#entries.at(-1);
    const out = this.#entries.filter((e) => e.id > this.#drained && (force || e !== last || now - e.at >= this.#mergeMs));
    const top = out.at(-1);
    if (top !== undefined) this.#drained = top.id;
    return out;
  }

  /** Stop taking edits, keeping what there is. Has no effect on a closed session. */
  pause(): void {
    if (this.#state !== "active") return;
    this.#state = "paused";
    this.#notify("state");
  }

  /** Take edits again. Has no effect on a closed session. */
  resume(): void {
    if (this.#state !== "paused") return;
    this.#state = "active";
    this.#notify("state");
  }

  /** Finish: the ledger is emptied and nothing more is taken. */
  close(): void {
    this.#entries.length = 0;
    this.#files.clear();
    this.#events.length = 0;
    this.#state = "closed";
    this.#notify("state");
  }

  /** Everything the session kept, oldest first. */
  get ledger(): readonly LedgerEntry[] {
    return this.#entries;
  }

  /**
   * The file `path` went from `before` to `after` at time `at` (ms); `source` says who changed it (default: the person). Returns whether the
   * session took it: not when it is paused or closed, nor when nothing changed.
   */
  record(path: string, before: string, after: string, at: number, source: InstructChange["source"] = "user"): boolean {
    if (this.#state !== "active" || before === after) return false;
    const last = this.#entries.at(-1);
    if (
      last !== undefined &&
      last.path === path &&
      last.source === source &&
      last.id > Math.max(this.#drained, this.#sealed) &&
      at - last.at < this.#mergeMs &&
      last.after === before
    ) {
      const was = recentChangeOf(path, last.before, last.after);
      const step = recentChangeOf(path, before, after);
      // The edit is a continuation if it is in, or next to, the lines the last change left: typing on, and not an edit elsewhere.
      const near = step.start <= was.end + 1 && step.end >= was.start - 1;
      if (near) {
        if (last.before === after) this.#entries.pop();
        else this.#entries[this.#entries.length - 1] = { ...last, after, at };
        this.#notify("edit");
        return true;
      }
    }
    this.#files.add(path);
    this.#entries.push({ id: this.#next++, path, before, after, at, source });
    this.#trim();
    this.#notify("edit");
    return true;
  }

  /** Let the oldest changes go while there are too many, or they hold too much text (each holds the file as it was after it). */
  #trim(): void {
    while (this.#entries.length > this.#keep) this.#entries.shift();
    let chars = this.#entries.reduce((n, e) => n + e.after.length, 0);
    while (chars > this.#keepChars && this.#entries.length > 1) chars -= this.#entries.shift()?.after.length ?? 0;
  }

  /** The renames made, oldest first. */
  get renames(): readonly { from: string; to: string }[] {
    return this.#renames;
  }

  /**
   * A file, or every file in a folder, has a new name (the editor moved it): its changes, its place in the session and its joins and leaves go
   * with it. Whoever writes the session down is told before (`renaming`, to write what is settled under the old name) and after (`renamed`).
   * Returns whether anything here had that name.
   */
  rename(from: string, to: string): boolean {
    const moved = (p: string): string | undefined =>
      p === from ? to : p.startsWith(`${from}/`) ? `${to}${p.slice(from.length)}` : undefined;
    if (from === to || this.#state === "closed") return false;
    const had = [...this.#files].some((p) => moved(p) !== undefined) || this.#entries.some((e) => moved(e.path) !== undefined);
    if (!had) return false;
    this.#notify("renaming");
    for (const p of [...this.#files]) {
      const n = moved(p);
      if (n !== undefined) {
        this.#files.delete(p);
        this.#files.add(n);
      }
    }
    for (let i = 0; i < this.#entries.length; i++) {
      const e = this.#entries[i];
      const n = e === undefined ? undefined : moved(e.path);
      if (e !== undefined && n !== undefined) this.#entries[i] = { ...e, path: n };
    }
    for (let i = 0; i < this.#events.length; i++) {
      const e = this.#events[i];
      const n = e === undefined ? undefined : moved(e.path);
      if (e !== undefined && n !== undefined) this.#events[i] = { ...e, path: n };
    }
    this.#renames.push({ from, to });
    this.#notify("renamed");
    return true;
  }

  /** The latest changes of the files that are the session's, as many as the window holds. */
  #window(): LedgerEntry[] {
    return this.#entries.filter((e) => this.#files.has(e.path)).slice(-this.#max);
  }

  /** The window: the latest changes, still worth showing as of `now`, oldest first. */
  changes(now: number): InstructChange[] {
    return this.#window()
      .filter((e) => now - e.at <= this.#maxAgeMs)
      .map((e) => ({ ...recentChangeOf(e.path, e.before, e.after), source: e.source }));
  }

  /** The ids of the changes in the window as of `now`: what a prompt is made from. */
  windowIds(now: number): Set<number> {
    return new Set(
      this.#window()
        .filter((e) => now - e.at <= this.#maxAgeMs)
        .map((e) => e.id),
    );
  }

  /**
   * What going back to just after the change `point` (0: before them all) takes: each file of the session that changed since goes back to its
   * text then, by undoing its changes from the newest. `texts` has the text each file has now. A file that is not as the ledger left it (a change the session did
   * not see) cannot be taken back safely, and nothing is planned.
   */
  revertPlan(point: number, texts: ReadonlyMap<string, string>): RevertPlan {
    const files: { path: string; from: string; to: string }[] = [];
    for (const path of this.#files) {
      const later = this.#entries.filter((e) => e.path === path && e.id > point);
      if (later.length === 0) continue;
      const from = texts.get(path);
      if (from === undefined) return { ok: false, path, reason: `the text of ${path} is not known` };
      let text = from;
      for (const e of later.toReversed()) {
        if (text !== e.after) return { ok: false, path, reason: `${path} is not as the session last saw it` };
        text = e.before;
      }
      if (text !== from) files.push({ path, from, to: text });
    }
    return { ok: true, files };
  }

  /** The text of the file as it was before the latest change in it that the window holds, for a format that is shown both. */
  before(path: string): string | undefined {
    return this.#window().findLast((e) => e.path === path)?.before;
  }
}
