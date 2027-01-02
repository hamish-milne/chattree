/**
 * A conversation: one thread, which is the transcript `chat.yml` committed on a branch of a Git repository, and the
 * `Conversation` handle through which everything that changes it goes. Each append commits the entry together with the
 * workspace changes since the last commit, so the transcript and the files stay in step. Forks, subagents and new
 * threads are branches, each with its own worktree; merges are trunk-wins and recorded as entries. Opening repairs what a
 * crash left (a torn append, uncommitted entries, an unfinished request journal). Every other module reads or writes the
 * thread through this class, and the harness modules that work on a thread (loop, pump, turn) are its callers.
 */

import {
  acquireLock,
  type ConfigResult,
  type DecodeResult,
  encodeEntry,
  endsCleanly,
  Git,
  GitError,
  type Host,
  nth,
  parse,
  parseConfig,
  parseFile,
  type Pipeline,
} from "../../src/index.ts";
import { canonicalInstructionPath, changedFiles, instructionText, isRepoPath } from "../config/index.ts";
import { BLOBS_DIR, HostBlobStore, RecordingBlobStore, setupBlobs } from "./blob-store.ts";
import { isMcpTool } from "../mcp/index.ts";
import { harnessConfig, type HarnessConfig } from "../config/index.ts";
import { switchWorkspace } from "./switch-workspace.ts";
import { assertMergeable, mergeBranch, type MergeFacts } from "./merge.ts";
import { commitFor, dateOpt, DEFAULT_COMMITTER } from "./commit-info.ts";
import { listBranches, markArchived, mergedBranches } from "./branches.ts";
import { planRebuild, planResponse, planSetupChange, type FoldedSetup } from "./setup-plan.ts";
import { ThreadConfig } from "./thread-config.ts";
import { recoverJournal, recoverTranscript, tidy } from "./recover.ts";
import { gcBlobs, pruneWorktrees, removeWorktree } from "./housekeeping.ts";
import {
  mayHaveAttached,
  AttachedError,
  attachCodeWorktrees,
  recordedAttached,
  restoreAttached,
  syncAttached,
  type RestoreResult,
} from "./attached.ts";
import { relinkExternal } from "./external.ts";
import { LeaseStore, sharedLeaseStore, type LeaseEnv, type LeaseState } from "../lease/index.ts";
import { refLeaseBackend } from "../lease/index.ts";
import type { GrantStore } from "../tools/index.ts";
import { SCHEMA_COMMENT, SCHEMA_PATH, configJsonSchema } from "../config/index.ts";
import { redactionPatterns } from "../config/index.ts";
import { NO_CONFIG, TrustStore, configHash, judge, type ConfigTrust } from "../config/index.ts";
import {
  type AdapterRegistry,
  buildProviders,
  type BuiltProviders,
  type ModelInfo,
  type PriceTable,
  type ProviderAdapter,
  ProviderSetupError,
  tableBytes,
} from "../../providers/index.ts";
import { computeLedger, priceResolver, type Ledger, type PriceResolver, type Spend } from "../cost/index.ts";
import { FileIndexCache, type IndexCache } from "./index-cache.ts";
import {
  type AgentSetup,
  attachmentKind,
  type ChangeKind,
  ChangeNotAllowed,
  type ChatEntry,
  contextEntries,
  createPipeline,
  createUlid,
  decodeText,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_RENDERER,
  EntryReader,
  findRenderer,
  foldSetup,
  FORMAT,
  type FormatVersion,
  idOf,
  mimeCharset,
  type ModelSetup,
  normalizeMime,
  type Renderers,
  type SetupChange,
  type TrimRule,
} from "../../transcript/index.ts";
import { journalIsLive, readJournal, requestAbortOf } from "./journal.ts";

/** The transcript, relative to the repository root. */
export { CHAT_FILE };
export { BLOBS_DIR };
/** The harness configuration, relative to the repository root. */
export { CONFIG_FILE };

const GITIGNORE = `# chattree: generated files and local secrets stay out of the repository
/.chattree/
`;
const GITATTRIBUTES = `# Transcripts are byte-exact: never convert line endings.
* -text
# Branches diverge by appending to the transcript; a merge keeps the receiving branch's version.
${CHAT_FILE} merge=ours
`;

export { ChangeNotAllowed };

import { ConversationError, NoModelPinned, WorkspaceDirty } from "./conversation-errors.ts";
import type {
  NewEntry,
  ConversationOptions,
  ConversationEvent,
  Activity,
  RepoStats,
  MaintenanceReport,
  CreateOptions,
  CompactOptions,
  InterruptOptions,
  Appended,
  RecoveryReport,
  JournalRecovery,
  EntryRef,
  ForkOptions,
  SpawnOptions,
  FinishOptions,
  MergeOutcome,
  MergeForkOptions,
  BlobGcOptions,
  BlobGcReport,
  SwitchWorkspaceOptions,
  SwitchWorkspaceResult,
  WorktreeCleanup,
  BranchInfo,
} from "./conversation-types.ts";
export { ConversationError, NoModelPinned, WorkspaceDirty };
export * from "./conversation-types.ts";
import { codeMergeProblem, type CodeMergeContext } from "./code-merge.ts";
import { CHAT_FILE, CONFIG_FILE, describeEntry, summarizeMerge } from "./entry-text.ts";
export { describeEntry, summarizeMerge };

const enc = new TextEncoder();
const dec = new TextDecoder();

/** What `fork` and `spawnSubagent` give back: the new branch, where it starts, and a handle on its worktree. */
export interface ForkResult {
  branch: string;
  /** The first commit on the new branch: the fork point plus its `branch_start` entry. */
  start: Appended;
  /** The commit the branch was forked from. */
  from: string;
  /** A handle on the new branch's worktree (when `checkout` is not false). */
  conversation: Conversation | undefined;
  /** What was done to give the worktree its own copy of each attached repository (ADR 38). */
  attached?: RestoreResult[];
}

/**
 * One branch of a conversation repository. Every mutation is a transaction: serialize within the process,
 * take the branch's lock file, check the transcript is exactly as we last left it, write, stage, commit; if
 * anything fails the transcript is restored from HEAD.
 */
export class Conversation {
  readonly host: Host;
  readonly git: Git;
  readonly dir: string;
  readonly branch: string;
  readonly pipeline: Pipeline<ChatEntry>;
  readonly store: HostBlobStore;
  /** What the last `open` had to repair. */
  readonly recovery: RecoveryReport;

  readonly #opts: ConversationOptions;
  readonly #file: string;
  readonly #lockPath: string;
  readonly #nextId: () => string;
  #size: number;
  /** The format version the file says it is in (from its last header); unknown until the header is appended. */
  #version: FormatVersion | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #sinceCheck = 0;
  #foreign: { entry: Appended; value: ChatEntry }[] = [];
  #head: string | undefined;
  #idx: { tip: string; refs: EntryRef[] } | undefined;
  #cache: IndexCache | undefined;
  #cacheReady = false;
  #delivery: Promise<void> = Promise.resolve();

  private constructor(
    host: Host,
    git: Git,
    dir: string,
    branch: string,
    lockPath: string,
    opts: ConversationOptions,
    size: number,
    recovery: RecoveryReport,
    version: FormatVersion | undefined,
  ) {
    this.host = host;
    this.git = git;
    this.dir = dir;
    this.branch = branch;
    this.#opts = opts;
    this.#lockPath = lockPath;
    this.#file = host.path.join(dir, CHAT_FILE);
    this.#size = size;
    this.#version = version;
    this.recovery = recovery;
    this.store = new HostBlobStore(host, host.path.join(dir, BLOBS_DIR));
    this.pipeline = createPipeline({ ...opts.pipeline, store: this.store });
    this.#nextId = createUlid(opts.now);
  }

  /** Learn where HEAD is, so the entry index can be extended incrementally. */
  async #init(): Promise<this> {
    this.#head = await this.git.head();
    return this;
  }

  // ---- events ----------------------------------------------------------------------------------------------

  #emit(event: ConversationEvent): void {
    const handler = this.#opts.onEvent;
    if (handler === undefined) return;
    this.#delivery = this.#delivery.then(async () => {
      try {
        await handler(event);
      } catch (e) {
        try {
          this.#opts.onEventError?.(e, event);
        } catch {
          /* a failing error handler must not stop delivery */
        }
      }
    });
  }

  #emitEntry(branch: string, entry: Appended, value: ChatEntry, recovered = false): void {
    this.#emit({ type: "entry", branch, entry, value, ...(recovered ? { recovered: true as const } : {}) });
    if (value.$tag === "agent_setup") this.#emit({ type: "setup_changed", branch, entry, value });
  }

  /** Resolves when every event emitted so far has been delivered to `onEvent`. */
  async flushEvents(): Promise<void> {
    await this.#delivery;
  }

  // ---- create / open ---------------------------------------------------------------------------------------

  /** Create a new conversation repository in `dir` (which must not already be a repository) with its header entry. */
  static async create(host: Host, dir: string, inOpts: CreateOptions = {}): Promise<Conversation> {
    if ((await host.fs.stat(host.path.join(dir, ".git"))) !== undefined) throw new ConversationError(`${dir} is already a git repository`);
    const { configText, opts } = await Conversation.#prepareCreate(inOpts);
    const git = await Git.init(host, dir, { branch: opts.branch ?? "main" });
    await git.setConfig("merge.ours.driver", "true");
    await host.fs.writeAtomic(host.path.join(dir, ".gitattributes"), enc.encode(GITATTRIBUTES));
    await host.fs.writeAtomic(host.path.join(dir, ".gitignore"), enc.encode(GITIGNORE));
    return Conversation.#start(host, git, dir, opts.branch ?? "main", opts, configText);
  }

  /**
   * Start a conversation in a git repository that already exists: the repository's top level, on the branch checked out
   * (not detached), with a clean working tree and no conversation yet. Writes `chat.yml`, `harness.yml` (when `config` is
   * given), the ignore and attribute entries (added to existing files, never replacing them; the attributes name only
   * the transcript and the blobs) and commits them with the header entry on that branch.
   *
   * What this means for the repository: from here on every entry commits whatever changed in the working tree since the
   * last commit, with the entry (that is how snapshots and rollback work), so edits made outside the conversation land in
   * its commits, on this branch. Use `create` for a repository of its own.
   */
  static async adopt(host: Host, dir: string, inOpts: CreateOptions = {}): Promise<Conversation> {
    if ((await host.fs.stat(host.path.join(dir, ".git"))) === undefined)
      throw new ConversationError(`${dir} is not a git repository's top level`);
    const git = await Git.open(host, { cwd: dir });
    if ((await git.text(["rev-parse", "--show-prefix"], { readOnly: true })) !== "")
      throw new ConversationError(`${dir} is inside a repository, not at its top level; adopt the top level`);
    const branch = await git.currentBranch();
    if (branch === undefined) throw new ConversationError("HEAD is detached; check out the branch the conversation should live on");
    for (const f of [CHAT_FILE, CONFIG_FILE])
      if ((await host.fs.stat(host.path.join(dir, f))) !== undefined)
        throw new ConversationError(`${f} already exists here: this repository already has a conversation`);
    const dirty = await git.status();
    if (dirty.length > 0)
      throw new ConversationError(
        `the working tree has ${dirty.length} uncommitted change(s); commit or stash them first (the conversation commits every change in the tree)`,
      );
    const { configText, opts } = await Conversation.#prepareCreate({ ...inOpts, branch });
    await git.setConfig("merge.ours.driver", "true");
    const append = async (file: string, wanted: string, marker: string): Promise<void> => {
      const path = host.path.join(dir, file);
      const old = (await host.fs.stat(path)) === undefined ? "" : dec.decode(await host.fs.read(path));
      if (old.includes(marker)) return;
      await host.fs.writeAtomic(path, enc.encode(`${old}${old === "" || old.endsWith("\n") ? "" : "\n"}${wanted}`));
    };
    await append(".gitignore", GITIGNORE, "/.chattree/");
    await append(
      ".gitattributes",
      `# Transcripts are byte-exact: never convert line endings. Branches diverge by appending; a merge keeps the receiving branch's version.\n/${CHAT_FILE} -text merge=ours\n/blobs/** -text\n`,
      `/${CHAT_FILE} `,
    );
    return Conversation.#start(host, git, dir, branch, opts, configText);
  }

  static async #prepareCreate(inOpts: CreateOptions): Promise<{ configText: string | undefined; opts: CreateOptions }> {
    let configText = inOpts.config;
    let opts: CreateOptions = inOpts;
    if (configText !== undefined) {
      const parsed = await parseConfig(configText, harnessConfig);
      if (!parsed.ok)
        throw new ConversationError(`invalid configuration: ${parsed.issues.map((i) => `${i.path || "file"}: ${i.message}`).join("; ")}`);
      if (inOpts.providers !== undefined) {
        opts = { ...inOpts, ...(await Conversation.#withProviders(parsed.value, inOpts)) };
        if (!configText.includes("yaml-language-server")) configText = `${SCHEMA_COMMENT}\n${configText}`;
      }
    }
    return { configText, opts };
  }

  static async #start(
    host: Host,
    git: Git,
    dir: string,
    branch: string,
    opts: CreateOptions,
    configText: string | undefined,
  ): Promise<Conversation> {
    const convo = await Conversation.#load(host, git, dir, branch, opts, 0, { truncatedBytes: 0, recovered: [], cleaned: [] }, undefined);
    if (configText !== undefined) {
      await host.fs.writeAtomic(host.path.join(dir, CONFIG_FILE), enc.encode(configText));
      // The user is creating this conversation with this file.
      await new TrustStore(host, await git.commonDir()).set(branch, configHash(enc.encode(configText)));
    }
    if (opts.providers !== undefined) await Conversation.#writeSchema(host, git, dir, opts.providers.registry);
    await convo.#transaction(async () => {
      await convo.#appendLocked({ $tag: "header", ...FORMAT });
    });
    return convo;
  }

  /** Validate the providers, resolve their secrets, build them, and add the secrets to the redaction patterns. */
  static async #withProviders(config: HarnessConfig, opts: ConversationOptions): Promise<Pick<ConversationOptions, "built" | "pipeline">> {
    const p = opts.providers;
    if (p === undefined) throw new ConversationError("there are no providers to build");
    let built: BuiltProviders;
    try {
      built = await buildProviders(config.providers, p.registry, p.secrets);
    } catch (e) {
      if (e instanceof ProviderSetupError)
        throw new ConversationError(`${CONFIG_FILE}: ${e.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
      throw new ConversationError(`could not resolve the providers' secrets: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { built, pipeline: { ...opts.pipeline, redact: [...(opts.pipeline?.redact ?? []), ...redactionPatterns(built.secretValues)] } };
  }

  /** Write the editor schema, but only where git ignores it (`git add -A` must never commit it). */
  static async #writeSchema(host: Host, git: Git, dir: string, registry: AdapterRegistry): Promise<void> {
    if ((await git.run(["check-ignore", "-q", "--", SCHEMA_PATH], { ok: [1], readOnly: true })).exitCode !== 0) return;
    const path = host.path.join(dir, ...SCHEMA_PATH.split("/"));
    const data = enc.encode(`${JSON.stringify(configJsonSchema(registry), null, 2)}\n`);
    const old = (await host.fs.stat(path)) === undefined ? undefined : await host.fs.read(path);
    if (old === undefined || old.length !== data.length || !old.every((b, i) => b === data[i])) await host.fs.writeAtomic(path, data);
  }

  /** The adapters built from `harness.yml` at `open`, by provider name. Empty without the `providers` option. */
  get providers(): ReadonlyMap<string, ProviderAdapter> {
    return this.#opts.built?.adapters ?? new Map();
  }

  /** The clock the conversation was opened with. */
  get now(): () => number {
    return this.#opts.now ?? Date.now;
  }

  /** Who may run which thread (`lease.ts`): the store this process shares for the repository, unless the options gave one. */
  leaseStore(): Promise<LeaseStore> {
    // Decided once per handle: `leases.remote` is read when the first lease is looked at.
    return (this.#leases ??= this.#makeLeaseStore());
  }
  #leases: Promise<LeaseStore> | undefined;

  async #makeLeaseStore(): Promise<LeaseStore> {
    if (this.#opts.leases !== undefined) return this.#opts.leases;
    const common = await this.git.commonDir();
    const cfg = await this.readConfig();
    const remote = cfg?.ok === true ? cfg.value.leases?.remote : undefined;
    // With `leases.remote` the lease is a ref on that remote, so clones that do not share this git directory agree on
    // who runs a thread.
    if (remote !== undefined)
      return sharedLeaseStore(
        this.host.fs,
        `${common}\0ref:${remote}`,
        () => new LeaseStore(refLeaseBackend(this.git, { remote, now: this.now })),
      );
    return sharedLeaseStore(
      this.host.fs,
      common,
      () => new LeaseStore(this.host.fs, (b) => this.host.path.join(common, "chattree", "leases", `${encodeURIComponent(b)}.lease`)),
    );
  }

  /** The clock and owner probe the lease calls need. */
  get leaseEnv(): LeaseEnv {
    return { now: this.now, ...(this.#opts.isOwnerDead === undefined ? {} : { isDead: this.#opts.isOwnerDead }) };
  }

  /** Whether a loop is running this thread (or a job of it), is gone, or nothing is. Default: this thread. */
  async leaseState(branch: string = this.branch): Promise<LeaseState> {
    return (await this.leaseStore()).inspect(branch, this.leaseEnv);
  }

  /** See `ConversationOptions.journalStaleMs`. */
  get journalStaleMs(): number {
    return this.#opts.journalStaleMs ?? 60_000;
  }

  /** One provider's adapter by the name used in `harness.yml` and in `agent_setup.model.provider`. */
  provider(name: string): ProviderAdapter {
    const a = this.providers.get(name);
    if (a === undefined)
      throw new ConversationError(
        `no provider named ${JSON.stringify(name)}${this.providers.size === 0 ? " (open the conversation with the `providers` option)" : ` (have: ${[...this.providers.keys()].join(", ")})`}`,
      );
    return a;
  }

  /**
   * Open the conversation checked out in `dir`, repairing what a crash can leave behind: an incomplete entry at
   * the end of the transcript is removed, and complete entries that were never committed are committed.
   */
  static async open(host: Host, dir: string, inOpts: ConversationOptions = {}): Promise<Conversation> {
    const git = await Git.open(host, { cwd: dir });
    let opts = inOpts;
    const branch = await git.currentBranch();
    if (branch === undefined) throw new ConversationError("HEAD is detached; check out the conversation's branch first");
    if (inOpts.providers !== undefined && inOpts.built === undefined) {
      const file = host.path.join(dir, CONFIG_FILE);
      const bytes = (await host.fs.stat(file)) === undefined ? undefined : await host.fs.read(file);
      // A file the user has not approved is not read for providers: a provider entry names the environment variables
      // whose secrets it is given, so an unreviewed file must not get them.
      const trusted =
        inOpts.configTrust === "ignore" ||
        judge(await new TrustStore(host, await git.commonDir()).get(branch), configHash(bytes)).state === "trusted";
      if (trusted) {
        const parsed = bytes === undefined ? undefined : await parseConfig(dec.decode(bytes), harnessConfig);
        if (parsed !== undefined && !parsed.ok)
          throw new ConversationError(`invalid configuration: ${parsed.issues.map((i) => `${i.path || "file"}: ${i.message}`).join("; ")}`);
        opts = { ...inOpts, ...(await Conversation.#withProviders(parsed?.value ?? parse(harnessConfig, {}), inOpts)) };
      }
      await Conversation.#writeSchema(host, git, dir, inOpts.providers.registry);
    }
    const gitDir = await git.gitDir();
    if ((await host.fs.stat(host.path.join(gitDir, "MERGE_HEAD"))) !== undefined)
      throw new ConversationError("a merge is in progress; finish or abort it first");
    const lockPath = await Conversation.#lockPathFor(host, git, branch);
    const lock = await acquireLock(host.fs, lockPath, { ...opts.lock, ...(opts.now === undefined ? {} : { now: opts.now }) });
    let convo: Conversation;
    try {
      const cleaned = await tidy(host, git, dir, opts);
      const { size, report, recoveredEntries, version } = await recoverTranscript(host, git, dir, opts);
      report.cleaned = cleaned;
      convo = await Conversation.#load(host, git, dir, branch, opts, size, report, version);
      if (report.truncatedBytes > 0 || report.recovered.length > 0 || report.cleaned.length > 0)
        convo.#emit({ type: "recovery", branch, report });
      for (const [i, r] of report.recovered.entries()) convo.#emitEntry(branch, r, nth(recoveredEntries, i), true);
    } finally {
      await lock.release();
    }
    await convo.#recoverJournal();
    await convo.#transaction(() => convo.#autoMaintain(true).then(() => undefined));
    return convo;
  }

  /**
   * What is happening on this thread, from the request journal: nothing, a request in flight (`live`), or a request whose
   * process has gone quiet for longer than `journalStaleMs` (`live: false`: it crashed or its host was suspended; `recoverRequest()`
   * records what it got). Works across processes, since the journal is a file beside the repository.
   */
  async activity(): Promise<Activity> {
    const path = await this.journalPath();
    const st = await this.host.fs.stat(path);
    if (st === undefined) return { state: "idle" };
    const j = await readJournal(this.host, path);
    if (j === undefined) return { state: "idle" };
    return {
      state: "request",
      live: await journalIsLive(this.host, path, this.journalStaleMs, this.#opts.now),
      since: j.start.at,
      provider: j.start.provider,
      model: j.start.model,
      ...(j.start.owner === undefined ? {} : { owner: j.start.owner }),
      ...(j.start.nonce === undefined ? {} : { nonce: j.start.nonce }),
      ...(st.mtimeMs === undefined ? {} : { lastWrite: st.mtimeMs }),
    };
  }

  /**
   * Ask the request in flight on this thread to stop, from any process: a marker beside the journal, noticed by the
   * owner within its poll interval (250 ms), which records what had arrived as `interrupted` by the user. Resolves to
   * `requested`, `none` (nothing is running) or `stale` (the owner is gone: call `recoverRequest()` instead).
   */
  async requestAbort(): Promise<"requested" | "none" | "stale"> {
    const a = await this.activity();
    if (a.state === "idle") return "none";
    if (!a.live) return "stale";
    if (a.nonce === undefined) return "none";
    await requestAbortOf(this.host, await this.journalPath(), a.nonce);
    return "requested";
  }

  /**
   * Record what a request that died on this thread had received (what `open` does), now. Does nothing to a request that
   * may still be running.
   */
  async recoverRequest(): Promise<JournalRecovery | undefined> {
    await this.#recoverJournal();
    return this.recovery.journal;
  }

  /** Where this branch's request journal lives (see `harness/conversation/journal.ts`). */
  async journalPath(): Promise<string> {
    return this.host.path.join(await this.git.commonDir(), "chattree", "journal", `${encodeURIComponent(this.branch)}.jsonl`);
  }

  /**
   * A request that was in flight when the process died left a journal. Turn it into the transcript: the finished
   * response if the stream had completed, else the stored response fetched from the provider (when the adapter can
   * and the id is known), else an `interrupted` entry holding what had arrived. A journal recent enough that its
   * owner may be alive is left alone.
   */
  #recoverJournal(): Promise<void> {
    return recoverJournal({
      host: this.host,
      branch: this.branch,
      recovery: this.recovery,
      providers: this.providers,
      journalStaleMs: this.#opts.journalStaleMs ?? 60_000,
      recoveryTimeoutMs: this.#opts.recoveryTimeoutMs ?? 10_000,
      now: this.#opts.now,
      journalPath: () => this.journalPath(),
      setup: () => this.setup(),
      readEntries: () => this.readEntries(),
      transaction: (fn) => this.#transaction(fn),
      appendLocked: (entry) => this.#appendLocked(entry),
      appendResponseLocked: (response, observed) => this.#appendResponseLocked(response, observed),
      emit: (event) => this.#emit(event),
    });
  }

  static async #load(
    host: Host,
    git: Git,
    dir: string,
    branch: string,
    opts: ConversationOptions,
    size: number,
    report: RecoveryReport,
    version: FormatVersion | undefined,
  ): Promise<Conversation> {
    const lockPath = await Conversation.#lockPathFor(host, git, branch);
    return new Conversation(host, git, dir, branch, lockPath, opts, size, report, version).#init();
  }

  static async #lockPathFor(host: Host, git: Git, branch: string): Promise<string> {
    return host.path.join(await git.commonDir(), "chattree", "locks", `${encodeURIComponent(branch)}.lock`);
  }

  // ---- commits ---------------------------------------------------------------------------------------------

  // ---- mutations -------------------------------------------------------------------------------------------

  /**
   * Run `fn` under the branch lock, after every earlier transaction on this handle, then check whether housekeeping is
   * due. A failure in `fn` releases the lock and does not stop later transactions.
   */
  #transaction<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(async () => {
      const lock = await acquireLock(this.host.fs, this.#lockPath, {
        ...this.#opts.lock,
        ...(this.#opts.now === undefined ? {} : { now: this.#opts.now }),
      });
      try {
        const result = await fn();
        await this.#autoMaintain();
        return result;
      } finally {
        await lock.release();
      }
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  // ---- attachments -----------------------------------------------------------------------------------------

  /**
   * Store a file and return the part to put in a `user` entry's `content`. The host names the media type (a browser
   * has it already; a CLI wrapper detects it however it likes); it is required, never guessed here. Refused: a type
   * no model is given (only images png/jpeg/gif/webp, PDFs and text types are), an empty file, and a file over
   * `attachments.max_bytes` in `harness.yml` (default 20 MiB). The bytes are written as a blob now and committed with
   * the entry that refers to them.
   */
  async attach(
    bytes: Uint8Array,
    opts: { mime: string; name?: string; charset?: string },
  ): Promise<{ $tag: "attachment"; name?: string; charset?: string; data: { $tag: "blob"; sha256: string; bytes: number; mime: string } }> {
    const mime = normalizeMime(opts.mime ?? "");
    const charset = (opts.charset ?? mimeCharset(opts.mime ?? ""))?.toLowerCase();
    if (mime === undefined)
      throw new ConversationError(`attach needs the file's media type as type/subtype, got ${JSON.stringify(opts.mime)}`);
    if (attachmentKind(mime) === undefined)
      throw new ConversationError(
        `${mime} files cannot be given to a model (pictures, sound and PDFs of the kinds in transcript/formats.ts, and text types)`,
      );
    if (bytes.length === 0) throw new ConversationError("the file is empty");
    if (attachmentKind(mime) === "text") {
      try {
        decodeText(bytes, charset);
      } catch (e) {
        throw new ConversationError(`${opts.name ?? "the file"} cannot be attached as text: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const cfg = await this.readConfig();
    const max = cfg?.ok === true ? cfg.value.attachments.max_bytes : DEFAULT_MAX_ATTACHMENT_BYTES;
    if (bytes.length > max)
      throw new ConversationError(`the file is ${bytes.length} bytes, over the limit of ${max} (attachments.max_bytes in harness.yml)`);
    const sha256 = await this.store.put(bytes);
    return {
      $tag: "attachment",
      ...(opts.name === undefined ? {} : { name: opts.name }),
      ...(charset === undefined || attachmentKind(mime) !== "text" ? {} : { charset }),
      data: { $tag: "blob", sha256, bytes: bytes.length, mime },
    };
  }

  // ---- continuing ------------------------------------------------------------------------------------------

  /**
   * Answer an `interrupted` entry with a new user message asking the model to carry on, so the host can call
   * `runRequest` again. The interrupted entry must be the last in the transcript (setup changes after it do not
   * count); it stays as it is, partial text and all, and the model sees both it and the new message. The message is
   * ordinary stored text (`instruction`, default: say the reply was cut off and to continue from where it stopped),
   * so it never changes meaning when renderers do. The commit carries `Chattree-Continues: <interrupted id>`.
   */
  continueInterrupted(opts: { instruction?: string; renderers?: Renderers } = {}): Promise<Appended> {
    return this.#transaction(async () => {
      const entries = (await this.readEntries()).flatMap((e) => (e.ok ? [e.value] : []));
      let last: ChatEntry | undefined;
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = nth(entries, i);
        if (e.$tag === "agent_setup") continue;
        last = e;
        break;
      }
      if (last?.$tag !== "interrupted")
        throw new ConversationError(
          `there is nothing to continue: the last entry is ${last === undefined ? "missing" : `a ${last.$tag}`}, not an interrupted reply`,
        );
      const text = opts.instruction ?? findRenderer(foldSetup(entries).renderer ?? DEFAULT_RENDERER, opts.renderers).continueInterrupted();
      return this.#appendLocked({ $tag: "user", content: [{ $tag: "text", text }] }, [["Chattree-Continues", last.id]]);
    });
  }

  // ---- maintenance -----------------------------------------------------------------------------------------

  async #repoStats(): Promise<RepoStats> {
    const out = await this.git.text(["count-objects", "-v"], { readOnly: true });
    const n = (k: string): number => Number(new RegExp(`^${k}: (\\d+)$`, "m").exec(out)?.[1] ?? 0);
    return { looseObjects: n("count"), packs: n("packs"), bytes: (n("size") + n("size-pack")) * 1024 };
  }

  /**
   * Called inside the branch lock after each transaction, and once at open: look every `check_every` calls. Never fails
   * the caller.
   */
  async #autoMaintain(first = false): Promise<void> {
    try {
      const cfg = await this.readConfig();
      const m = cfg?.ok === true ? cfg.value.maintenance : { auto: true, check_every: 200, loose_objects: 1000, packs: 20 };
      if (!m.auto) return;
      if (!first && ++this.#sinceCheck < m.check_every) return;
      this.#sinceCheck = 0;
      await this.#maintainLocked(false, m);
    } catch {
      /* housekeeping is best effort; the next check tries again */
    }
  }

  async #maintainLocked(force: boolean, m: { loose_objects: number; packs: number }): Promise<MaintenanceReport> {
    const before = await this.#repoStats();
    const action = before.packs > m.packs ? "consolidate" : force || before.looseObjects > m.loose_objects ? "pack_loose" : "none";
    if (action === "none") return { action, before, after: before };
    // `repack -d` packs reachable loose objects and removes the ones now packed; objects written but not yet
    // committed (a blob for an entry being appended elsewhere) are unreachable, so they stay loose and safe.
    await this.git.run(action === "consolidate" ? ["repack", "-a", "-d", "-q"] : ["repack", "-d", "-q"]);
    const report: MaintenanceReport = { action, before, after: await this.#repoStats() };
    this.#emit({ type: "maintenance", branch: this.branch, report });
    return report;
  }

  /**
   * Pack the repository's loose objects now (and merge packs past the `maintenance.packs` threshold), whatever the
   * thresholds say about loose objects. Runs automatically (see `maintenance` in `harness.yml`); call this to do it
   * at a moment of the host's choosing. Nothing reachable is ever deleted.
   */
  maintain(): Promise<MaintenanceReport> {
    return this.#transaction(async () => {
      const cfg = await this.readConfig();
      const m = cfg?.ok === true ? cfg.value.maintenance : { loose_objects: 1000, packs: 20 };
      return this.#maintainLocked(true, m);
    });
  }

  /**
   * Append one entry and commit it, together with whatever changed in the working tree since the last commit
   * (files the agent wrote, new blobs). Entries are appended in call order.
   */
  append(entry: NewEntry): Promise<Appended> {
    return this.#transaction(() => this.#appendLocked(entry));
  }

  /**
   * Append many entries, each its own commit, with a fixed number of git processes instead of a few per entry
   * (importing a transcript, replaying a session). Pending workspace changes are committed first as a snapshot,
   * so the entry commits hold only the transcript and its blobs. All entries are written to the transcript
   * before any is committed, as with `append`, so a crash leaves them for `open` to commit; the commits are
   * then written in one `git fast-import` and the branch moves once, so either all of them are in the history
   * or none is. Cost grows with the transcript's size times the number of entries, as with separate appends.
   */
  appendMany(inputs: readonly NewEntry[]): Promise<Appended[]> {
    return this.#transaction(() => this.#appendManyLocked(inputs));
  }

  /**
   * Whether the file says an older minor than this build writes. Such a file gets a new header before this build's first entry in it, since
   * what the entry may hold is what this build's minor allows, and an older build must refuse the file from there on.
   */
  #behind(): boolean {
    return this.#version !== undefined && this.#version.major === FORMAT.major && this.#version.minor < FORMAT.minor;
  }

  async #appendManyLocked(inputs: readonly NewEntry[]): Promise<Appended[]> {
    if (inputs.length === 0) return [];
    if (this.#behind() && inputs[0]?.$tag !== "header") inputs = [{ $tag: "header", ...FORMAT }, ...inputs];
    await this.#snapshotLocked();
    const before = await this.#assertIntact();
    const head = await this.git.head();
    if (head === undefined) throw new ConversationError("the conversation has no commits");

    // Encode everything first: an entry that does not validate must leave nothing behind.
    const items: { id: string; tag: string; value: ChatEntry; bytes: Uint8Array; blobs: Map<string, Uint8Array> }[] = [];
    for (const input of inputs) {
      const recorder = new RecordingBlobStore(this.store);
      const pipeline = createPipeline({ ...this.#opts.pipeline, store: recorder });
      const withId = input.$tag === "header" || input.id !== undefined ? input : { ...input, id: this.#nextId() };
      const entry = await pipeline.encode(withId);
      const decoded = await pipeline.decode(entry);
      if (!decoded.ok) throw new ConversationError(`${input.$tag} entry failed to decode after encoding`);
      items.push({
        id: idOf(decoded.value) ?? "",
        tag: decoded.tag,
        value: decoded.value,
        bytes: encodeEntry(entry),
        blobs: recorder.blobs,
      });
    }
    const total = items.reduce((n, i) => n + i.bytes.length, 0);
    const existing = await this.host.fs.read(this.#file);
    const full = new Uint8Array(before + total);
    full.set(existing.subarray(0, before));
    let at = before;
    const ends: number[] = [];
    for (const i of items) {
      full.set(i.bytes, at);
      at += i.bytes.length;
      ends.push(at);
    }

    let commits: string[];
    try {
      // Blobs go down before the transcript that refers to them.
      for (const item of items) for (const data of item.blobs.values()) await this.store.put(data);
      await this.host.fs.append(this.#file, full.subarray(before), { sync: true });
      const after = (await this.host.fs.stat(this.#file))?.size ?? 0;
      if (after !== full.length)
        throw new ConversationError(`${CHAT_FILE} is ${after} bytes after appending, expected ${full.length}: something else wrote to it`);
      const committer = this.#opts.committer ?? DEFAULT_COMMITTER;
      const seenBlobs = new Set<string>();
      commits = await this.git.importCommits(
        `refs/heads/${this.branch}`,
        head,
        items.map((item, k) => {
          const c = commitFor(item.value, item.id, nth(ends, k), this.#opts);
          // A blob goes in with the first entry that refers to it, as it would with separate appends.
          const blobFiles = [...item.blobs]
            .map(([hash, data]) => ({ path: HostBlobStore.relativePath(hash), data }))
            .filter((b) => !seenBlobs.has(b.path));
          for (const b of blobFiles) seenBlobs.add(b.path);
          const files = [{ path: CHAT_FILE, data: full.subarray(0, ends[k]) }, ...blobFiles];
          return {
            message: c.message,
            trailers: c.trailers,
            author: c.author,
            committer: c.committer ?? committer,
            ...("date" in c && c.date !== undefined ? { date: c.date } : {}),
            files,
          };
        }),
      );
    } catch (e) {
      if ((await this.git.head().catch(() => undefined)) === head) await this.#rollback(before);
      throw e;
    }
    this.#size = full.length;
    for (const item of items) if (item.value.$tag === "header") this.#version = { major: item.value.major, minor: item.value.minor };
    // The commits bypassed the index; bring it back in line. If this fails the next staging heals it.
    await this.git.syncIndex().catch(() => undefined);
    const out: Appended[] = [];
    for (const [k, item] of items.entries()) {
      const a = { id: item.id, tag: item.tag, commit: nth(commits, k), offset: nth(ends, k) };
      out.push(a);
      this.#advance(a.commit, { id: item.id === "" ? undefined : item.id, tag: item.tag, commit: a.commit, offset: a.offset });
      this.#emitEntry(this.branch, a, item.value);
    }
    return out;
  }

  async #appendLocked(input: NewEntry, extraTrailers: readonly [string, string][] = []): Promise<Appended> {
    if (this.#behind() && input.$tag !== "header") await this.#appendLocked({ $tag: "header", ...FORMAT });
    const withId = input.$tag === "header" || input.id !== undefined ? input : { ...input, id: this.#nextId() };
    const entry = await this.pipeline.encode(withId);
    const bytes = encodeEntry(entry);
    const decoded = await this.pipeline.decode(entry);
    if (!decoded.ok) throw new ConversationError("entry failed to decode after encoding");
    const id = idOf(decoded.value) ?? "";

    const before = await this.#assertIntact();

    try {
      await this.host.fs.append(this.#file, bytes, { sync: true });
      const after = (await this.host.fs.stat(this.#file))?.size ?? 0;
      if (after !== before + bytes.length)
        throw new ConversationError(
          `${CHAT_FILE} is ${after} bytes after appending ${bytes.length} to ${before}: something else wrote to it`,
        );
      await this.#recordAttached();
      await this.git.addAll();
      const commit = await this.git.commit(commitFor(decoded.value, id, after, this.#opts, false, extraTrailers));
      this.#size = after;
      if (decoded.value.$tag === "header") this.#version = { major: decoded.value.major, minor: decoded.value.minor };
      this.#advance(commit, { id: id === "" ? undefined : id, tag: decoded.tag, commit, offset: after });
      const appended = { id, tag: decoded.tag, commit, offset: after };
      this.#emitEntry(this.branch, appended, decoded.value);
      return appended;
    } catch (e) {
      await this.#rollback(before);
      throw e;
    }
  }

  /** The transcript must be exactly as this handle left it and end with a complete entry. Returns its length. */
  async #assertIntact(): Promise<number> {
    const size = (await this.host.fs.stat(this.#file))?.size ?? 0;
    if (size !== this.#size && !(await this.#adopt(size))) {
      throw new ConversationError(
        `${CHAT_FILE} is ${size} bytes but this handle expected ${this.#size}: it was changed by something else; reopen the conversation`,
      );
    }
    const tail = size === 0 ? new Uint8Array(0) : await this.host.fs.readRange(this.#file, Math.max(0, size - 2), 2);
    if (!endsCleanly(tail))
      throw new ConversationError(`${CHAT_FILE} does not end with a complete entry; reopen the conversation to repair it`);
    return size;
  }

  /**
   * Another process sharing this worktree appended and committed since this handle last looked. Adopt that if it is
   * clean (the transcript ends on an entry, HEAD descends from what this handle knew, and the newest commit's offset
   * is the file's size, so nothing is half-written); the entries found are announced as foreign. Anything else is
   * left for `open` to repair. Called under the branch lock, so no writer is mid-append.
   */
  async #adopt(size: number): Promise<boolean> {
    if (size < this.#size) return false;
    const tail = size === 0 ? new Uint8Array(0) : await this.host.fs.readRange(this.#file, Math.max(0, size - 2), 2);
    if (!endsCleanly(tail)) return false;
    const head = await this.git.head();
    if (head === undefined) return false;
    if (this.#head !== undefined && head !== this.#head && !(await this.git.isAncestor(this.#head, head))) return false;
    const [tip] = await this.git.log(head, { maxCount: 1 });
    if (Number(tip?.trailers["Chattree-Offset"]?.[0]) !== size) return false;
    const before = this.#size;
    const oldHead = this.#head;
    const bytes = await this.host.fs.readRange(this.#file, before, size - before);
    this.#size = size;
    this.#head = head;
    try {
      const reader = new EntryReader(this.#version);
      const decoded: DecodeResult<ChatEntry>[] = [];
      for (const e of parseFile(bytes).entries) decoded.push(await reader.decode(e));
      this.#version = reader.version ?? this.#version;
      const refs = oldHead === undefined || oldHead === head ? [] : await this.#indexOf(head, oldHead);
      const found: { entry: Appended; value: ChatEntry }[] = [];
      for (const [i, d] of decoded.entries()) {
        const ref = refs[i];
        if (d.ok && ref !== undefined && refs.length === decoded.length)
          found.push({ entry: { id: ref.id ?? "", tag: ref.tag, commit: ref.commit, offset: ref.offset }, value: d.value });
      }
      this.#foreign.push(...found);
      // Only the newest 1000 are kept for `sync` to return.
      if (this.#foreign.length > 1000) this.#foreign.splice(0, this.#foreign.length - 1000);
      for (const f of found) this.#emit({ type: "entry", branch: this.branch, entry: f.entry, value: f.value, foreign: true });
    } catch {
      /* announcing is best effort: the handle itself is consistent */
    }
    return true;
  }

  /**
   * Take in what other processes sharing this worktree have appended (an append does this by itself). Resolves to the
   * entries found, oldest first, which are also delivered to `onEvent` with `foreign: true`.
   */
  sync(): Promise<{ entry: Appended; value: ChatEntry }[]> {
    return this.#transaction(async () => {
      await this.#assertIntact();
      return this.#foreign.splice(0);
    });
  }

  /**
   * Yield entries other processes append to this thread, as they appear, until `signal` aborts. Polls the transcript's
   * size every `pollMs` (default 400 ms) and takes the branch lock only when it has changed.
   */
  async *watch(opts: { signal: AbortSignal; pollMs?: number }): AsyncGenerator<{ entry: Appended; value: ChatEntry }> {
    const ms = opts.pollMs ?? 400;
    while (!opts.signal.aborted) {
      const size = (await this.host.fs.stat(this.#file))?.size ?? 0;
      if (size !== this.#size) {
        const found = await this.sync().catch(() => []);
        for (const f of found) yield f;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        opts.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  /** Record a new commit on this branch: keeps the entry index and head current. */
  #advance(commit: string, ref?: EntryRef): void {
    if (this.#idx !== undefined && this.#idx.tip === this.#head) {
      if (ref !== undefined) this.#idx.refs.push(ref);
      this.#idx.tip = commit;
    }
    this.#head = commit;
  }

  /** Undo a failed append: restore the transcript from HEAD (a no-op if the commit did in fact land). */
  async #rollback(expectedBefore: number): Promise<void> {
    try {
      await this.git.restore([CHAT_FILE]);
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      // Without a HEAD (a failed first commit) there is nothing to restore from: cut the file back instead.
      await this.host.fs.truncate(this.#file, expectedBefore);
    }
    this.#size = (await this.host.fs.stat(this.#file))?.size ?? 0;
  }

  // ---- other events ----------------------------------------------------------------------------------------

  /** Record that the turn was cut short, keeping whatever had been received. */
  interrupt(opts: InterruptOptions): Promise<Appended> {
    return this.#transaction(async () => {
      await opts.guard?.();
      return this.#appendLocked({
        $tag: "interrupted",
        by: opts.by,
        partial: opts.partial ?? [],
        ...(opts.error === undefined ? {} : { error: opts.error }),
        ...(opts.usage === undefined ? {} : { usage: opts.usage }),
      });
    });
  }

  /**
   * Record a compaction: entries `from` through `to` are replaced, in what the model sees, by `summary`. Nothing
   * is rewritten (see `contextEntries`). Both ends must be visible in the current context, so a range can
   * never start or end inside something already compacted; it can contain earlier summaries whole.
   */
  compact(opts: CompactOptions): Promise<Appended> {
    return this.#transaction(async () => {
      const entries = await this.readEntries();
      const values: ChatEntry[] = [];
      for (const [i, e] of entries.entries()) {
        if (!e.ok) throw new ConversationError(`entry ${i + 1} no longer validates, so the context cannot be computed; cannot compact`);
        values.push(e.value);
      }
      const visible = contextEntries(values).map((e) => ("id" in e ? e.id : undefined));
      const a = visible.indexOf(opts.from);
      const b = visible.indexOf(opts.to);
      if (a < 0) throw new ConversationError(`${opts.from} is not an entry in the current context`);
      if (b < 0) throw new ConversationError(`${opts.to} is not an entry in the current context`);
      if (a > b) throw new ConversationError("a compaction must run from an earlier entry to a later one");
      return this.#appendLocked({
        $tag: "compaction",
        replaces: { from: opts.from, to: opts.to },
        summary: opts.summary,
        ...(opts.model === undefined ? {} : { model: opts.model }),
        ...(opts.usage === undefined ? {} : { usage: opts.usage }),
        ...(opts.by === undefined ? {} : { by: opts.by }),
      });
    });
  }

  /**
   * Record a trim: from now on the model is shown the entries up to and including `upto` with what `rule` names left
   * out (`trimRules`). Nothing is rewritten. `upto` must be an entry of the current context.
   */
  trim(opts: { upto: string; rule: TrimRule; by: "user" | "auto" }): Promise<Appended> {
    return this.#transaction(async () => {
      const entries = await this.readEntries();
      const values: ChatEntry[] = [];
      for (const [i, e] of entries.entries()) {
        if (!e.ok) throw new ConversationError(`entry ${i + 1} no longer validates, so the context cannot be computed; cannot trim`);
        values.push(e.value);
      }
      if (!contextEntries(values).some((e) => "id" in e && e.id === opts.upto))
        throw new ConversationError(`${opts.upto} is not an entry in the current context`);
      return this.#appendLocked({ $tag: "trim", upto: opts.upto, rule: opts.rule, by: opts.by });
    });
  }

  // ---- cost ------------------------------------------------------------------------------------------------

  /** The effective price table of a provider (bundled plus the config's overrides), as built at `open`. */
  priceTable(provider: string): PriceTable | undefined {
    return this.#opts.built?.prices.get(provider);
  }

  /** The models each provider's catalog lists (`harness.yml`'s own entries included), by provider; empty when the providers were not built. */
  get catalog(): ReadonlyMap<string, Readonly<Record<string, ModelInfo>>> {
    return this.#opts.built?.models ?? new Map();
  }

  /** What is known about a model of a provider (dated ids match the entry they extend). */
  modelInfo(provider: string, model: string): ModelInfo | undefined {
    const all = this.#opts.built?.models.get(provider);
    if (all === undefined) return undefined;
    if (all[model] !== undefined) return all[model];
    const key = Object.keys(all)
      .filter((k) => model.startsWith(k) && /^-(\d{4}-\d{2}-\d{2}|\d{8})$/.test(model.slice(k.length)))
      .sort((a, b) => b.length - a.length)[0];
    return key === undefined ? undefined : all[key];
  }

  /** Finds the table a setup is pinned to: a provider's current table, or the blob it was stored in. */
  priceResolver(): PriceResolver {
    return priceResolver(this.#opts.built?.prices.values() ?? [], async (hash) => this.store.get(hash));
  }

  /**
   * Pin the provider's current price table in the agent's setup, storing the table as a blob so the cost of this
   * history is the same on every replay. Pins the table of the agent's model's provider unless one is named. Doing
   * this again after a price change is the explicit mutation that accepts the new prices (`pricing_changed`).
   */
  async pinPricing(provider?: string): Promise<Appended | undefined> {
    const name = provider ?? (await this.setup()).model?.provider;
    if (name === undefined) throw new NoModelPinned("pin prices");
    const table = this.priceTable(name);
    if (table === undefined)
      throw new ConversationError(
        `no price table for provider ${JSON.stringify(name)} (open the conversation with the \`providers\` option)`,
      );
    const hash = await this.store.put(tableBytes(table));
    return this.setupChange({ pricing: { table: hash } }, { allow: ["pricing_changed"] });
  }

  /** What this branch has cost so far, priced under the tables its setups pinned. */
  async ledger(): Promise<Ledger> {
    const entries = (await this.readEntries()).flatMap((e) => (e.ok ? [e.value] : []));
    return computeLedger(entries, this.priceResolver());
  }

  // ---- configuration ---------------------------------------------------------------------------------------

  #threadConfig: ThreadConfig | undefined;
  /** This thread's `harness.yml`: trust, grants and changes. */
  get #config(): ThreadConfig {
    return (this.#threadConfig ??= new ThreadConfig({
      host: this.host,
      git: this.git,
      dir: this.dir,
      branch: this.branch,
      configTrust: this.#opts.configTrust,
      providerRegistry: this.#opts.providers?.registry,
      committer: this.#opts.committer ?? DEFAULT_COMMITTER,
      now: () => this.now(),
      date: () => dateOpt(this.#opts),
      transaction: (fn) => this.#transaction(fn),
      assertIntact: () => this.#assertIntact(),
      advance: (commit) => this.#advance(commit),
    }));
  }

  /** Whether `harness.yml` is the file the user approved for this thread. */
  configTrust(): Promise<ConfigTrust> {
    return this.#config.trust();
  }

  /**
   * Approve the `harness.yml` the thread has now. The caller shows the user what it is first; a thread opened without it
   * needs opening again to use providers.
   */
  approveConfig(): Promise<ConfigTrust> {
    return this.#config.approve();
  }

  /** Throws `ConfigNotTrusted` unless `harness.yml` is the approved file. The loop and every request check this. */
  assertConfigTrusted(): Promise<void> {
    return this.#config.assertTrusted();
  }

  /**
   * Read and validate `harness.yml`, the outside-world configuration (providers, limits, host wiring). It is
   * an ordinary file in the repository: edits are committed with the workspace and their history is git's.
   * Undefined if there is no such file.
   */
  readConfig(): Promise<ConfigResult<HarnessConfig> | undefined> {
    return this.#config.read();
  }

  // ---- approvals -------------------------------------------------------------------------------------------

  /**
   * Where the loop reads and writes the user's grants: the `tools.<name>.allow` maps of `harness.yml`. A grant is a change
   * to that file; by default it is committed with whatever commit comes next, and `commit: true` makes it a commit of its
   * own (only the file), so a long-lived grant has a place in history.
   */
  grantStore(): GrantStore {
    return this.#config.grantStore();
  }

  /** Remove one key of a tool, or all of them (`key` undefined). For `/tools revoke`. */
  revokeGrant(tool: string, key: string | undefined, opts: { commit?: boolean } = {}): Promise<void> {
    return this.#config.revokeGrant(tool, key, opts);
  }

  changeGrants(
    edit: (text: string, nowMs: number) => Promise<{ ok: true; text: string } | { ok: false; message: string }>,
    what: string,
    commit: boolean,
  ): Promise<void> {
    return this.#config.changeGrants(edit, what, commit);
  }

  /**
   * Replace `harness.yml` with what `edit` makes of it and commit that file alone (`harness.yml: <message>`). A file that was
   * approved stays approved: the person who saves it has just read it.
   */
  saveConfig(
    edit: (text: string, nowMs: number) => Promise<{ ok: true; text: string } | { ok: false; message: string }>,
    message: string,
  ): Promise<void> {
    return this.#config.save(edit, message);
  }

  // ---- agent setup -----------------------------------------------------------------------------------------

  async #foldedSetup(): Promise<FoldedSetup> {
    const entries = (await this.readEntries()).flatMap((e) => (e.ok ? [e.value] : []));
    return { setup: foldSetup(entries), entries };
  }

  /** This agent's setup: the fold of its `agent_setup` entries (a fork's includes what it inherited). */
  async setup(): Promise<AgentSetup> {
    return (await this.#foldedSetup()).setup;
  }

  /**
   * Change the agent's setup: model and settings, pinned tools, instructions, skills, MCP servers, price
   * table. The change is classified (what the harness can tell, plus the provider adapter's `classify`), and
   * any kind of change not named in `allow` is refused with `ChangeNotAllowed`, listing what it would do and
   * the flags that would permit it; a host asks the user and retries. The first setup of an agent (one with
   * no model yet) changes nothing and needs no flags. Resolves to the entry, or undefined if nothing changes.
   */
  setupChange(
    change: SetupChange,
    opts: { allow?: readonly ChangeKind[]; reason?: "user" | "fork" | "subagent"; acknowledges?: readonly string[] } = {},
  ): Promise<Appended | undefined> {
    return this.#transaction(async () => {
      const entry = planSetupChange(await this.#foldedSetup(), change, opts, this.#opts.classify);
      return entry === undefined ? undefined : this.#appendLocked(entry);
    });
  }

  /**
   * Give the agent instruction files, or take them away (`null`). The keys are canonical paths (`canonicalInstructionPath`): a relative
   * path is a file of the repository, read from the working tree unless `bytes` are given; an absolute one is a file the host passes in
   * and must come with its `bytes`. The content is stored in `blobs/` and the transcript records its hash. Resolves to the entry, or
   * undefined when nothing changes. Like any change to the instructions it is shown to the model where it is made once a request has gone out.
   */
  async setInstructionFiles(
    files: Readonly<Record<string, { bytes?: Uint8Array } | null>>,
    opts: { allow?: readonly ChangeKind[] } = {},
  ): Promise<Appended | undefined> {
    const delta: Record<string, string | null> = {};
    for (const [given, what] of Object.entries(files)) {
      let path: string;
      try {
        path = canonicalInstructionPath(given);
      } catch (e) {
        throw new ConversationError(e instanceof Error ? e.message : String(e));
      }
      if (what === null) {
        delta[path] = null;
        continue;
      }
      let bytes = what.bytes;
      if (bytes === undefined) {
        if (!isRepoPath(path)) throw new ConversationError(`${path} is outside the repository: its content has to be given`);
        const abs = this.host.path.join(this.dir, ...path.split("/"));
        if ((await this.host.fs.stat(abs)) === undefined)
          throw new ConversationError(`there is no file ${path} in this thread's working tree`);
        bytes = await this.host.fs.read(abs);
      }
      try {
        instructionText(path, bytes);
      } catch (e) {
        throw new ConversationError(e instanceof Error ? e.message : String(e));
      }
      delta[path] = await this.store.put(bytes);
    }
    return this.setupChange({ files: delta }, opts);
  }

  /**
   * Record the repository's instruction files that changed since they were last recorded (or vanished): one `agent_setup` entry for all
   * of them. Called before each request, so the model always works from what is in the files. A file that cannot be used any longer (too
   * large, no longer text) keeps the version the transcript has and is named in `problems`.
   */
  async syncInstructionFiles(): Promise<{ entry: Appended | undefined; problems: string[] }> {
    const { files } = await this.setup();
    const { changes, problems } = await changedFiles(this.host, this.dir, files);
    if (changes.size === 0) return { entry: undefined, problems };
    const delta: Record<string, string | null> = {};
    for (const [path, change] of changes) delta[path] = change === null ? null : await this.store.put(change.bytes);
    return { entry: await this.setupChange({ files: delta }), problems };
  }

  /**
   * Fold the instructions and skills changes the model was only told about (`append`) into the cached prefix, which is
   * then rewritten: the whole conversation is read again once, at the full input price (`cache_break`, which `allow`
   * must name). A compaction does the same as a side effect. Resolves to the entry, or undefined when the prefix already
   * shows everything.
   */
  rebuildPrefix(opts: { allow?: readonly ChangeKind[] } = {}): Promise<Appended | undefined> {
    return this.#transaction(async () => {
      const entry = planRebuild(await this.#foldedSetup(), opts, this.#opts.classify);
      return entry === undefined ? undefined : this.#appendLocked(entry);
    });
  }

  /**
   * Put text in front of the model as a note from the harness. It is recorded, so every later request shows the same.
   * `key` names the rule that wrote it.
   */
  inject(key: string, text: string): Promise<Appended> {
    return this.append({ $tag: "injection", key, text });
  }

  /**
   * Whether the next request may go out. Provider-observed changes (`reason: provider`) are recorded as facts
   * when they happen; until a later entry acknowledges them, a request is refused with `ChangeNotAllowed`
   * unless the host's standing allowance covers every kind the change was classified as. Resolves to the
   * setup the request should be built from.
   */
  async checkRequest(standing: readonly ChangeKind[] = []): Promise<AgentSetup> {
    const setup = await this.setup();
    const allowed = new Set(standing);
    const refused = setup.unacknowledged.flatMap((u) =>
      u.changes
        .filter((k) => !allowed.has(k))
        .map((kind) => ({ kind, message: `the provider changed the agent (entry ${u.id}) and nobody has acknowledged it` })),
    );
    if (refused.length > 0) throw new ChangeNotAllowed(refused, "request not allowed");
    return setup;
  }

  /**
   * Append a response, together with the `agent_setup` entry that records a model the provider reported
   * differently from the setup, in one atomic append so the model behind every block is known from the fold.
   * `observed.model` is the model that served the request. The assistant entry records it as its `model`.
   * First response under a setup: an alias resolved to a dated model is written as `reason: resolved`
   * (expected, never gated); a later mismatch is `reason: provider`, classified, and gates the next request
   * (see `checkRequest`). It is recorded either way: the response was already paid for.
   */
  appendResponse(
    response: NewEntry & { $tag: "assistant" },
    observed: { model?: string } = {},
    guard?: () => Promise<void>,
  ): Promise<Appended[]> {
    return this.#transaction(async () => {
      await guard?.();
      return this.#appendResponseLocked(response, observed);
    });
  }

  async #appendResponseLocked(response: NewEntry & { $tag: "assistant" }, observed: { model?: string }): Promise<Appended[]> {
    return this.#appendManyLocked(planResponse(await this.#foldedSetup(), response, observed, this.#opts.classify));
  }

  // ---- branches --------------------------------------------------------------------------------------------

  /**
   * Start a new branch from an earlier entry of this one (default: the latest), with a `branch_start` entry as
   * its first entry. The branch is built directly in git, without a checkout, in one step: the fork point's
   * tree plus the extended transcript, so either the branch exists complete or it does not exist. It is then
   * checked out in its own worktree unless `checkout` is false. The workspace files are those of the fork
   * point, so forking rewinds files as well as the conversation; uncommitted changes here are not carried.
   * To "edit" a past message, fork before it and append the new message to the fork.
   */
  async fork(at?: string | EntryRef, opts: ForkOptions = {}): Promise<ForkResult> {
    const ref = await this.#resolveEntry(at);
    const name = opts.name ?? `fork/${this.#nextId()}`;
    await this.#assertNewBranch(name);
    const marker: NewEntry = {
      $tag: "branch_start",
      kind: "fork",
      from: { branch: this.branch, commit: ref.commit },
      context: "inherit",
      ...(opts.integrate === undefined ? {} : { integrate: opts.integrate }),
    };
    return this.#newBranch(name, ref.commit, marker, opts);
  }

  async #resolveEntry(at: string | EntryRef | undefined): Promise<EntryRef> {
    const refs = await this.index();
    let ref: EntryRef | undefined;
    if (at === undefined) ref = refs.at(-1);
    else if (typeof at === "string") ref = refs.find((r) => r.id === at);
    else ref = refs.find((r) => r.commit === at.commit);
    if (ref === undefined)
      throw new ConversationError(
        at === undefined
          ? "the conversation has no entries"
          : `no such entry on branch ${this.branch}: ${typeof at === "string" ? at : at.commit}`,
      );
    return ref;
  }

  async #assertNewBranch(name: string): Promise<void> {
    if (!(await this.git.isValidBranchName(name))) throw new ConversationError(`invalid branch name: ${JSON.stringify(name)}`);
    if ((await this.git.revParse(`refs/heads/${name}`)) !== undefined) throw new ConversationError(`branch ${name} already exists`);
  }

  async #newBranch(name: string, from: string, marker: NewEntry, opts: { checkout?: boolean; worktree?: string }): Promise<ForkResult> {
    const start = await this.#startBranch(name, from, marker);
    await this.#config.inheritTrust(name, from);
    let conversation: Conversation | undefined;
    let attached: RestoreResult[] | undefined;
    if (opts.checkout !== false) {
      const made = await this.#checkoutBranch(name, opts.worktree);
      conversation = made.conversation;
      attached = made.attached;
    }
    return { branch: name, start, from, conversation, ...(attached === undefined ? {} : { attached }) };
  }

  /**
   * Encode an entry that is about to be committed straight into git (a branch start, a merge): its bytes and
   * any blobs it creates, held in memory so they can go into that commit's tree instead of a worktree.
   */
  async #prepare(
    input: NewEntry,
  ): Promise<{ id: string; tag: string; value: ChatEntry; bytes: Uint8Array; blobs: Map<string, Uint8Array> }> {
    const store = new RecordingBlobStore(this.store);
    const pipeline = createPipeline({ ...this.#opts.pipeline, store });
    const withId = input.$tag === "header" || input.id !== undefined ? input : { ...input, id: this.#nextId() };
    const entry = await pipeline.encode(withId);
    const decoded = await pipeline.decode(entry);
    if (!decoded.ok) throw new ConversationError(`${input.$tag} entry failed to decode after encoding`);
    return {
      id: idOf(decoded.value) ?? "",
      tag: decoded.tag,
      value: decoded.value,
      bytes: encodeEntry(entry),
      blobs: store.blobs,
    };
  }

  static #blobEdits(blobs: ReadonlyMap<string, Uint8Array>): { path: string; data: Uint8Array }[] {
    return [...blobs].map(([hash, data]) => ({ path: HostBlobStore.relativePath(hash), data }));
  }

  /**
   * Make a branch at `from` whose first new entry is `marker`. Nothing is written until the final, atomic
   * step of creating the branch, so a crash leaves at worst an unreachable commit.
   */
  async #startBranch(name: string, from: string, marker: NewEntry): Promise<Appended> {
    const prepared = await this.#prepare(marker);
    const prefix = await this.git.readFileAt(from, CHAT_FILE);
    if (prefix === undefined) throw new ConversationError(`${CHAT_FILE} does not exist at ${from}`);
    const data = new Uint8Array(prefix.length + prepared.bytes.length);
    data.set(prefix);
    data.set(prepared.bytes, prefix.length);
    const commit = await this.git.commitOnto(
      from,
      [{ path: CHAT_FILE, data }, ...Conversation.#blobEdits(prepared.blobs)],
      commitFor(prepared.value, prepared.id, data.length, this.#opts),
    );
    await this.git.createBranch(name, commit);
    const start = { id: prepared.id, tag: prepared.tag, commit, offset: data.length };
    this.#emitEntry(name, start, prepared.value);
    if (marker.$tag === "branch_start")
      this.#emit({ type: "branch", branch: name, kind: marker.kind, parent: marker.from.branch, from, start });
    return start;
  }

  // ---- subagents -------------------------------------------------------------------------------------------

  /**
   * Commit whatever changed in the working tree since the last commit, as a snapshot commit that is not an
   * entry. Resolves to the commit, or undefined if the tree was clean.
   */
  snapshot(): Promise<string | undefined> {
    return this.#transaction(() => this.#snapshotLocked());
  }

  /**
   * Attach a code repository that is not a child of the project (ADR 38): `name` in the project folder becomes a link to it, and its
   * state is recorded at once, in a snapshot. Calling it again with a new `target` is how a moved repository is found. See `external.ts`.
   */
  async linkExternal(name: string, target: string): Promise<void> {
    await relinkExternal(this.host, this.git, name, target);
    await this.#transaction(async () => {
      await syncAttached(this.host, this.git, this.branch, this.#opts.committer ?? DEFAULT_COMMITTER, dateOpt(this.#opts).date);
      await this.#snapshotLocked();
    });
  }

  /**
   * Record the attached repositories' state in `attached.yml` so the snapshot that follows holds it (ADR 38). A repository that
   * cannot be read must not stop the conversation: its state is then not recorded this time.
   */
  async #recordAttached(): Promise<void> {
    if (!(await mayHaveAttached(this.host, this.dir))) return;
    try {
      await syncAttached(this.host, this.git, this.branch, this.#opts.committer ?? DEFAULT_COMMITTER, dateOpt(this.#opts).date);
    } catch (e) {
      if (!(e instanceof GitError || e instanceof AttachedError)) throw e;
    }
  }

  /** Put the attached repositories back as the worktree's `attached.yml` says (after the worktree moved to another commit). */
  async #restoreAttached(): Promise<RestoreResult[]> {
    const { states, problem } = await recordedAttached(this.host, this.dir);
    const out: RestoreResult[] = problem === undefined ? [] : [problem];
    return [...out, ...(await restoreAttached(this.host, this.git, this.branch, states, this.#opts.committer ?? DEFAULT_COMMITTER))];
  }

  async #snapshotLocked(): Promise<string | undefined> {
    const size = await this.#assertIntact();
    await this.#recordAttached();
    if (await this.git.isClean()) return undefined;
    await this.git.addAll();
    const committer = this.#opts.committer ?? DEFAULT_COMMITTER;
    const commit = await this.git.commit({
      message: "workspace snapshot",
      trailers: [
        ["Chattree-Offset", String(size)],
        ["Chattree-Snapshot", "true"],
      ],
      author: committer,
      committer,
      ...dateOpt(this.#opts),
    });
    this.#advance(commit);
    this.#emit({ type: "snapshot", branch: this.branch, commit });
    return commit;
  }

  /**
   * Move this thread back to an earlier commit of its own history: the transcript and the workspace files are what they
   * were then, and the commits after it are no longer on the branch. Nothing is lost at once: uncommitted workspace
   * changes are snapshotted first, and the old tip is kept under `refs/chattree/undone/<branch>/<id>` (which keeps it
   * from ever being collected) and returned, so `git branch <name> <hash>` brings it back. Refused while a request is
   * running, and when the target is not an earlier commit that holds the thread's header. Other processes holding this
   * thread open must reopen it.
   */
  rewind(target: string): Promise<{ from: string; to: string; ref: string; attached: RestoreResult[] }> {
    return this.#transaction(async () => {
      const a = await this.activity();
      if (a.state === "request" && a.live) throw new ConversationError("a request is running on this thread; /abort it first");
      await this.#assertIntact();
      const to = await this.git.revParse(target);
      if (to === undefined) throw new ConversationError(`${target} is not a commit`);
      await this.#snapshotLocked();
      const from = await this.git.head();
      if (from === undefined) throw new ConversationError("the conversation has no commits");
      if (to === from) throw new ConversationError("that is where the thread already is");
      if (!(await this.git.isAncestor(to, from))) throw new ConversationError(`${target} is not an earlier commit of this thread`);
      const [tip] = await this.git.log(to, { maxCount: 1 });
      const offset = Number(tip?.trailers["Chattree-Offset"]?.[0]);
      if (!Number.isFinite(offset) || offset <= 0)
        throw new ConversationError("that is before the thread's header: there is nothing to go back to");
      const ref = `refs/chattree/undone/${encodeURIComponent(this.branch)}/${new Date(this.#opts.now?.() ?? Date.now()).toISOString().replace(/[-:.]/g, "")}-${from.slice(0, 8)}`;
      await this.git.run(["update-ref", ref, from]);
      await this.#config.keepTrust(() => this.git.run(["reset", "--hard", to]));
      this.#head = to;
      this.#idx = undefined;
      this.#foreign = [];
      this.#size = (await this.host.fs.stat(this.#file))?.size ?? 0;
      return { from, to, ref, attached: await this.#restoreAttached() };
    });
  }

  /**
   * Move the workspace (the project folder, which holds `.git`) to another thread, so the person's editor shows its files.
   * The project folder and the thread's worktree trade branches (a branch can be checked out in one place only): the
   * thread that was in the project folder moves to the target's worktree, so nothing is lost. Git-ignored top-level
   * entries trade places too, unless `ignored: "leave"`, so installs and build output follow the thread. A target without
   * a worktree is simply checked out in the project folder, and the thread that was there has none until it needs one.
   * Refused while a request is running or a lease is live on either thread, and (without `uncommitted: "snapshot"`)
   * while either folder has unsaved changes, which is reported as `WorkspaceDirty`. Handles opened on either folder
   * must be reopened afterwards.
   */
  switchWorkspace(target: string, opts: SwitchWorkspaceOptions = {}): Promise<SwitchWorkspaceResult> {
    return switchWorkspace(
      {
        host: this.host,
        git: this.git,
        journalStaleMs: this.journalStaleMs,
        now: this.#opts.now,
        lock: this.#opts.lock,
        committer: this.#opts.committer ?? DEFAULT_COMMITTER,
        leaseState: (b) => this.leaseState(b),
        readConfig: () => this.readConfig(),
        lockPath: (b) => Conversation.#lockPathFor(this.host, this.git, b),
        open: (dir) => Conversation.open(this.host, dir, this.#opts),
      },
      target,
      opts,
    );
  }

  /**
   * Start a new thread: a branch with an empty conversation, checked out in its own worktree (`worktree`, default as for
   * forks). It begins from the commit that holds this conversation's header, so it shares the repository but not this
   * thread's messages or workspace edits (to branch from where you are, `fork`); `harness.yml` is this thread's as committed
   * now (a commit of its own, when it differs from the header's), approved when this thread's is. With
   * `inheritSetup` (the default) it starts with this thread's agent setup: model and settings, instructions, tools and
   * the price pin.
   */
  async newThread(name: string, opts: { worktree?: string; inheritSetup?: boolean } = {}): Promise<Conversation> {
    await this.#assertNewBranch(name);
    const header = (await this.index()).find((r) => r.tag === "header");
    if (header === undefined) throw new ConversationError("the conversation has no header entry");
    const marker: NewEntry = { $tag: "branch_start", kind: "fork", from: { branch: this.branch, commit: header.commit }, context: "fresh" };
    const made = await this.#newBranch(name, header.commit, marker, opts.worktree === undefined ? {} : { worktree: opts.worktree });
    const thread = made.conversation;
    if (thread === undefined) throw new ConversationError(`the fork ${name} was not checked out`);
    // The header is where the conversation began: settings saved since then (a provider added, a limit changed) are this thread's too.
    const mine = await this.git.readFileAt(this.branch, CONFIG_FILE);
    const began = await this.git.readFileAt(header.commit, CONFIG_FILE);
    if (configHash(mine) !== configHash(began)) {
      await thread.saveConfig(() => Promise.resolve({ ok: true, text: dec.decode(mine) }), `from ${this.branch}`);
      await this.#config.inheritTrust(name, this.branch);
    }
    if (opts.inheritSetup !== false) await this.copySetupTo(thread, "fork");
    return thread;
  }

  /**
   * Give `target` (a branch that starts without an agent setup, such as a new thread or a subagent) this thread's setup:
   * model and settings, instructions, tools, skills, MCP servers, the price pin and the renderer.
   */
  async copySetupTo(target: Conversation, reason: "fork" | "subagent", opts: { model?: ModelSetup } = {}): Promise<void> {
    const source = await this.setup();
    if (source.model === undefined) return;
    const { provider, id, settings } = opts.model ?? source.model;
    // A pin names a blob. A thread that starts from the conversation's first commit (a new thread) does not have the ones made since, and
    // one that branched from here does already: the target gets those it lacks, before anything reads them.
    // The tools of MCP servers are not copied: they follow the servers the new thread is given (`syncMcpTools`), and a child set to
    // have none (`subagent.mcp: none`) must not start with their pins.
    const ownTools = Object.fromEntries(Object.entries(source.tools).filter(([n]) => !isMcpTool(n)));
    const blobs = setupBlobs({
      instructions: source.instructions,
      files: source.files,
      tools: { set: ownTools },
      skills: { set: source.skills },
      mcp: { set: source.mcp },
    });
    for (const hash of new Set(blobs)) {
      if ((await target.store.get(hash)) !== undefined) continue;
      const data = await this.store.get(hash);
      if (data !== undefined) await target.store.put(data);
    }
    await target.setupChange(
      {
        model: { provider, id, ...(settings === undefined ? {} : { settings }) },
        ...(source.instructions === undefined ? {} : { instructions: source.instructions }),
        // A definition section is a delta: what a new agent starts with is `set`. The tools are the parent's too; a host
        // that gives the new thread a registry of its own (a subagent's) pins that over them (`syncTools` removes what it lacks).
        ...(Object.keys(ownTools).length > 0 ? { tools: { set: ownTools } } : {}),
        ...(Object.keys(source.skills).length > 0 ? { skills: { set: source.skills } } : {}),
        ...(Object.keys(source.mcp).length > 0 ? { mcp: { set: source.mcp } } : {}),
        ...(source.pricing === undefined ? {} : { pricing: source.pricing }),
        ...(source.renderer === undefined ? {} : { renderer: source.renderer }),
      },
      { reason },
    );
  }

  /**
   * Start a subagent: a new branch from the current state of this one (pending workspace changes are
   * snapshotted first so the subagent sees them) whose first entry is a `branch_start` with a fresh-context
   * marker and the brief. The subagent works on the returned conversation, in its own worktree, and its
   * entries stay on its own branch. Merge its work back with `finishSubagent`.
   */
  async spawnSubagent(opts: SpawnOptions): Promise<ForkResult> {
    let from: string;
    if (opts.from === undefined) {
      await this.snapshot();
      const head = await this.git.head();
      if (head === undefined) throw new ConversationError("the conversation has no commits");
      from = head;
    } else {
      from = (await this.#resolveEntry(opts.from)).commit;
    }
    const name = opts.name ?? `sub/${this.#nextId()}`;
    await this.#assertNewBranch(name);
    const marker: NewEntry = {
      $tag: "branch_start",
      kind: "subagent",
      from: { branch: this.branch, commit: from },
      context: "fresh",
      brief: opts.brief,
      call_id: opts.callId,
      ...(opts.integrate === undefined ? {} : { integrate: opts.integrate }),
    };
    return this.#newBranch(name, from, marker, opts);
  }

  /**
   * Merge a subagent's branch into this one and record the result. Policy: the trunk wins. Everything the
   * child changed that does not conflict is merged; any file that conflicts (content, modify/delete,
   * file/directory, ...) takes this branch's version in full; the transcript always keeps this branch's.
   * The outcome says exactly what landed and what was dropped.
   *
   * The merge is computed in memory and committed as a merge commit that is also the `subagent_result`
   * entry's commit (this branch's first parent, the child's tip second), then this branch is fast-forwarded
   * onto it. Pending workspace changes here are snapshotted first, so the working tree is clean for the move.
   */
  async finishSubagent(child: Conversation | string, opts: FinishOptions): Promise<MergeOutcome> {
    return this.#mergeBranch(child, opts.removeWorktree === true, (m) => ({
      $tag: "subagent_result",
      call_id: opts.callId,
      branch: m.branch,
      tip: m.tip,
      summary: opts.summary,
      files: m.files,
      merge: m.merge,
      ...(m.code === undefined ? {} : { code: m.code }),
      ...(m.spend === undefined ? {} : { spend: m.spend }),
    }));
  }

  /**
   * Merge a fork back into this branch, the same way as a subagent (trunk wins, the transcript keeps this
   * branch's entries, one merge commit that is also the entry's commit) and record a `fork_merge` entry:
   * the fork's branch, where it diverged, a summary of what was discussed and decided there, and what
   * changed in the files. The fork's own conversation stays on its branch. A fork can be merged again after
   * it has moved on; each merge reports only what is new since the last.
   */
  async mergeFork(fork: Conversation | string, opts: MergeForkOptions): Promise<MergeOutcome> {
    return this.#mergeBranch(fork, opts.removeWorktree === true, (m) => ({
      $tag: "fork_merge",
      ...(opts.callId === undefined ? {} : { call_id: opts.callId }),
      branch: m.branch,
      tip: m.tip,
      summary: opts.summary,
      files: m.files,
      merge: m.merge,
      ...(m.code === undefined ? {} : { code: m.code }),
      ...(m.spend === undefined ? {} : { spend: m.spend }),
    }));
  }

  /**
   * Whether `child` could be merged into this branch now, without changing anything: the same refusals `mergeFork` makes
   * before it writes (a branch into itself, a missing branch, one that is already merged, one with no common history). A
   * host calls it first so that work done in preparation (writing a summary) is not wasted on a merge that cannot happen.
   */
  assertMergeable(child: string): Promise<void> {
    return assertMergeable(this, child);
  }

  #mergeBranch(child: Conversation | string, removeAfter: boolean, build: (m: MergeFacts) => NewEntry): Promise<MergeOutcome> {
    return mergeBranch(
      {
        host: this.host,
        git: this.git,
        branch: this.branch,
        transaction: (fn) => this.#transaction(fn),
        assertIntact: () => this.#assertIntact(),
        snapshotLocked: () => this.#snapshotLocked(),
        code: (run) => this.#code(run),
        spendSince: (base, tip) => this.#spendSince(base, tip),
        prepare: (entry) => this.#prepare(entry),
        commitFor: (entry, id, offset) => commitFor(entry, id, offset, this.#opts),
        approveMerged: async (childBranch) => {
          const store = await this.#config.trusts();
          const mergedHash = configHash(await this.#config.configBytes());
          if (mergedHash !== NO_CONFIG && [await store.get(this.branch), await store.get(childBranch)].includes(mergedHash))
            await store.set(this.branch, mergedHash);
        },
        fileSize: async () => (await this.host.fs.stat(this.#file))?.size ?? 0,
        setSize: (size) => {
          this.#size = size;
        },
        advance: (commit, ref) => this.#advance(commit, ref),
        emitEntry: (branch, entry, value) => this.#emitEntry(branch, entry, value),
        emit: (event) => this.#emit(event),
        removeWorktree: (branch) => this.removeWorktree(branch),
      },
      child,
      removeAfter,
      build,
    );
  }

  /** The context the code merge works with. */
  #codeContext(): CodeMergeContext {
    return {
      host: this.host,
      git: this.git,
      dir: this.dir,
      branch: this.branch,
      committer: this.#opts.committer ?? DEFAULT_COMMITTER,
      date: dateOpt(this.#opts).date,
      readEntries: () => this.readEntries(),
      readEntriesAt: (rev) => this.readEntriesAt(rev),
      readConfig: () => this.readConfig(),
      snapshot: () => this.snapshot(),
    };
  }

  /** Run a code-merge step, turning what is wrong with the attached code into this conversation's own error. */
  async #code<T>(run: (ctx: CodeMergeContext) => Promise<T>): Promise<T> {
    try {
      return await run(this.#codeContext());
    } catch (e) {
      if (e instanceof AttachedError) throw new ConversationError(e.message);
      throw e;
    }
  }

  /**
   * What stops this thread's code from being merged into the thread it came from, as a message with the commands that put it right
   * (undefined when nothing does).
   */
  codeMergeProblem(): Promise<string | undefined> {
    return this.#code(codeMergeProblem);
  }

  /**
   * What a branch spent after `base` (its own entries since it diverged or was last merged), or undefined if costs are
   * not tracked here.
   */
  async #spendSince(base: string, tip: string): Promise<Spend | undefined> {
    if (this.#opts.built === undefined) return undefined;
    const decode = async (rev: string) => (await this.readEntriesAt(rev)).flatMap((e) => (e.ok ? [e.value] : []));
    const [all, before] = await Promise.all([decode(tip), decode(base)]);
    // Tables the child pinned may only exist in its own tree.
    const resolver = priceResolver(
      this.#opts.built.prices.values(),
      async (hash) => (await this.store.get(hash)) ?? (await this.git.readFileAt(tip, HostBlobStore.relativePath(hash))),
    );
    return (await computeLedger(all, resolver, { from: before.length })).conversation;
  }

  // ---- housekeeping ----------------------------------------------------------------------------------------

  /**
   * Remove the worktree of a branch that is merged into this one (its branch and history stay). Refuses if the
   * branch is not merged or its worktree has uncommitted changes, unless `force`. Resolves to the removed
   * path, or undefined if the branch had no worktree.
   */
  removeWorktree(branch: string, opts: { force?: boolean } = {}): Promise<string | undefined> {
    return removeWorktree(this, branch, opts);
  }

  /**
   * Remove the worktrees of every branch merged into this one that has nothing uncommitted in it; report what was kept
   * and why.
   */
  pruneWorktrees(): Promise<WorktreeCleanup> {
    return pruneWorktrees(this);
  }

  /**
   * Remove blob files the transcript does not refer to. They come from appends that failed after their large
   * values were written: such files are either still untracked or, if a later commit swept them up, tracked
   * but unreferenced. Referenced blobs are never touched; history is not rewritten (older commits keep
   * whatever they had). Refuses if any entry no longer validates, since it could hide a reference.
   */
  gcBlobs(opts: BlobGcOptions = {}): Promise<BlobGcReport> {
    return gcBlobs(
      {
        host: this.host,
        git: this.git,
        dir: this.dir,
        committer: this.#opts.committer ?? DEFAULT_COMMITTER,
        size: () => this.#size,
        date: () => dateOpt(this.#opts),
        transaction: (fn) => this.#transaction(fn),
        assertIntact: () => this.#assertIntact(),
        readEntries: () => this.readEntries(),
        advance: (commit) => this.#advance(commit),
      },
      opts,
    );
  }

  /**
   * Finish all background work for this handle: deliver pending events and end any long-running git processes
   * it started. The handle stays usable (sessions are started on demand).
   */
  async close(): Promise<void> {
    await this.flushEvents();
    await this.git.closeSessions();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #defaultWorktree(name: string): string {
    return this.host.path.join(`${this.dir}.branches`, encodeURIComponent(name));
  }

  async #checkoutBranch(name: string, at?: string): Promise<{ conversation: Conversation; attached?: RestoreResult[] }> {
    const path = at ?? this.#defaultWorktree(name);
    const worktrees = await this.git.worktrees();
    const existing = worktrees.find((w) => w.branch === `refs/heads/${name}`);
    if (existing !== undefined) return { conversation: await Conversation.open(this.host, existing.path, this.#opts) };
    await this.git.addWorktree(path, { branch: name });
    const project = worktrees[0]?.path;
    // The worktree has the submodules empty: its thread gets its own copy of the code, from the project folder's repositories.
    const attached =
      project === undefined || !(await mayHaveAttached(this.host, path))
        ? undefined
        : await attachCodeWorktrees(this.host, this.git, project, path, name, this.#opts.committer ?? DEFAULT_COMMITTER);
    return { conversation: await Conversation.open(this.host, path, this.#opts), ...(attached === undefined ? {} : { attached }) };
  }

  /**
   * All local branches with their tips, where each is checked out, whether it is archived, its last activity and whether
   * a request is running on it.
   */
  listBranches(): Promise<BranchInfo[]> {
    return listBranches({ host: this.host, git: this.git, journalStaleMs: this.journalStaleMs, now: this.#opts.now });
  }

  /**
   * Names of the threads that were merged into another thread: a thread whose tip is reachable from another thread's
   * history other than along that thread's own first-parent line. (A parent whose tip lies on a fork's first-parent line
   * is not counted as merged into that fork.) A fork nothing was merged from is not in the set.
   */
  mergedBranches(): Promise<Set<string>> {
    return mergedBranches(this.git);
  }

  /**
   * Archive a thread (this one by default): a commit with the same content as its tip and the trailer
   * `Chattree-Archived: true`, which `listBranches` reports and a host uses to leave the thread out of default listings
   * (an abandoned fork). Any later commit on the branch, an entry or a snapshot, un-archives it. The commit is made under
   * that branch's lock without a worktree, and does not disturb one that has the branch checked out (its tree is
   * unchanged). Resolves to whether anything changed.
   */
  archive(name: string = this.branch): Promise<boolean> {
    return this.#mark(name, true);
  }

  /**
   * Bring an archived thread back into default listings, with a commit of its own (so it does not have to wait for the
   * next entry).
   */
  unarchive(name: string = this.branch): Promise<boolean> {
    return this.#mark(name, false);
  }

  #mark(name: string, archived: boolean): Promise<boolean> {
    return markArchived(
      {
        host: this.host,
        git: this.git,
        branch: this.branch,
        committer: this.#opts.committer ?? DEFAULT_COMMITTER,
        lock: this.#opts.lock,
        now: this.#opts.now,
        date: () => dateOpt(this.#opts),
        transaction: (fn) => this.#transaction(fn),
        lockPath: (b) => Conversation.#lockPathFor(this.host, this.git, b),
        setHead: (commit) => {
          this.#head = commit;
        },
      },
      name,
      archived,
    );
  }

  /** A handle on another branch, checking it out in a worktree first if it has none. */
  async openBranch(name: string, opts: { worktree?: string } = {}): Promise<Conversation> {
    if ((await this.git.revParse(`refs/heads/${name}`)) === undefined) throw new ConversationError(`no such branch: ${name}`);
    return (await this.#checkoutBranch(name, opts.worktree)).conversation;
  }

  // ---- reading ---------------------------------------------------------------------------------------------

  /**
   * Every entry in the transcript as of the working tree, decoded and validated. Entries that no longer validate come back
   * with their issues.
   */
  async readEntries(): Promise<DecodeResult<ChatEntry>[]> {
    const bytes = await this.host.fs.read(this.#file);
    const { entries } = parseFile(bytes);
    const reader = new EntryReader();
    const out: DecodeResult<ChatEntry>[] = [];
    for (const e of entries) out.push(await reader.decode(e));
    return out;
  }

  /**
   * Every entry on a branch, oldest first, with the commit that holds it: the index behind forking and
   * reading history. Built from the commit trailers with one `git log` and then kept current as this handle
   * appends. Follows first parents, so a branch's index includes the history it was forked from.
   * With a revision other than this branch's HEAD the result is computed once and not cached.
   */
  async index(rev?: string): Promise<readonly EntryRef[]> {
    if (rev !== undefined && rev !== "HEAD") return this.#indexOf(rev);
    const head = await this.git.head();
    if (head === undefined) return [];
    if (this.#idx?.tip === head) return this.#idx.refs.slice();
    // Start from what we have, or what the cache kept from an earlier run.
    let have = this.#idx;
    if (have === undefined) {
      have = await this.#loadCachedIndex();
    }
    // Extend it if its tip is on this branch's first-parent line; otherwise rebuild.
    if (have !== undefined && have.tip === head) {
      this.#idx = { tip: head, refs: have.refs };
    } else if (have !== undefined && (await this.#onBranchLine(have.tip, head))) {
      const added = await this.#indexOf(head, have.tip);
      this.#idx = { tip: head, refs: [...have.refs, ...added] };
      await this.#saveCachedIndex();
    } else {
      this.#idx = { tip: head, refs: await this.#indexOf(head) };
      await this.#saveCachedIndex();
    }
    this.#head = head;
    return this.#idx.refs.slice();
  }

  async #onBranchLine(ancestor: string, head: string): Promise<boolean> {
    try {
      return await this.git.isAncestor(ancestor, head);
    } catch (e) {
      if (e instanceof GitError) return false; // the cached tip no longer exists
      throw e;
    }
  }

  async #indexCache(): Promise<IndexCache | undefined> {
    if (!this.#cacheReady) {
      const o = this.#opts.indexCache;
      this.#cache = o === false ? undefined : (o ?? (await FileIndexCache.forRepository(this.host, this.git)));
      this.#cacheReady = true;
    }
    return this.#cache;
  }

  async #loadCachedIndex(): Promise<{ tip: string; refs: EntryRef[] } | undefined> {
    try {
      const cached = await (await this.#indexCache())?.load(this.branch);
      return cached === undefined ? undefined : { tip: cached.tip, refs: cached.refs.map((r) => ({ ...r })) };
    } catch {
      return undefined; // a broken cache is just a missing one
    }
  }

  async #saveCachedIndex(): Promise<void> {
    if (this.#idx === undefined) return;
    try {
      await (await this.#indexCache())?.save(this.branch, { tip: this.#idx.tip, refs: this.#idx.refs });
    } catch {
      /* the cache is an optimisation */
    }
  }

  /** Write the current entry index to the cache now (it is otherwise saved when `index()` has to do work). */
  async flushIndex(): Promise<void> {
    await this.index();
    await this.#saveCachedIndex();
  }

  async #indexOf(rev: string, after?: string): Promise<EntryRef[]> {
    const range = after === undefined ? rev : `${after}..${rev}`;
    const commits = await this.git.log(range, { firstParent: true });
    const refs: EntryRef[] = [];
    for (const c of commits) {
      const kind = c.trailers["Chattree-Kind"]?.[0];
      const offset = Number(c.trailers["Chattree-Offset"]?.[0]);
      if (kind === undefined || !Number.isSafeInteger(offset)) continue; // not an entry commit
      refs.push({ id: c.trailers["Chattree-Entry"]?.[0], tag: kind, commit: c.hash, offset });
    }
    return refs.reverse();
  }

  /** Find an entry on this branch by id. */
  async findEntry(id: string): Promise<EntryRef | undefined> {
    return (await this.index()).find((r) => r.id === id);
  }

  /**
   * Entries up to and including `ref`, read from the working-tree transcript without running git. `ref` must come from
   * this branch's index.
   */
  async readEntriesUpTo(ref: EntryRef): Promise<DecodeResult<ChatEntry>[]> {
    if (ref.offset > this.#size) throw new ConversationError(`entry ${ref.id ?? ref.tag} is beyond the end of the transcript`);
    const bytes = await this.host.fs.readRange(this.#file, 0, ref.offset);
    return Promise.all(parseFile(bytes).entries.map((e) => this.pipeline.decode(e)));
  }

  /** Every entry as of any revision (a branch name, commit hash or ref), without touching the worktree. */
  async readEntriesAt(rev: string): Promise<DecodeResult<ChatEntry>[]> {
    const bytes = await this.git.readFileAt(rev, CHAT_FILE);
    if (bytes === undefined) throw new ConversationError(`${CHAT_FILE} does not exist at ${rev}`);
    return Promise.all(parseFile(bytes).entries.map((e) => this.pipeline.decode(e)));
  }

  /** The raw transcript bytes. */
  readTranscript(): Promise<Uint8Array> {
    return this.host.fs.read(this.#file);
  }

  /** Current length of the transcript as this handle last wrote it. */
  get size(): number {
    return this.#size;
  }
}
