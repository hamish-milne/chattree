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
} from "../providers/completion/index.ts";
import type { Host } from "../src/host.ts";
import { JsonlWriter, readJsonl } from "../src/jsonl.ts";
import { safeParse } from "../src/validate.ts";

type Source = NonNullable<InstructChange["source"]>;

type Line =
  | { t: "session"; v: 1; id: string; created: number }
  | { t: "file"; path: string; text: string }
  | { t: "change"; id: number; path: string; at: number; source: Source; line: number; del: string[]; ins: string[] }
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
      source: Type.Union([Type.Literal("user"), Type.Literal("suggestion"), Type.Literal("rejected")]),
      line: Type.Number(),
      del: Type.Array(Type.String()),
      ins: Type.Array(Type.String()),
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
   * already has it. `kept` is what is in the file already (from `restore`).
   */
  attach(session: EditSession, kept?: ReadonlyMap<string, string>): SessionFollow {
    const now = this.#o.now ?? Date.now;
    const path = this.#file(session.id);
    const writer = new JsonlWriter(this.#host, path, { flushMs: this.#o.flushMs, onError: this.#o.onError });
    /** The text of each file as the file on disk will have it after the lines written so far. */
    const texts = new Map(kept);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ended = false;
    let began = kept !== undefined;
    let was = session.state;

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
          if (!ended) {
            settle(false);
            // The latest change may still be joined: look again when it cannot be.
            if (session.undrained) schedule();
          }
        }, session.mergeMs + 1);
        timer.unref?.();
      }
    };
    const end = async (remove: boolean): Promise<void> => {
      if (ended) return;
      ended = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      unsubscribe();
      if (!remove) settle(true);
      await writer.stop();
      if (remove) await this.delete(session.id);
    };
    const unsubscribe = session.subscribe(() => {
      if (ended) return;
      if (session.state === "closed") void end(true);
      else if (session.state !== was) {
        was = session.state;
        settle(true);
        writer.write({ t: "state", state: session.state } satisfies Line);
      } else schedule();
    });
    if (!began) settle(false);
    schedule();
    return {
      flush: async (force = false) => {
        if (!ended) settle(force);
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
    const entries: LedgerEntry[] = [];
    let state: "active" | "paused" = "active";
    for (const r of rest) {
      if (r.t === "file") texts.set(r.path, r.text);
      else if (r.t === "state") state = r.state;
      else if (r.t === "change") {
        const before = texts.get(r.path);
        const after = before === undefined ? undefined : applyLineHunk(before, r);
        if (before === undefined || after === undefined) break;
        entries.push({ id: r.id, path: r.path, before, after, at: r.at, source: r.source });
        texts.set(r.path, after);
      }
    }
    const session = EditSession.restore({ id, state, entries }, o);
    // The file again, from the base of what the session kept: one `file` for each path, then the changes in order.
    const lines: Line[] = [{ t: "session", v: 1, id, created: first.created }];
    const running = new Map<string, string>();
    for (const e of session.ledger) {
      if (running.get(e.path) !== e.before) lines.push({ t: "file", path: e.path, text: e.before });
      lines.push({ t: "change", id: e.id, path: e.path, at: e.at, source: sourceOf(e), ...lineHunk(e.before, e.after) });
      running.set(e.path, e.after);
    }
    if (state === "paused") lines.push({ t: "state", state });
    await this.#host.fs.writeAtomic(this.#file(id), new TextEncoder().encode(lines.map((l) => `${JSON.stringify(l)}\n`).join("")));
    return { session, follow: this.attach(session, running) };
  }
}
