/**
 * Append-only JSON-lines files, written in the background and read back tolerating a crash: what the request journal (`harness/conversation/journal.ts`)
 * and the edit-session store (`app/session-store.ts`) share. A line is one JSON value and a newline; a process that dies mid-write leaves a
 * torn last line, which a reader ignores. Lines are queued and written together (every `flushMs`, or at `maxBuffer` bytes), so a crash can
 * lose the last moments of what was queued and nothing before.
 */
import type { Host } from "./host.ts";

export interface JsonlWriterOptions {
  /** Default 250 ms. */
  flushMs?: number | undefined;
  /** Default 64 KiB. */
  maxBuffer?: number | undefined;
  /** Told when writing fails. The writer then stops writing for good. */
  onError?: ((error: unknown) => void) | undefined;
  /**
   * Asked before every append: when it resolves false, the file is no longer this writer's (deleted, or replaced by another process's), and the
   * writer stops for good, without a word: appending would recreate it or extend someone else's.
   */
  owned?: (() => Promise<boolean>) | undefined;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export class JsonlWriter {
  readonly #host: Host;
  readonly #path: string;
  readonly #opts: JsonlWriterOptions;
  #buffer: string[] = [];
  #size = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #chain: Promise<void> = Promise.resolve();
  #failed = false;
  #closed = false;

  constructor(host: Host, path: string, opts: JsonlWriterOptions = {}) {
    this.#host = host;
    this.#path = path;
    this.#opts = opts;
  }

  /** Queue a line; it reaches the file within `flushMs`. Nothing after `stop`, or after a failure. */
  write(record: unknown): void {
    if (this.#failed || this.#closed) return;
    const line = `${JSON.stringify(record)}\n`;
    this.#buffer.push(line);
    this.#size += line.length;
    if (this.#size >= (this.#opts.maxBuffer ?? 65_536)) void this.flush();
    else this.#timer ??= setTimeout(() => void this.flush(), this.#opts.flushMs ?? 250);
  }

  /** Write what is queued and wait until it is on disk. */
  flush(): Promise<void> {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    const text = this.#buffer.join("");
    this.#buffer = [];
    this.#size = 0;
    if (text === "" || this.#failed) return this.#chain;
    this.#chain = this.#chain.then(async () => {
      try {
        if (this.#opts.owned !== undefined && !(await this.#opts.owned())) {
          this.#failed = true;
          return;
        }
        await this.#host.fs.append(this.#path, enc.encode(text));
      } catch (e) {
        this.#failed = true;
        try {
          this.#opts.onError?.(e);
        } catch {
          /* the handler must not break the writer */
        }
      }
    });
    return this.#chain;
  }

  /** Write the last of the queue, and take no more lines. */
  async stop(): Promise<void> {
    this.#closed = true;
    await this.flush();
  }

  get failed(): boolean {
    return this.#failed;
  }
}

export interface JsonlContents<T> {
  /** The lines that were read, before the first that was not good. */
  records: T[];
  /** The last line was cut off, or a line was not good (nothing after one is trusted). */
  torn: boolean;
}

/**
 * Read a JSON-lines file. `accept` turns a line's value into a record, or undefined if it is not one the reader knows. Reading stops at the first
 * line that is not JSON or is not accepted: only the last line of a file can be torn by a crash, so what follows a bad line is not trusted.
 * Undefined if there is no file.
 */
export async function readJsonl<T>(
  host: Host,
  path: string,
  accept: (value: unknown) => T | undefined,
): Promise<JsonlContents<T> | undefined> {
  if ((await host.fs.stat(path)) === undefined) return undefined;
  const lines = dec.decode(await host.fs.read(path)).split("\n");
  const endsClean = lines.at(-1) === "";
  if (endsClean) lines.pop();
  const records: T[] = [];
  let torn = !endsClean;
  for (const line of lines) {
    let rec: T | undefined;
    try {
      rec = accept(JSON.parse(line));
    } catch {
      rec = undefined;
    }
    if (rec === undefined) {
      torn = true;
      break;
    }
    records.push(rec);
  }
  return { records, torn };
}
