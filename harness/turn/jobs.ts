import type { Conversation } from "../conversation/index.ts";
import type { ChatEntry } from "../../transcript/index.ts";
import type { JobLog, LogChunk } from "../tools/index.ts";
import type { StartedJob, Tool, ToolOutput } from "../tools/index.ts";
import { ALL } from "../tools/index.ts";
import type { LeaseOwner } from "../lease/index.ts";
import { optNumberArg, stringArg } from "../tools/index.ts";
import { nth } from "../../src/index.ts";

/**
 * Background jobs. A tool called with `background: true` returns a `StartedJob` at once; the registry keeps it running in this
 * process, and when it ends a `job_event` entry is committed on the branch, which the model is shown with its next request.
 * Jobs live as long as the process: after a crash `recover` commits a `lost` event for each job that was started and never
 * ended. The output is written with the event, so `job_output` can read it from the history after the job has ended.
 *
 * When the event is committed:
 * - while a tool loop runs, at the start of its next request (never between the calls of one response, whose results must stay together);
 * - otherwise at once, and the host is told (`onCommitted`); with `resume` it is also asked to send a request (`onResume`).
 */

export type JobStatus = "running" | "completed" | "failed" | "stopped" | "lost";

export interface JobInfo {
  id: string;
  /** The call that started it. */
  call_id: string;
  /** One line: what it is (`run: pnpm test`). */
  label: string;
  /** What the model called it, when it gave a name. */
  name?: string;
  /** True for a job with no time limit (a server, a watcher): it does not keep the thread busy. */
  daemon: boolean;
  status: JobStatus;
  startedAt: number;
  endedAt?: number;
  /** What it printed, once it has ended. */
  output?: string;
}

/** What the registry tells a watcher (the UI): a job started or changed, or text arrived in a job's log. */
export type JobsEvent = { type: "job"; job: JobInfo } | { type: "log"; id: string; chunk: LogChunk };

export interface JobsOptions {
  /** Also ask the host to send a request when an event is committed while idle (`background.resume`). Default false. */
  resume?: boolean;
  /** Called after job events were committed outside a loop (so the host can tell the user at the next prompt). */
  onCommitted?: (events: { job: string; status: JobStatus; summary: string }[]) => void;
  /** With `resume`: called after those events, so the host can start a request to let the model react. */
  onResume?: () => void;
  /** Who to name as the holder of the thread's run lease when a job has to take it (a job normally finds the loop's own). */
  owner?: LeaseOwner;
  /** True while the host is in the middle of a request the registry must not interleave with. Default: a loop is running. */
  busy?: () => boolean;
}

/** `started job j3` as the loop writes it into the result of the starting call; recovery finds jobs by it. */
const JOB_STARTED = /^started job (j\d+)\b/;

/** Past a job's own time limit the lease stays held a little, as for a tool call. */
const JOB_HEADROOM_MS = 35_000;

const jobNumber = (id: string): number => Number(id.slice(1));

/**
 * The jobs of one conversation in this process. Ids (`j1`, `j2`, ...) are numbered after every job the branch's history
 * already mentions, so ids stay unique across restarts. A job that ends is queued, and `flush` commits the queued events one
 * at a time in the order the jobs ended; while a loop runs, the queue waits for the loop's next request.
 */
export class JobRegistry {
  readonly #convo: Conversation;
  readonly #opts: JobsOptions;
  readonly #jobs = new Map<
    string,
    JobInfo & {
      stop: () => void;
      stopped: boolean;
      /** The user stopped it (from the jobs list): the model hears of it with the next event, and nothing is started for it. */
      byUser: boolean;
      log?: JobLog;
      settle?: NonNullable<StartedJob["started"]["settle"]>;
    }
  >();
  readonly #watchers = new Set<(e: JobsEvent) => void>();
  readonly #uncommitted: string[] = [];
  readonly #userStopped = new Set<string>();
  #next = 1;
  #loops = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(convo: Conversation, opts: JobsOptions = {}) {
    this.#convo = convo;
    this.#opts = opts;
  }

  /** Called by `runLoop` around its run, so a job that ends meanwhile waits for the loop's next request. */
  enterLoop(): void {
    this.#loops++;
  }
  leaveLoop(): void {
    this.#loops--;
    // Jobs that ended during the loop's last request have no later request to be delivered with.
    if (!this.#busy() && this.#uncommitted.length > 0) void this.flush().catch(() => undefined);
  }

  /** Commit the events of jobs that ended while a turn was still finishing, now that it is over. */
  flushIfIdle(): void {
    if (!this.#busy() && this.#uncommitted.length > 0) void this.flush().catch(() => undefined);
  }

  #busy(): boolean {
    return this.#opts.busy?.() ?? this.#loops > 0;
  }

  /** Start tracking a job the tool has already begun; resolves to its id (`j1`). */
  async start(call_id: string, started: StartedJob["started"]): Promise<string> {
    await this.#syncNumber();
    const id = `j${this.#next++}`;
    const job = {
      id,
      call_id,
      label: started.summary,
      status: "running" as JobStatus,
      startedAt: this.#convo.now(),
      daemon: started.lease === undefined,
      ...(started.name === undefined ? {} : { name: started.name }),
      stop: () => started.stop(),
      stopped: false,
      byUser: false,
      ...(started.log === undefined ? {} : { log: started.log }),
      ...(started.settle === undefined ? {} : { settle: started.settle }),
    };
    this.#jobs.set(id, job);
    // The job holds the thread's run lease until it ends or its time is up, so the thread is known to be busy after the loop has stopped.
    // A job with no time limit holds none: it is not work the thread waits for.
    try {
      if (started.lease !== undefined) await this.#holdLease(id, started.lease);
    } catch (e) {
      this.#jobs.delete(id);
      started.stop();
      throw e;
    }
    started.log?.subscribe((chunk) => this.#tell({ type: "log", id, chunk }));
    this.#tell({ type: "job", job: this.#info(job) });
    void started.done.then(
      (out) => this.#ended(job, out),
      (e: unknown) => this.#ended(job, { content: `The job failed: ${e instanceof Error ? e.message : String(e)}`, is_error: true }),
    );
    return id;
  }

  /** The next number is after every job this branch's history already mentions. */
  async #syncNumber(): Promise<void> {
    if (this.#next > 1) return;
    for (const e of await this.#entries()) {
      if (e.$tag === "job_event") this.#next = Math.max(this.#next, jobNumber(e.job) + 1);
      else if (e.$tag === "tool_result" && typeof e.content === "string") {
        const m = JOB_STARTED.exec(e.content);
        if (m !== null) this.#next = Math.max(this.#next, jobNumber(nth(m, 1)) + 1);
      }
    }
  }

  /**
   * A job with a time bound holds the lease for that long; a job that waits on another thread follows that thread's lease
   * instead, so the lease is released when that thread's work is over.
   */
  async #holdLease(id: string, lease: NonNullable<StartedJob["started"]["lease"]>): Promise<void> {
    const convo = this.#convo;
    const store = await convo.leaseStore();
    const owner = this.#opts.owner ?? {};
    if ("seconds" in lease)
      await store.hold(convo.branch, owner, convo.leaseEnv, `job:${id}`, convo.now() + lease.seconds * 1000 + JOB_HEADROOM_MS);
    else await store.follow(convo.branch, owner, convo.leaseEnv, `job:${id}`, lease.follows);
  }

  #info(job: JobInfo): JobInfo {
    const { id, call_id, label, name, daemon, status, startedAt, endedAt, output } = job;
    return {
      id,
      call_id,
      label,
      daemon,
      status,
      startedAt,
      ...(name === undefined ? {} : { name }),
      ...(endedAt === undefined ? {} : { endedAt }),
      ...(output === undefined ? {} : { output }),
    };
  }

  #tell(e: JobsEvent): void {
    for (const w of this.#watchers) w(e);
  }

  /** Be told when a job starts or ends, and as text arrives in a job's log. Returns the way to stop. */
  watch(fn: (e: JobsEvent) => void): () => void {
    this.#watchers.add(fn);
    return () => void this.#watchers.delete(fn);
  }

  /** What a job has printed, tagged by channel; undefined for a job that does not keep a log (or is not known). */
  logOf(id: string): { chunks: readonly LogChunk[]; dropped: number } | undefined {
    const log = this.#jobs.get(id)?.log;
    return log === undefined ? undefined : { chunks: log.chunks(), dropped: log.dropped };
  }

  #ended(job: JobInfo & { stopped: boolean }, out: ToolOutput): void {
    if (!job.daemon) {
      void this.#convo
        .leaseStore()
        .then((store) => store.drop(this.#convo.branch, `job:${job.id}`))
        .catch(() => undefined);
    }
    job.status = job.stopped ? "stopped" : out.is_error === true ? "failed" : "completed";
    job.endedAt = this.#convo.now();
    job.output = out.content;
    this.#tell({ type: "job", job: this.#info(job) });
    this.#uncommitted.push(job.id);
    if (!this.#busy()) void this.flush().catch(() => undefined); // the next flush retries
  }

  /** The clock jobs are timed with. */
  get now(): () => number {
    return this.#convo.now;
  }

  list(): JobInfo[] {
    return [...this.#jobs.values()].map((j) => this.#info(j));
  }

  get(id: string): JobInfo | undefined {
    return this.list().find((j) => j.id === id);
  }

  /**
   * Ask a running job to stop. False if there is no such job or it is not running. `by: "user"` records that a person did it: the
   * entry says so, and the model is not woken for it (it hears with the next event).
   */
  stop(id: string, by: "model" | "user" = "model"): boolean {
    const job = this.#jobs.get(id);
    if (job === undefined || job.status !== "running") return false;
    job.stopped = true;
    if (by === "user") job.byUser = true;
    job.stop();
    return true;
  }

  /** Stop every running job (the host is exiting). */
  stopAll(): void {
    for (const id of this.#jobs.keys()) this.stop(id);
  }

  /** Stop every running job and wait (a short while) for them to end and their events to be committed: the host is leaving. */
  async shutdown(waitMs = 3000): Promise<void> {
    this.stopAll();
    const end = Date.now() + waitMs;
    while (this.list().some((j) => j.status === "running") && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    await this.flush().catch(() => undefined);
  }

  async #entries(): Promise<ChatEntry[]> {
    return (await this.#convo.readEntries()).flatMap((e) => (e.ok ? [e.value] : []));
  }

  /** What a job printed: from the live job, else from the `job_event` entry in the history. */
  async output(id: string): Promise<{ status: JobStatus; output: string | undefined; running?: boolean } | undefined> {
    const live = this.#jobs.get(id);
    // A job still running shows what it has printed so far.
    if (live !== undefined) return { status: live.status, output: live.output ?? live.log?.output(), running: live.status === "running" };
    for (const e of (await this.#entries()).reverse()) {
      if (e.$tag === "job_event" && e.job === id) {
        const out =
          e.output === undefined
            ? undefined
            : typeof e.output === "string"
              ? e.output
              : new TextDecoder().decode(await this.#convo.store.get(e.output.sha256));
        return { status: e.status, output: out };
      }
    }
    return undefined;
  }

  /**
   * Commit the `job_event` entries of jobs that have ended and are not yet in the history, in the order they ended. Returns
   * the entries' text, for the caller to show. Serialized, so two callers never commit one job twice.
   */
  flush(): Promise<{ job: string; status: JobStatus; summary: string }[]> {
    const run = this.#queue.then(async () => {
      const done: { job: string; status: JobStatus; summary: string }[] = [];
      while (this.#uncommitted.length > 0) {
        const id = nth(this.#uncommitted, 0);
        const job = this.#jobs.get(id);
        if (job === undefined) {
          this.#uncommitted.shift();
          continue;
        }
        // A completed job may record its own entry instead (a subagent's merge). Only then is no `job_event` written, so the
        // history does not report the job twice. A job that failed or was stopped always gets the event.
        if (job.settle !== undefined && job.status === "completed") {
          try {
            const r = await job.settle({ content: job.output ?? "" });
            if (r?.recorded === true) {
              this.#uncommitted.shift();
              done.push({ job: id, status: job.status, summary: `${job.label} completed` });
              continue;
            }
          } catch (e) {
            job.status = "failed";
            job.output =
              `${job.output ?? ""}\n[what should have followed the job failed: ${e instanceof Error ? e.message : String(e)}]`.trim();
          }
        }
        const secs = Math.max(0, Math.round(((job.endedAt ?? job.startedAt) - job.startedAt) / 1000));
        const summary = `${job.name === undefined ? job.label : `${job.name} (${job.label})`} ${job.status}${job.byUser ? " by the user" : ""} after ${secs}s`;
        if (job.byUser) this.#userStopped.add(id);
        await this.#convo.append({
          $tag: "job_event",
          job: id,
          call_id: job.call_id,
          // A job that is written up has ended; "running" cannot be here, and "lost" is what a job of unknown end is called.
          status: job.status === "running" ? "lost" : job.status,
          summary,
          ...(job.output === undefined ? {} : { output: job.output }),
          ...(job.byUser ? { by: "user" as const } : {}),
        });
        this.#uncommitted.shift();
        done.push({ job: id, status: job.status, summary });
      }
      return done;
    });
    this.#queue = run.catch(() => undefined);
    return run.then((done) => {
      if (done.length > 0 && !this.#busy()) {
        this.#opts.onCommitted?.(done);
        // A job a person stopped is recorded, but the model is not asked to react: it hears with whatever comes next.
        if (this.#opts.resume === true && done.some((d) => !this.#userStopped.has(d.job))) this.#opts.onResume?.();
      }
      return done;
    });
  }

  /**
   * Commit a `lost` event for every job the history says was started and never ended, that this process is not running.
   * (The process that ran them ended, so their output is gone.) Safe to call at any time; returns the job ids.
   */
  async recover(): Promise<string[]> {
    const entries = await this.#entries();
    // What came before the last point where this branch inherited a history (a fork) belongs to the branch it was copied from.
    const forkedAt = entries.findLastIndex((e) => e.$tag === "branch_start" && e.context === "inherit");
    const forkStart = forkedAt < 0 ? undefined : entries[forkedAt];
    const from = forkStart?.$tag === "branch_start" ? forkStart.from.branch : undefined;
    const started = new Map<string, { call: string; inherited: boolean }>();
    const ended = new Set<string>();
    const reported = new Set<string>();
    for (const [i, e] of entries.entries()) {
      if (e.$tag === "job_event") ended.add(e.job);
      else if (e.$tag === "subagent_result") reported.add(e.call_id);
      else if (e.$tag === "fork_merge" && e.call_id !== undefined) reported.add(e.call_id);
      else if (e.$tag === "tool_result" && typeof e.content === "string") {
        const m = JOB_STARTED.exec(e.content);
        if (m !== null) started.set(nth(m, 1), { call: e.call_id, inherited: i < forkedAt });
      }
    }
    // A job a merge reported (a background subagent) has ended even though it has no job_event.
    const lost = [...started].filter(([id, j]) => !ended.has(id) && !reported.has(j.call) && !this.#jobs.has(id));
    for (const [id, { call, inherited }] of lost) {
      const summary = inherited
        ? `job ${id} was started on the thread this one was forked from (${from}); it is not running here, and its output stays there`
        : `job ${id} was running when the process that started it ended; it did not finish and its output is gone`;
      await this.#convo.append({ $tag: "job_event", job: id, call_id: call, status: "lost", summary });
    }
    await this.#syncNumber();
    return lost.map(([id]) => id);
  }
}

// ---- the tools that manage jobs ------------------------------------------------------------------------------------

const ago = (ms: number): string => (ms < 90_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}min`);

/** `jobs`, `job_output` and `job_stop`: one registry, three small flat tools. */
export function jobTools(registry: JobRegistry): Tool[] {
  const noArgs = { type: "object", additionalProperties: false, properties: {} };
  const jobArg = { type: "string", description: "The job id, for example j1." };
  return [
    {
      definition: {
        name: "jobs",
        description: "List the background jobs started in this session: id, what it is, whether it is still running, and how long.",
        input_schema: noArgs,
      },
      allowKeys: () => [ALL],
      execute: async () => {
        const jobs = registry.list();
        const now = registry.now();
        return {
          content:
            jobs.length === 0
              ? "No background jobs."
              : jobs
                  .map(
                    (j) =>
                      `${j.id}  ${j.status}  ${j.name === undefined ? j.label : `${j.name} (${j.label})`}${j.status === "running" ? `  (running ${ago(now - j.startedAt)}${j.daemon ? ", no time limit" : ""})` : ""}`,
                  )
                  .join("\n"),
        };
      },
    },
    {
      definition: {
        name: "job_output",
        description:
          "Read what a background job printed, from a character offset. A job that is still running shows what it has printed so far (you are told when it ends; call again from the offset it gives to read more). After a job ends its text starts with an exit status line, so offsets from before it ended do not carry over. Returns the text and the offset to continue from.",
        input_schema: {
          type: "object",
          additionalProperties: false,
          required: ["job"],
          properties: {
            job: jobArg,
            offset: { type: "integer", minimum: 0, description: "Characters to skip. Default 0." },
            limit: { type: "integer", minimum: 1, maximum: 30000, description: "Most characters to return. Default 8000." },
          },
        },
      },
      allowKeys: () => [ALL],
      execute: async (args) => {
        const id = stringArg(args, "job");
        const found = await registry.output(id);
        if (found === undefined) return { content: `There is no job ${id}.`, is_error: true };
        if (found.output === undefined) return { content: `Job ${id} is ${found.status}: it has printed nothing yet.` };
        const offset = optNumberArg(args, "offset") ?? 0;
        const limit = optNumberArg(args, "limit") ?? 8000;
        const part = found.output.slice(offset, offset + limit);
        const end = offset + part.length;
        return {
          content: `${part === "" ? "(nothing at that offset)" : part}\n[job ${id} ${found.status}; ${end >= found.output.length ? (found.running === true ? `nothing more yet at ${end}; it is still running` : `end of output at ${end}`) : `continue from offset ${end}`}]`,
        };
      },
    },
    {
      definition: {
        name: "job_stop",
        description: "Stop a running background job. It ends with status stopped and you are told what it had printed.",
        input_schema: { type: "object", additionalProperties: false, required: ["job"], properties: { job: jobArg } },
      },
      allowKeys: () => [ALL],
      execute: async (args) => {
        const id = stringArg(args, "job");
        const info = registry.get(id);
        if (info === undefined) return { content: `There is no job ${id}.`, is_error: true };
        return registry.stop(id)
          ? { content: `Asked job ${id} to stop.` }
          : { content: `Job ${id} is not running (${info.status}).`, is_error: true };
      },
    },
  ];
}
