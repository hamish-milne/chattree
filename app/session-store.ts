/**
 * Edit sessions on disk: one JSON-lines file for each session (`<dir>/<id>.jsonl`), so a session survives the editor being closed. A session
 * is followed (`attach`) and what it settles is appended, not the whole ledger each time; `restore` reads a file back into a session, and a
 * closed session's file is deleted (closing is deleting). The same append-only, crash-tolerant lines as the request journal (`src/jsonl.ts`).
 *
 * What a file holds, in order:
 *  - `session`: the id and when it began (the first line);
 *  - `file`: the text of a file at the point a run of changes to it begins: its text before its first change, and again whenever a change to
 *    it does not follow from the last (an edit that was not recorded, a session that was paused), so the changes after it can be applied;
 *  - `change`: one change, as the exact lines taken out and put in (not the whole file: a change is a few lines);
 *  - `member`: a file joined the session (or left it): the changes before it stay, and the files the session has are those that joined and did
 *    not leave, with any file that has a change as having joined when it was made;
 *  - `state`: the session was paused, or taken up again.
 * A change is written once it is settled (`EditSession.drain`), so a crash loses the last two seconds of typing and no more. `restore` rewrites the
 * file from what it read, which tidies a torn last line and drops what the ledger no longer keeps.
 *
 * Nothing here chooses where the files go (the editor's storage for the workspace, ideally; never in the working tree, where they would be
 * tracked) or which session to restore: `list` says what there is.
 */
import { Type } from "typebox";
import {
  applyLineHunk,
  EditSession,
  lineHunk,
  type EditSessionOptions,
  type InstructChange,
  type LedgerEntry,
  type MemberEvent,
} from "../providers/completion/index.ts";
import type { Host } from "../src/host.ts";
import { JsonlWriter, readJsonl } from "../src/jsonl.ts";
import { safeParse } from "../src/validate.ts";

type Source = NonNullable<InstructChange["source"]>;

type Line =
  | { t: "session"; v: 1; id: string; created: number }
  | { t: "file"; path: string; text: string }
  | { t: "change"; id: number; path: string; at: number; source: Source; line: number; del: string[]; ins: string[] }
  | { t: "member"; path: string; in: boolean; at?: number; after?: number }
  | { t: "rename"; from: string; to: string }
  | { t: "state"; state: "active" | "paused" };

const lineSchema = Type.Unsafe<Line>(
  Type.Union([
    Type.Object({ t: Type.Literal("session"), v: Type.Literal(1), id: Type.String(), created: Type.Number() }),
    Type.Object({ t: Type.Literal("file"), path: Type.String(), text: Type.String() }),
    Type.Object({
      t: Type.Literal("change"),
      id: Type.Number(),
      path: Type.String(),
      at: Type.Number(),
      source: Type.Union([
        Type.Literal("user"),
        Type.Literal("assistant"),
        Type.Literal("external"),
        Type.Literal("revert"),
        Type.Literal("rejected"),
      ]),
      line: Type.Number(),
      del: Type.Array(Type.String()),
      ins: Type.Array(Type.String()),
    }),
    Type.Object({ t: Type.Literal("rename"), from: Type.String(), to: Type.String() }),
    Type.Object({
      t: Type.Literal("member"),
      path: Type.String(),
      in: Type.Boolean(),
      at: Type.Optional(Type.Number()),
      after: Type.Optional(Type.Number()),
    }),
    Type.Object({ t: Type.Literal("state"), state: Type.Union([Type.Literal("active"), Type.Literal("paused")]) }),
  ]),
);

export interface SessionStoreOptions {
  /** How long after a change is queued it is written (default 250 ms). */
  flushMs?: number | undefined;
  /** Told when writing fails; the session is then no longer kept (default: nothing). */
  onError?: ((error: unknown) => void) | undefined;
  now?: (() => number) | undefined;
}

/** What `attach` gives back: how to make sure what has settled is written, and how to stop following. */
export interface SessionFollow {
  /** Write the changes that have settled, as of now, and wait until they are on disk. With `force`, write the one that may still be joined too. */
  flush(force?: boolean): Promise<void>;
  /** Stop following (a pending write is made first). A closed session stops by itself. */
  stop(): Promise<void>;
}

export interface StoredSession {
  id: string;
  /** When the file was last written (ms), if the host can tell. */
  at: number | undefined;
}

const sourceOf = (c: LedgerEntry): Source => c.source ?? "user";

export class SessionStore {
  readonly #host: Host;
  readonly #dir: string;
  readonly #o: SessionStoreOptions;

  constructor(host: Host, dir: string, o: SessionStoreOptions = {}) {
    this.#host = host;
    this.#dir = dir;
    this.#o = o;
  }

  #file(id: string): string {
    return this.#host.path.join(this.#dir, `${id}.jsonl`);
  }

  /** The sessions on disk, most recently written first. */
  async list(): Promise<StoredSession[]> {
    const names = await this.#host.fs.readdir(this.#dir).catch(() => [] as string[]);
    const found = await Promise.all(
      names
        .filter((n) => n.endsWith(".jsonl"))
        .map(async (n) => ({
          id: n.slice(0, -".jsonl".length),
          at: (await this.#host.fs.stat(this.#host.path.join(this.#dir, n)))?.mtimeMs,
        })),
    );
    return found.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }

  /** Delete a session's file. */
  async delete(id: string): Promise<void> {
    await this.#host.fs.remove(this.#file(id)).catch(() => false);
  }

  /**
   * Follow a session: write what it settles from now on. A session that is new gets its file (the first line); one that came from `restore`
   * already has it. `kept` is what is in the file already (from `restore`): the text each file has there after the changes written.
   */
  attach(session: EditSession, kept?: { texts: ReadonlyMap<string, string> }): SessionFollow {
    const now = this.#o.now ?? Date.now;
    const path = this.#file(session.id);
    const writer = new JsonlWriter(this.#host, path, { flushMs: this.#o.flushMs, onError: this.#o.onError });
    /** The text of each file as the file on disk will have it after the lines written so far. */
    const texts = new Map(kept?.texts);
    /** The files the file on disk says the session has (or had: one that was written as left is no longer in `session.files`). */
    const written = new Set(kept === undefined ? [] : session.files);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finishing: Promise<void> | undefined;
    let began = kept !== undefined;

    const write = (entries: readonly LedgerEntry[]): void => {
      if (!began) {
        began = true;
        writer.write({ t: "session", v: 1, id: session.id, created: now() } satisfies Line);
      }
      for (const e of entries) {
        if (texts.get(e.path) !== e.before) writer.write({ t: "file", path: e.path, text: e.before } satisfies Line);
        const h = lineHunk(e.before, e.after);
        writer.write({ t: "change", id: e.id, path: e.path, at: e.at, source: sourceOf(e), ...h } satisfies Line);
        texts.set(e.path, e.after);
        written.add(e.path);
      }
    };
    /** How many of the session's renames are written. */
    let renamesWritten = kept === undefined ? 0 : session.renames.length;
    /** How many of the session's joins and leaves (by being added and removed) are written. */
    let eventsWritten = kept === undefined ? 0 : session.events.length;
    /** The joins and leaves since the last: after the changes made before them, which a leave must come after. */
    const members = (): void => {
      for (const e of session.events.slice(eventsWritten)) {
        writer.write({ t: "member", path: e.path, in: e.in, at: e.at, after: e.after } satisfies Line);
        if (e.in) written.add(e.path);
        else written.delete(e.path);
      }
      eventsWritten = session.events.length;
      for (const p of session.files)
        if (!written.has(p)) {
          written.add(p);
          writer.write({ t: "member", path: p, in: true } satisfies Line);
        }
      for (const p of [...written])
        if (!session.files.has(p)) {
          written.delete(p);
          writer.write({ t: "member", path: p, in: false } satisfies Line);
        }
    };
    const settle = (force: boolean): void => {
      const due = session.drain(now(), force);
      if (due.length > 0 || !began) write(due);
    };
    const schedule = (): void => {
      if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          if (finishing === undefined) {
            settle(false);
            // The latest change may still be joined: look again when it cannot be.
            if (session.undrained) schedule();
          }
        }, session.mergeMs + 1);
        timer.unref?.();
      }
    };
    const end = (remove: boolean): Promise<void> => {
      finishing ??= (async () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        unsubscribe();
        if (!remove) {
          settle(true);
          members();
        }
        await writer.stop();
        if (remove) await this.delete(session.id);
      })();
      return finishing;
    };
    const unsubscribe = session.subscribe((what) => {
      if (finishing !== undefined) return;
      if (session.state === "closed") void end(true);
      else if (what === "state") {
        settle(true);
        writer.write({ t: "state", state: session.state } satisfies Line);
      } else if (what === "renaming") {
        // What has settled is written under the name it had.
        settle(true);
        members();
      } else if (what === "renamed") {
        for (const r of session.renames.slice(renamesWritten)) {
          writer.write({ t: "rename", from: r.from, to: r.to } satisfies Line);
          const moved = (p: string): string | undefined =>
            p === r.from ? r.to : p.startsWith(`${r.from}/`) ? `${r.to}${p.slice(r.from.length)}` : undefined;
          for (const [p, text] of [...texts]) {
            const n = moved(p);
            if (n !== undefined) {
              texts.delete(p);
              texts.set(n, text);
            }
          }
          for (const p of [...written]) {
            const n = moved(p);
            if (n !== undefined) {
              written.delete(p);
              written.add(n);
            }
          }
        }
        renamesWritten = session.renames.length;
      } else if (what === "files") {
        // A leave is written after the changes the file made, which are settled first.
        settle(true);
        members();
      } else schedule();
    });
    if (!began) settle(false);
    members();
    schedule();
    return {
      flush: async (force = false) => {
        if (finishing === undefined) settle(force);
        await writer.flush();
      },
      stop: () => end(false),
    };
  }

  /**
   * Read a session back, rewrite its file as what was read (so a torn last line is gone and the file holds no more than the session does), and
   * follow it. Undefined if there is no such session, or its file is not one. A change that cannot be applied (its lines are not where it says)
   * ends what is read there: what came before is kept.
   */
  async restore(id: string, o: EditSessionOptions = {}): Promise<{ session: EditSession; follow: SessionFollow } | undefined> {
    const read = await readJsonl(this.#host, this.#file(id), (v) => {
      const r = safeParse(lineSchema, v);
      return r.ok ? r.value : undefined;
    });
    const [first, ...rest] = read?.records ?? [];
    if (first?.t !== "session" || first.id !== id) return undefined;
    const texts = new Map<string, string>();
    const files = new Set<string>();
    const entries: LedgerEntry[] = [];
    const events: MemberEvent[] = [];
    let state: "active" | "paused" = "active";
    for (const r of rest) {
      if (r.t === "file") texts.set(r.path, r.text);
      else if (r.t === "state") state = r.state;
      else if (r.t === "rename") {
        const moved = (p: string): string | undefined =>
          p === r.from ? r.to : p.startsWith(`${r.from}/`) ? `${r.to}${p.slice(r.from.length)}` : undefined;
        for (const [p, text] of [...texts]) {
          const n = moved(p);
          if (n !== undefined) {
            texts.delete(p);
            texts.set(n, text);
          }
        }
        for (const p of [...files]) {
          const n = moved(p);
          if (n !== undefined) {
            files.delete(p);
            files.add(n);
          }
        }
        entries.forEach((x, i) => {
          const n = moved(x.path);
          if (n !== undefined) entries[i] = { ...x, path: n };
        });
        events.forEach((x, i) => {
          const n = moved(x.path);
          if (n !== undefined) events[i] = { ...x, path: n };
        });
      } else if (r.t === "member") {
        if (r.in) files.add(r.path);
        else files.delete(r.path);
        if (r.at !== undefined && r.after !== undefined) events.push({ path: r.path, in: r.in, at: r.at, after: r.after });
      } else if (r.t === "change") {
        const before = texts.get(r.path);
        const after = before === undefined ? undefined : applyLineHunk(before, r);
        if (before === undefined || after === undefined) break;
        entries.push({ id: r.id, path: r.path, before, after, at: r.at, source: r.source });
        texts.set(r.path, after);
        files.add(r.path);
      }
    }
    const session = EditSession.restore({ id, state, entries, files, events }, o);
    // The file again, from the base of what the session kept: one `file` for each path, then the changes in order.
    const lines: Line[] = [{ t: "session", v: 1, id, created: first.created }];
    const running = new Map<string, string>();
    for (const e of session.ledger) {
      if (running.get(e.path) !== e.before) lines.push({ t: "file", path: e.path, text: e.before });
      lines.push({ t: "change", id: e.id, path: e.path, at: e.at, source: sourceOf(e), ...lineHunk(e.before, e.after) });
      running.set(e.path, e.after);
    }
    // Who is a member. Everyone with changes or in the session joined, whether or not it was by being added (an edit is a join); then the joins
    // and leaves by being added and removed, in order; then any file the session has a different answer for than those leave it with.
    const paths = new Set([...session.files, ...running.keys(), ...session.events.map((e) => e.path)]);
    for (const p of paths) lines.push({ t: "member", path: p, in: true });
    const now = new Map([...paths].map((p) => [p, true]));
    for (const e of session.events) {
      lines.push({ t: "member", path: e.path, in: e.in, at: e.at, after: e.after });
      now.set(e.path, e.in);
    }
    for (const [p, in_] of now) if (in_ !== session.files.has(p)) lines.push({ t: "member", path: p, in: session.files.has(p) });
    if (state === "paused") lines.push({ t: "state", state });
    await this.#host.fs.writeAtomic(this.#file(id), new TextEncoder().encode(lines.map((l) => `${JSON.stringify(l)}\n`).join("")));
    return { session, follow: this.attach(session, { texts: running }) };
  }
}
