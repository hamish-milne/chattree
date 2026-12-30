/**
 * The edit sessions of an editor: which file belongs to which session, and what each does as files open and close. A file is in at most one
 * session. A file that is edited with none gets a session of its own, made for it; a file can be added to another session (the one it had
 * then loses it, and is closed if it has no file left). A session is paused when none of its files is open, taken up again when one is, and a
 * file that changed while it was closed (a checkout, a formatter run from outside) is seen when it opens, as an `external` change. With a
 * `SessionStore` the sessions are kept on disk and `restore` brings them back. Closing a session deletes it.
 *
 * Paths are whatever the editor calls a file; the same path always means the same file here.
 */
import { EditSession, type EditSessionOptions, type InstructChange } from "../providers/completion/index.ts";
import type { SessionFollow, SessionStore } from "./session-store.ts";

export interface SessionRegistryOptions {
  store?: SessionStore | undefined;
  now?: (() => number) | undefined;
  /** How every session is made (the window, how long typing is merged). */
  session?: EditSessionOptions | undefined;
  /** Whether a session made for this file is kept on disk (default: yes), e.g. not for a file that has not been saved. */
  persist?: ((path: string) => boolean) | undefined;
}

interface Held {
  session: EditSession;
  follow: SessionFollow | undefined;
}

export class SessionRegistry {
  readonly #o: SessionRegistryOptions;
  readonly #owner = new Map<string, Held>();
  readonly #held = new Map<string, Held>();
  readonly #open = new Set<string>();
  readonly #listeners = new Set<() => void>();

  constructor(o: SessionRegistryOptions = {}) {
    this.#o = o;
  }

  /**
   * The registry with the sessions the store has, paused (nothing is open yet: tell it with `opened`). A file that two sessions claim (a move
   * the editor was closed in the middle of) belongs to the one written last. A session with no file and no change is deleted.
   */
  static async restore(o: SessionRegistryOptions & { store: SessionStore }): Promise<SessionRegistry> {
    const r = new SessionRegistry(o);
    for (const { id } of await o.store.list()) {
      const back = await o.store.restore(id, o.session);
      if (back === undefined) continue;
      const held: Held = { session: back.session, follow: back.follow };
      for (const p of [...back.session.files]) if (r.#owner.has(p)) back.session.removeFile(p);
      if (back.session.files.size === 0 && back.session.ledger.length === 0) {
        back.session.close();
        await back.follow.stop();
        continue;
      }
      r.#hold(held);
      for (const p of back.session.files) r.#owner.set(p, held);
      back.session.pause();
    }
    return r;
  }

  readonly #now = (): number => (this.#o.now ?? Date.now)();

  #emit(): void {
    for (const l of [...this.#listeners]) {
      try {
        l();
      } catch {
        /* a listener must not break the registry */
      }
    }
  }

  #hold(h: Held): void {
    this.#held.set(h.session.id, h);
    h.session.subscribe(() => this.#emit());
  }

  /** Call `listener` whenever a session is made, closed, or changes. Returns how to stop. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #make(first: string | undefined): Held {
    const session = new EditSession(this.#o.session);
    const keep = this.#o.store !== undefined && (first === undefined || (this.#o.persist?.(first) ?? true));
    const held: Held = { session, follow: keep ? this.#o.store?.attach(session) : undefined };
    this.#hold(held);
    return held;
  }

  /** The session a file belongs to, if it has one. */
  sessionOf(path: string): EditSession | undefined {
    return this.#owner.get(path)?.session;
  }

  /** Every session, the one for each file and the ones with several. */
  sessions(): EditSession[] {
    return [...this.#held.values()].map((h) => h.session);
  }

  /** Whether the editor has the file open, as far as it has said. */
  isOpen(path: string): boolean {
    return this.#open.has(path);
  }

  /** A file changed: `before` and `after` are its whole text. It goes into the file's session, made if there is none. Returns whether it was taken. */
  edited(path: string, before: string, after: string, source: InstructChange["source"] = "user"): boolean {
    let h = this.#owner.get(path);
    if (h === undefined) {
      h = this.#make(path);
      h.session.adopt(path);
      this.#owner.set(path, h);
    }
    // An edit is the file being open, whatever the editor said.
    this.#open.add(path);
    h.session.resume();
    return h.session.record(path, before, after, this.#now(), source);
  }

  /**
   * The editor has the file open, with this text. Its session, if it has one, is taken up again; and if the file is not as the session last saw
   * it (it changed while closed) the difference is recorded as an `external` change.
   */
  opened(path: string, text: string): void {
    this.#open.add(path);
    const s = this.#owner.get(path)?.session;
    if (s === undefined) return;
    s.resume();
    const last = s.ledger.findLast((e) => e.path === path);
    if (last !== undefined && last.after !== text) s.record(path, last.after, text, this.#now(), "external");
  }

  /**
   * The editor moved a file, or a folder (every file in it): its session, if it has one, follows it to the new name, with its history. If the
   * new name had a session (a file the move replaced), that session's file is taken out of it, as that file is gone.
   * Returns whether anything moved.
   */
  async rename(from: string, to: string): Promise<boolean> {
    if (from === to) return false;
    const moved = (p: string): string | undefined =>
      p === from ? to : p.startsWith(`${from}/`) ? `${to}${p.slice(from.length)}` : undefined;
    const paths = [...this.#owner.keys()].filter((p) => moved(p) !== undefined);
    for (const p of paths) {
      const n = moved(p);
      const h = this.#owner.get(p);
      if (n === undefined || h === undefined) continue;
      if (this.#owner.has(n)) await this.remove(n);
      h.session.rename(p, n);
      this.#owner.delete(p);
      this.#owner.set(n, h);
      if (this.#open.delete(p)) this.#open.add(n);
    }
    if (paths.length > 0) this.#emit();
    return paths.length > 0;
  }

  /** The editor closed the file. When none of a session's files is open, the session is paused. */
  closed(path: string): void {
    this.#open.delete(path);
    const s = this.#owner.get(path)?.session;
    if (s !== undefined && [...s.files].every((f) => !this.#open.has(f))) s.pause();
  }

  /** The session that would be deleted by taking this file out of its session (it has no other file), if any. */
  onlyFileOf(path: string): EditSession | undefined {
    const s = this.#owner.get(path)?.session;
    return s !== undefined && s.files.size === 1 ? s : undefined;
  }

  /**
   * Put a file in a session (a new one if `to` is not given). It leaves the session it was in, which is closed if that left it with no file.
   * Returns the session, and the one that was closed.
   */
  async add(path: string, to?: EditSession): Promise<{ session: EditSession; closed: EditSession | undefined }> {
    const target = to === undefined ? this.#make(undefined) : this.#held.get(to.id);
    if (target === undefined) throw new Error("that session is closed");
    const from = this.#owner.get(path);
    if (from === target) return { session: target.session, closed: undefined };
    from?.session.removeFile(path, this.#now());
    target.session.addFile(path, this.#now());
    this.#owner.set(path, target);
    if (this.#open.has(path)) target.session.resume();
    let closed: EditSession | undefined;
    if (from !== undefined && from.session.files.size === 0) {
      closed = from.session;
      await this.close(from.session);
    }
    return { session: target.session, closed };
  }

  /** Take a file out of its session; it has none, and gets one of its own at its next edit. The session is closed if it has no file left. */
  async remove(path: string): Promise<{ closed: EditSession | undefined }> {
    const from = this.#owner.get(path);
    if (from === undefined) return { closed: undefined };
    from.session.removeFile(path, this.#now());
    this.#owner.delete(path);
    if (from.session.files.size > 0) return { closed: undefined };
    await this.close(from.session);
    return { closed: from.session };
  }

  /** Close a session, which deletes it, and what it kept on disk. Its files have none until they are edited. */
  async close(session: EditSession): Promise<void> {
    const h = this.#held.get(session.id);
    if (h === undefined) return;
    this.#held.delete(session.id);
    for (const [p, o] of this.#owner) if (o === h) this.#owner.delete(p);
    session.close();
    await h.follow?.stop();
    this.#emit();
  }

  /** Write what has settled, and wait for it. */
  async flush(force = false): Promise<void> {
    await Promise.all([...this.#held.values()].map(async (h) => h.follow?.flush(force)));
  }

  /** Write everything, and stop writing: the editor is going. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.#held.values()].map(async (h) => h.follow?.stop()));
  }
}
