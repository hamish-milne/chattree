import { Type, type StaticDecode } from "typebox";
import { pattern, strictObject, withDefault } from "../src/validate.ts";
import type { Settings } from "../app/settings.ts";
import { Pipeline, acquireLock, defineEntry, emitEntry, parseEntry, LockHeldError, type Lock, type Git, type Host } from "../src/index.ts";
import { createUlid, ULID_RE } from "../transcript/ulid.ts";
import { hasPendingState, type SessionState, type StagedAttachment } from "./session-state.ts";
import { CliError, type Io } from "./io.ts";
import { nth } from "../src/nth.ts";
import { jsonOr } from "../src/json.ts";

/**
 * Session files: everything a CLI process holds that is not in the transcript, one YAML file per
 * session under `<git-common-dir>/chattree/cli/sessions/`, written with the repository's canonical emitter and read back
 * through a strict schema. A session is held by a lock with a heartbeat; resuming takes the earliest unlocked session that
 * points at the wanted thread.
 */

const nonEmpty = Type.String({ minLength: 1 });

const attachment = strictObject({
  path: nonEmpty,
  name: nonEmpty,
  mime: nonEmpty,
  charset: Type.Optional(nonEmpty),
  size: Type.Integer({ minimum: 0 }),
  mtimeMs: Type.Number({ minimum: 0 }),
});

const sessionFile = strictObject({
  $tag: Type.Literal("session"),
  format: Type.Literal(1),
  id: pattern(ULID_RE, "not a ULID"),
  thread: nonEmpty,
  created: nonEmpty,
  updated: nonEmpty,
  draft: Type.String(),
  drafts: withDefault(Type.Array(strictObject({ name: nonEmpty, text: Type.String() })), []),
  history: Type.Array(Type.String()),
  thinking: Type.Enum(["off", "brief", "on"]),
  tools: withDefault(Type.Enum(["off", "brief", "full"]), "brief"),
  attachments: Type.Array(attachment),
});
type SessionFile = StaticDecode<typeof sessionFile>;

const pipeline = new Pipeline<SessionFile>({ types: [defineEntry("session", sessionFile)] });

const enc = new TextEncoder();
const dec = new TextDecoder();
/** Recalled input lines kept per session file; the oldest are dropped when the file is written. */
const HISTORY_LIMIT = 500;

export interface SessionInfo {
  id: string;
  /** Absent when the file could not be read. */
  thread?: string;
  created?: string;
  updated?: string;
  /** Something holds the session's lock right now. */
  locked: boolean;
  draft?: boolean;
  attachments?: number;
  /** Why the file could not be read. */
  error?: string;
}

export interface SessionOptions {
  /** Delay between a change and the write. Default 1000 ms; 0 writes at the next opportunity. */
  debounceMs?: number;
  /** Interval for stamping the lock. Default 10 s (it goes stale after 30 s); 0 turns it off. */
  heartbeatMs?: number;
  staleAfterMs?: number;
}

function toFile(s: Session): SessionFile {
  return {
    $tag: "session",
    format: 1,
    id: s.id,
    thread: s.thread,
    created: s.created,
    updated: s.updated,
    draft: s.state.draft,
    drafts: s.state.drafts.map((d) => ({ name: d.name, text: d.text })),
    history: s.state.history.slice(-HISTORY_LIMIT),
    thinking: s.state.thinking,
    tools: s.state.tools,
    attachments: s.state.attachments.map((a) => ({
      path: a.path,
      name: a.name,
      mime: a.mime,
      ...(a.charset === undefined ? {} : { charset: a.charset }),
      size: a.size,
      mtimeMs: a.mtimeMs,
    })),
  };
}

function toState(f: SessionFile): SessionState {
  return {
    draft: f.draft,
    drafts: f.drafts.map((d) => ({ name: d.name, text: d.text })),
    history: f.history,
    thinking: f.thinking,
    tools: f.tools,
    attachments: f.attachments.map((a): StagedAttachment => ({
      path: a.path,
      name: a.name,
      mime: a.mime,
      ...(a.charset === undefined ? {} : { charset: a.charset }),
      size: a.size,
      mtimeMs: a.mtimeMs,
    })),
  };
}

/** A held session. `state` is the object the engine and the terminal layer change; call `touch()` after changing it. */
export class Session {
  readonly id: string;
  readonly created: string;
  updated: string;
  thread: string;
  readonly state: SessionState;
  /** The lock was taken over by another process (this one stalled for too long); the session is still written. */
  lockLost = false;
  readonly #store: SessionStore;
  readonly #lock: Lock;
  readonly #opts: Required<SessionOptions>;
  #dirty = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #beat: ReturnType<typeof setInterval> | undefined;
  #queue: Promise<void> = Promise.resolve();
  #closed = false;

  /** @internal use `SessionStore.create` or `SessionStore.open`. */
  constructor(store: SessionStore, lock: Lock, file: SessionFile, opts: SessionOptions) {
    this.#store = store;
    this.#lock = lock;
    this.id = file.id;
    this.created = file.created;
    this.updated = file.updated;
    this.thread = file.thread;
    this.state = toState(file);
    this.#opts = {
      debounceMs: opts.debounceMs ?? 1000,
      heartbeatMs: opts.heartbeatMs ?? 10_000,
      staleAfterMs: opts.staleAfterMs ?? 30_000,
    };
    // Timers are unref'd so they never keep the process alive on their own; the lock itself is released in `close`.
    // A refresh that reports the lock gone marks it lost rather than stopping the session, which keeps writing.
    if (this.#opts.heartbeatMs > 0) {
      this.#beat = setInterval(
        () =>
          void lock
            .refresh()
            .then((ok) => void (ok || (this.lockLost = true)))
            .catch(() => undefined),
        this.#opts.heartbeatMs,
      );
      this.#beat.unref();
    }
  }

  /** The session now points at another thread. */
  point(thread: string): void {
    this.thread = thread;
    this.touch();
  }

  /** The state changed: write it soon (debounced, so typing does not write on every key). */
  touch(): void {
    if (this.#closed) return;
    this.#dirty = true;
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.flush().catch(() => undefined);
    }, this.#opts.debounceMs);
    this.#timer.unref();
  }

  /** Write now if anything changed. Writes never overlap. */
  flush(): Promise<void> {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const run = async (): Promise<void> => {
      if (!this.#dirty) return;
      this.#dirty = false;
      this.updated = new Date(this.#store.now()).toISOString();
      try {
        await this.#store.write(toFile(this));
      } catch (e) {
        // A failed write stays pending, so the next flush retries it rather than dropping the change.
        this.#dirty = true;
        throw e;
      }
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /** Save, then release: a session with nothing pending is deleted, one with pending state is kept for resuming. */
  async close(): Promise<void> {
    if (this.#closed) return;
    if (this.#beat !== undefined) clearInterval(this.#beat);
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    try {
      if (hasPendingState(this.state)) {
        this.#dirty = true;
        await this.flush();
      } else {
        await this.#queue;
        await this.#store.remove(this.id);
      }
    } finally {
      this.#closed = true;
      await this.#lock.release();
    }
  }
}

export interface OpenRequest {
  /** Resume the earliest unlocked session pointing at this thread, or make one. */
  thread: string;
  /** An exact session id (or a unique prefix): the session's own thread is used. */
  id?: string;
  /** Do not resume; make a new session. */
  fresh?: boolean;
}

export class SessionStore {
  readonly dir: string;
  readonly #host: Host;
  readonly #now: () => number;
  readonly #opts: SessionOptions;
  readonly #ulid: () => string;
  /** What a new session shows, from the settings file. */
  readonly #display: Settings["display"];

  private constructor(host: Host, dir: string, now: () => number, opts: SessionOptions, display: Settings["display"]) {
    this.#display = display;
    this.#host = host;
    this.dir = dir;
    this.#now = now;
    this.#opts = opts;
    this.#ulid = createUlid(now);
  }

  static async open(io: Pick<Io, "host" | "now" | "settings">, git: Git, opts: SessionOptions = {}): Promise<SessionStore> {
    const dir = io.host.path.join(await git.commonDir(), "chattree", "cli", "sessions");
    return new SessionStore(io.host, dir, io.now, opts, io.settings?.display);
  }

  now(): number {
    return this.#now();
  }

  #file(id: string): string {
    return this.#host.path.join(this.dir, `${id}.yml`);
  }
  #lockFile(id: string): string {
    return this.#host.path.join(this.dir, `${id}.lock`);
  }

  /** @internal */
  async write(f: SessionFile): Promise<void> {
    const entry = await pipeline.encode(f);
    await this.#host.fs.writeAtomic(this.#file(f.id), enc.encode(emitEntry(entry)));
  }

  /** @internal */
  async remove(id: string): Promise<void> {
    await this.#host.fs.remove(this.#file(id));
  }

  async #read(id: string): Promise<SessionFile> {
    const bytes = await this.#host.fs.read(this.#file(id));
    const r = await pipeline.decode(parseEntry(dec.decode(bytes)));
    if (!r.ok) throw new Error(r.issues.map((i) => `${i.path === "" ? "" : `${i.path}: `}${i.message}`).join("; "));
    if (r.value.id !== id) throw new Error(`the file is named ${id} but holds session ${r.value.id}`);
    return r.value;
  }

  async #lockedNow(id: string): Promise<boolean> {
    // A lock that cannot be read or parsed counts as not held, so a damaged lock file never blocks a session.
    try {
      const created = jsonOr(JSON.parse(dec.decode(await this.#host.fs.read(this.#lockFile(id)))))["createdAt"];
      return typeof created === "number" && this.#now() - created <= (this.#opts.staleAfterMs ?? 30_000);
    } catch {
      return false;
    }
  }

  async ids(): Promise<string[]> {
    const names = await this.#host.fs.readdir(this.dir).catch(() => [] as string[]);
    return names.flatMap((n) => (n.endsWith(".yml") && ULID_RE.test(n.slice(0, -4)) ? [n.slice(0, -4)] : [])).sort();
  }

  /** Every session, oldest first, including unreadable ones (with the reason). */
  async list(): Promise<SessionInfo[]> {
    const out: SessionInfo[] = [];
    for (const id of await this.ids()) {
      const locked = await this.#lockedNow(id);
      try {
        const f = await this.#read(id);
        out.push({
          id,
          thread: f.thread,
          created: f.created,
          updated: f.updated,
          locked,
          draft: f.draft.trim() !== "",
          attachments: f.attachments.length,
        });
      } catch (e) {
        out.push({ id, locked, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  }

  /** Take the session's lock without waiting: undefined when another process holds it. */
  async #lock(id: string): Promise<Lock | undefined> {
    try {
      return await acquireLock(this.#host.fs, this.#lockFile(id), {
        owner: `chattree-cli pid ${process.pid} session ${id}`,
        timeoutMs: 0,
        staleAfterMs: this.#opts.staleAfterMs ?? 30_000,
        now: this.#now,
      });
    } catch (e) {
      if (e instanceof LockHeldError) return undefined;
      throw e;
    }
  }

  async create(thread: string): Promise<Session> {
    const id = this.#ulid();
    const lock = await this.#lock(id);
    if (lock === undefined) throw new CliError(`session ${id} is already locked`);
    const at = new Date(this.#now()).toISOString();
    const session = new Session(
      this,
      lock,
      {
        $tag: "session",
        format: 1,
        id,
        thread,
        created: at,
        updated: at,
        draft: "",
        drafts: [],
        history: [],
        thinking: this.#display?.thinking ?? "off",
        tools: this.#display?.tools ?? "brief",
        attachments: [],
      },
      this.#opts,
    );
    return session;
  }

  /**
   * Resume the earliest unlocked session of the thread, or create one. Sessions that cannot be read are left on disk and
   * named in `skipped`, not deleted, so the user can inspect them. `req.id` takes a specific session
   * instead and fails rather than falling back to another.
   */
  async open(req: OpenRequest): Promise<{ session: Session; resumed: boolean; skipped: string[] }> {
    const skipped: string[] = [];
    if (req.id !== undefined) {
      const matches = (await this.ids()).filter((i) => i === req.id || i.startsWith(req.id ?? ""));
      if (matches.length === 0) throw new CliError(`there is no session ${req.id}`, "chattree sessions lists them");
      if (matches.length > 1) throw new CliError(`${req.id} matches ${matches.length} sessions`, "give more of the id");
      const id = nth(matches, 0);
      const lock = await this.#lock(id);
      if (lock === undefined)
        throw new CliError(`session ${id} is in use by another process`, "close it there, or start another with --new-session");
      try {
        return { session: new Session(this, lock, await this.#read(id), this.#opts), resumed: true, skipped };
      } catch (e) {
        // Release the lock so a session that failed to open is not left held until the stale timeout.
        await lock.release();
        throw new CliError(
          `session ${id} cannot be read: ${e instanceof Error ? e.message : String(e)}`,
          `delete ${this.#file(id)} to discard it`,
        );
      }
    }
    if (req.fresh !== true) {
      for (const id of await this.ids()) {
        const lock = await this.#lock(id);
        if (lock === undefined) continue;
        let file: SessionFile;
        try {
          file = await this.#read(id);
        } catch (e) {
          await lock.release();
          // A file that vanished between listing and reading is not worth reporting.
          if ((await this.#host.fs.stat(this.#file(id))) !== undefined)
            skipped.push(`session ${id} was not used: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        if (file.thread !== req.thread) {
          await lock.release();
          continue;
        }
        return { session: new Session(this, lock, file, this.#opts), resumed: true, skipped };
      }
    }
    return { session: await this.create(req.thread), resumed: false, skipped };
  }
}
