/**
 * Opening a conversation repairs what a crash left: half-written temporary files (`tidy`), and a transcript whose tail was
 * torn or whose last entries were written but not committed (`recoverTranscript`). Both work on the repository alone, before
 * a handle exists.
 */

import { decodeSpan, FrameError, ParseError, scan, type DecodeResult, type Git, type Host } from "../../src/index.ts";
import type { ProviderAdapter } from "../../providers/index.ts";
import { EntryReader, idOf, type AgentSetup, type ChatEntry, type FormatVersion } from "../../transcript/index.ts";
import { usageRecord } from "../cost/index.ts";
import { assistantFromCompleted, toEntryBlocks } from "./blocks.ts";
import { BLOBS_DIR } from "./blob-store.ts";
import { commitFor } from "./commit-info.ts";
import { ConversationError } from "./conversation-errors.ts";
import type { Appended, ConversationEvent, ConversationOptions, JournalRecovery, NewEntry, RecoveryReport } from "./conversation-types.ts";
import { CHAT_FILE } from "./entry-text.ts";
import { journalIsLive, readJournal } from "./journal.ts";
import { StreamAccumulator } from "./partial.ts";

const HEADER_START = new TextEncoder().encode("- !header");
/** Whether the entry at this span is a header, from its first bytes alone (so the whole file need not be parsed to find the headers). */
function isHeaderSpan(bytes: Uint8Array, span: { start: number }): boolean {
  return startsWith(bytes.subarray(span.start, span.start + HEADER_START.length), HEADER_START);
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length > bytes.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[i] !== prefix[i]) return false;
  return true;
}

/**
 * Remove what an interrupted process leaves lying around: half-written temporary files (which would otherwise
 * be committed with the next entry), temporary git indexes, and lock files set aside by a takeover. Only
 * files that match our own naming and are not recent are touched.
 */
export async function tidy(host: Host, git: Git, dir: string, opts: ConversationOptions): Promise<string[]> {
  const cleaned: string[] = [];
  const now = (opts.now ?? Date.now)();
  const older = async (path: string, ms: number): Promise<boolean> => {
    const mtime = (await host.fs.stat(path))?.mtimeMs;
    return mtime !== undefined && now - mtime > ms; // unknown or future times are left alone
  };
  const drop = async (path: string, label: string): Promise<void> => {
    if (await host.fs.remove(path).catch(() => false)) cleaned.push(label);
  };
  // Temporary files from atomic writes: only ever ours, and only in the working tree at the moment of a crash.
  const tmp = /\.tmp-[0-9a-f]{12}$/;
  for (const name of await host.fs.readdir(dir).catch(() => [] as string[])) {
    if (tmp.test(name)) await drop(host.path.join(dir, name), name);
  }
  for (const rel of (await git.listFiles([BLOBS_DIR], "untracked")).filter((p) => tmp.test(p)))
    await drop(host.path.join(dir, ...rel.split("/")), rel);
  const common = await git.commonDir();
  const gitTmp = host.path.join(common, "chattree", "tmp");
  for (const name of await host.fs.readdir(gitTmp).catch(() => [] as string[])) {
    if (/^index-[0-9a-f-]{36}$/.test(name) && (await older(host.path.join(gitTmp, name), 10 * 60_000)))
      await drop(host.path.join(gitTmp, name), `.git/chattree/tmp/${name}`);
  }
  const locks = host.path.join(common, "chattree", "locks");
  const staleAfter = opts.lock?.staleAfterMs ?? 30_000;
  for (const name of await host.fs.readdir(locks).catch(() => [] as string[])) {
    if (/\.lock\.stale-[0-9a-f]{8}$/.test(name) && (await older(host.path.join(locks, name), staleAfter)))
      await drop(host.path.join(locks, name), `.git/chattree/locks/${name}`);
  }
  return cleaned;
}

export async function recoverTranscript(
  host: Host,
  git: Git,
  dir: string,
  opts: ConversationOptions,
): Promise<{ size: number; report: RecoveryReport; recoveredEntries: ChatEntry[]; version: FormatVersion | undefined }> {
  const file = host.path.join(dir, CHAT_FILE);
  const committed = await git.readFileAt("HEAD", CHAT_FILE);
  if (committed === undefined) throw new ConversationError(`HEAD has no ${CHAT_FILE}: not a conversation repository`);
  const stat = await host.fs.stat(file);
  if (stat === undefined) throw new ConversationError(`${CHAT_FILE} is missing from the working tree (it is committed at HEAD)`);
  let disk = await host.fs.read(file);
  if (!startsWith(disk, committed)) {
    throw new ConversationError(
      `${CHAT_FILE} in the working tree does not extend the version at HEAD: it was edited, not appended to. Restore it with git, or commit the edit deliberately.`,
    );
  }

  const report: RecoveryReport = { truncatedBytes: 0, recovered: [], cleaned: [] };
  const recoveredEntries: ChatEntry[] = [];
  let framed;
  try {
    framed = scan(disk);
  } catch (e) {
    if (e instanceof FrameError) throw new ConversationError(`${CHAT_FILE} is damaged: ${e.message}`);
    throw e;
  }
  if (framed.truncated) {
    report.truncatedBytes = disk.length - framed.validLength;
    await host.fs.truncate(file, framed.validLength);
    disk = disk.subarray(0, framed.validLength);
  }

  // The format version is the state of a read from the top, and only the headers set it: check each one now, so a
  // thread this build cannot read is refused here, with the reason, and not read as an empty one.
  const reader = new EntryReader();
  const checkHeaders = async (spans: typeof framed.spans): Promise<void> => {
    for (const [i, span] of spans.entries()) {
      if (!(i === 0 && reader.version === undefined) && !isHeaderSpan(disk, span)) continue;
      let parsed;
      try {
        parsed = decodeSpan(disk, span);
      } catch (e) {
        if (e instanceof ParseError) throw new ConversationError(`${CHAT_FILE} is damaged: ${e.message}`);
        throw e;
      }
      const r = await reader.decode(parsed);
      if (!r.ok && r.reason === "version")
        throw new ConversationError(`${CHAT_FILE} cannot be read: ${r.issues.map((x) => x.message).join("; ")}`);
    }
  };
  await checkHeaders(framed.spans.filter((s) => s.end <= committed.length));
  const pending = framed.spans.filter((s) => s.end > committed.length);
  if (pending.length > 0) {
    // Blobs written for these entries before the crash belong in the first recovery commit.
    if ((await host.fs.stat(host.path.join(dir, BLOBS_DIR))) !== undefined) await git.add([BLOBS_DIR]);
    // Validate everything first so a bad entry leaves the repository untouched.
    const decoded: { id: string; tag: string; entry: ChatEntry; end: number }[] = [];
    for (const span of pending) {
      const idx = framed.spans.indexOf(span);
      let parsed;
      try {
        parsed = decodeSpan(disk, span);
      } catch (e) {
        if (e instanceof ParseError)
          throw new ConversationError(`uncommitted entry ${idx + 1} in ${CHAT_FILE} is not valid: ${e.message}; fix or remove it`);
        throw e;
      }
      const r = await reader.decode(parsed);
      if (!r.ok)
        throw new ConversationError(
          `uncommitted entry ${idx + 1} in ${CHAT_FILE} is not valid (${r.issues.map((i) => `${i.path || "entry"}: ${i.message}`).join("; ")}); fix or remove it`,
        );
      decoded.push({ id: idOf(r.value) ?? "", tag: r.tag, entry: r.value, end: span.end });
    }
    for (const d of decoded) {
      await git.stageContent(CHAT_FILE, await git.hashObject(disk.subarray(0, d.end)));
      const commit = await git.commit(commitFor(d.entry, d.id, d.end, opts, true));
      report.recovered.push({ id: d.id, tag: d.tag, commit, offset: d.end });
      recoveredEntries.push(d.entry);
    }
  }
  return { size: disk.length, report, recoveredEntries, version: reader.version };
}

/** What recovering a request's journal needs of the conversation it belongs to. */
export interface JournalRecoveryContext {
  readonly host: Host;
  readonly branch: string;
  /** The report the open is building; the outcome is recorded in it. */
  readonly recovery: RecoveryReport;
  readonly providers: ReadonlyMap<string, ProviderAdapter>;
  /** How old a journal must be before its owner is taken to be gone (ms). */
  readonly journalStaleMs: number;
  /** How long the provider is given to return a stored response (ms). */
  readonly recoveryTimeoutMs: number;
  readonly now: (() => number) | undefined;
  journalPath(): Promise<string>;
  setup(): Promise<AgentSetup>;
  readEntries(): Promise<DecodeResult<ChatEntry>[]>;
  /** Run as one transaction: serialized, with the branch's lock held. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  appendLocked(entry: NewEntry): Promise<Appended>;
  appendResponseLocked(response: NewEntry & { $tag: "assistant" }, observed: { model?: string }): Promise<Appended[]>;
  emit(event: ConversationEvent): void;
}

/**
 * A request that was in flight when the process died left a journal. Turn it into the transcript: the finished
 * response if the stream had completed, else the stored response fetched from the provider (when the adapter can
 * and the id is known), else an `interrupted` entry holding what had arrived. A journal recent enough that its
 * owner may be alive is left alone.
 */
export async function recoverJournal(c: JournalRecoveryContext): Promise<void> {
  const path = await c.journalPath();
  if ((await c.host.fs.stat(path)) === undefined) return;
  const stale = c.journalStaleMs;
  const report = c.recovery;
  const finish = (r: JournalRecovery): void => {
    report.journal = r;
    c.emit({ type: "recovery", branch: c.branch, report });
  };
  if (await journalIsLive(c.host, path, stale, c.now))
    return finish({ outcome: "in_flight", entries: [], note: "a request on this branch is probably still running in another process" });
  const j = await readJournal(c.host, path);
  if (j === undefined) {
    await c.host.fs.remove(path);
    return finish({ outcome: "discarded", entries: [], note: "the journal had no usable start record" });
  }
  const acc = new StreamAccumulator();
  for (const e of j.events) acc.add(e);
  const { provider, model } = j.start;
  const committed = async (entries: readonly ChatEntry[]): Promise<boolean | "gone"> => {
    const at = j.start.after === undefined ? 0 : entries.findIndex((e) => idOf(e) === j.start.after);
    if (at < 0) return "gone";
    return entries.slice(at + 1).some((e) => e.$tag === "assistant" || e.$tag === "interrupted");
  };
  const readAll = async (): Promise<ChatEntry[]> => (await c.readEntries()).flatMap((e) => (e.ok ? [e.value] : []));

  // The network, if it is needed, before the lock is taken.
  let completed = j.done;
  let how: "completed" | "retrieved" = "completed";
  let note: string | undefined;
  if (completed === undefined && acc.observed.response_id !== undefined && (await committed(await readAll())) === false) {
    const adapter = c.providers.get(provider);
    if (adapter?.retrieve !== undefined) {
      try {
        const setup = await c.setup();
        completed = await adapter.retrieve({
          responseId: acc.observed.response_id,
          setup,
          signal: AbortSignal.timeout(c.recoveryTimeoutMs),
        });
        how = "retrieved";
        if (completed === undefined) note = "the provider no longer has the response";
      } catch (e) {
        note = `the response could not be retrieved: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
  }

  const result = await c.transaction(async (): Promise<JournalRecovery> => {
    const state = await committed(await readAll());
    if (state === true) return { outcome: "already_committed", entries: [] };
    if (state === "gone")
      return { outcome: "discarded", entries: [], note: "the branch no longer contains the entry the request followed" };
    if (completed !== undefined) {
      const entries = await c.appendResponseLocked(assistantFromCompleted(provider, model, completed), {
        model: completed.observed.model ?? model,
      });
      return { outcome: how, entries, ...(note === undefined ? {} : { note }) };
    }
    if (!acc.hasContent) return { outcome: "discarded", entries: [], note: "nothing had arrived" };
    const entry = await c.appendLocked({
      $tag: "interrupted",
      by: "error",
      partial: toEntryBlocks(acc.blocks()),
      error: `the process ended while the response was being received${note === undefined ? "" : `; ${note}`} (recovered from the journal)`,
      ...(acc.usage === undefined ? {} : { usage: usageRecord(acc.usage) }),
    });
    return { outcome: "interrupted", entries: [entry], ...(note === undefined ? {} : { note }) };
  });
  await c.host.fs.remove(path);
  finish(result);
}
