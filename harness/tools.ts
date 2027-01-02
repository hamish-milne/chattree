import type { JobLog } from "./job-log.ts";
import type { BlobStore } from "../src/index.ts";
import type { Host } from "../src/host.ts";
import { pinDefinition, type ToolDefinition } from "../transcript/definitions.ts";
import type { AgentSetup, PinnedDefinition } from "../transcript/setup.ts";
import { coerceArgs, schemaProblems, validateArgs } from "./tool-schema.ts";
import { nth } from "../src/nth.ts";
import { asJson, jsonOr } from "../src/json.ts";

/**
 * The host's tool registry: what a tool is, how its call is checked, and how
 * its output is shaped for the transcript. Running the tools and asking again is the loop's job (`loop.ts`).
 */

/** What a tool's `execute` is given. */
export interface ToolContext {
  /** Aborted when the user stops the turn (or the job). A tool must stop what it started. */
  signal: AbortSignal;
  /** The call this execution answers. */
  callId: string;
  /** The thread making the call (its branch). */
  thread?: string;
  /** The thread's worktree: the workspace, and the root every path is relative to. */
  workspace: string;
  host: Host;
  /** The conversation's blobs, for tools that read stored output (`blob:<sha256>`). */
  blobs?: BlobStore;
  /** The agent's setup as it is now, for a tool that serves what the setup pins (the `skill` tool). */
  setup?(): Promise<AgentSetup>;
  /**
   * For a tool whose `timeout` is `"thread"`: say which thread's work this call is waiting for. The call keeps the thread's run lease for
   * as long as that thread's lease is live, and no longer.
   */
  lease?: { follow(branch: string): Promise<void> };
  /** The file as the model last saw it against these bytes: a numbered diff, or undefined when it is not known (never seen, too old, binary). For a tool that refuses a stale edit and can say what changed. */
  changedSinceSeen?: (path: string, bytes: Uint8Array) => Promise<string | undefined>;
  /** For a tool that prints as it goes (a command): show text as it comes, on the channel it came on. Present for a background job. */
  output?: (channel: "stdin" | "stdout" | "stderr", text: string) => void;
}

/** What a tool may look at to decide about approvals: the workspace and the host that can inspect it. */
export interface ApprovalContext {
  /** The thread making the call, for a tool whose approval depends on which thread that is. */
  thread?: string;
  workspace: string;
  host: Host;
}

/** A picture, a sound or a document a tool hands to the model along with its text (`mm_read`). Stored as a blob in the transcript. */
interface ToolMedia {
  name?: string | undefined;
  mime: string;
  bytes: Uint8Array;
}

export interface ToolOutput {
  content: string;
  /** What the model is shown besides `content`: only for a model that takes it (the tool is not offered to one that does not). */
  media?: ToolMedia[];
  is_error?: boolean;
  /** Files this call read or wrote, with the version the model was told (the file tools' 8 hex digits): recorded as a `file_touch` so later changes by anyone else can be noticed. Paths are relative to the workspace. */
  touched?: readonly { path: string; version: string }[];
  /** The tool already committed the entry that answers this call (a merge's `subagent_result`): the loop records no `tool_result`. `content` is what the host shows. */
  recorded?: boolean;
  /** The tool ends the conversation's loop: the calls after it in the same response do not run and no further request is made (a subagent's report). */
  finish?: boolean;
  /**
   * The call cannot be answered yet because it waits for another thread's work (named here). The loop records no result, leaves this call
   * and the ones after it unanswered, releases the thread's lease and stops with `blocked`; whoever sees the other thread finish runs the
   * loop again, which calls the tool again (`resumable`), and it then answers. A thread blocked like this is a context switch, not a host
   * that is working: nothing is held while it waits.
   */
  waiting?: string;
}

/** A background-capable tool that was started with `background: true`: it returns at once and finishes later. */
export interface StartedJob {
  started: {
    /**
     * How long the job may run, which is how long it holds the thread's run lease (the tool stops it then): a number of seconds, or
     * `{ follows }`, a thread whose own lease says whether the work is still going (a subagent's branch). Absent: no time limit (a
     * server, a watcher). Such a job holds no lease, so it does not keep the thread busy; it lives as long as the process does.
     */
    lease?: { seconds: number } | { follows: string };
    /** A name the model gave it, for the person to read in place of the command. */
    name?: string;
    /** What it prints as it goes, for the person to watch and for `job_output` to read before it ends. */
    log?: JobLog;
    /** One line for the call's result (`started job j1`) and for notifications. */
    summary: string;
    /** Settles when the job is over; never rejects (a failure is an `is_error` output). */
    done: Promise<ToolOutput>;
    stop(): void;
    /**
     * Run when the job has ended successfully, at the moment its event would be committed (a point where the conversation is between
     * requests, so it may change the branch). `recorded: true` says the tool committed an entry that reports the job itself (a subagent's
     * merge), so no `job_event` is written. A throw becomes a failed job.
     */
    settle?(this: void, out: ToolOutput): Promise<{ recorded: boolean } | void>;
  };
}

export interface Tool {
  definition: ToolDefinition;
  /**
   * True when a call of this tool that nothing answered (the process died while it ran) may be executed again when the loop next starts,
   * instead of being answered "did not run". The tool must find what its first execution did from the call id and carry on.
   */
  resumable?: boolean;
  /** True when the tool can be started with `background: true` (its schema then has that argument). */
  background?: boolean;
  /**
   * How long a call with these arguments may take, in seconds: the loop stops it then, and holds the thread's run lease that long.
   * Default: `limits.max_tool_seconds`. `"thread"`: the call waits for another thread's work and says which with
   * `ctx.lease.follow`; the loop sets no limit of its own.
   */
  timeout?(args: Record<string, unknown>): number | "thread";
  /**
   * For a call that has been allowed and waits for another thread (it returned `waiting`): that thread, while it is still working, or
   * undefined when the call can be run again to finish. It lets a reader of the history tell a call that is blocked from one that is ready
   * (`tip.ts`). Must not change anything.
   */
  waitingOn?(args: Record<string, unknown>, callId: string): Promise<string | undefined>;
  /**
   * Repair slips specific to this tool's shape that have one possible meaning, before the schema-guided repair and the
   * validation (for example arguments one level too flat). Pure; must leave anything it does not understand alone.
   */
  normalize?(args: unknown): unknown;
  /**
   * Approvals. The keys a grant for this call would add to the tool's `allow` map in
   * harness.yml, shown to the user as "allow all of these for 5 minutes / 1 hour / forever". Usually one; a pipeline
   * with two uncovered stages returns two. `null` (also the default) means the call can only be allowed once.
   * Called on arguments that already passed validation.
   */
  allowKeys?(args: Record<string, unknown>, ctx: ApprovalContext): string[] | null | Promise<string[] | null>;
  /**
   * Given the tool's live keys other than `all`, the ones that together cover this call, or undefined if they do not.
   * Judged jointly because one call can need several keys (each stage of a pipeline). A tool that offers keys implements
   * this and answers undefined for anything it cannot be sure of; a stored key never widens beyond what `allowKeys` could
   * have offered. Default: no key covers.
   */
  covers?(
    keys: readonly string[],
    args: Record<string, unknown>,
    ctx: ApprovalContext,
  ): string[] | undefined | Promise<string[] | undefined>;
  /** Why a key (one the user typed or edited) is not usable for this tool, or undefined if it is. */
  validateKey?(key: string): string | undefined;
  execute(this: void, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput | StartedJob>;
}

export const isStarted = (r: ToolOutput | StartedJob): r is StartedJob => "started" in r;

export class ToolError extends Error {
  override name = "ToolError";
}

const NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * The tools one loop can offer and run. Names are unique within a registry. A registry is consulted again for each call,
 * so a tool removed while a loop runs (an MCP server reconnected) is refused rather than run from stale state.
 */
export class ToolRegistry {
  readonly #tools = new Map<string, Tool>();

  constructor(tools: readonly Tool[] = []) {
    for (const t of tools) this.add(t);
  }

  /** Register a tool. Its name must be valid for every provider and its schema must be a JSON Schema for an object that the validator can use. */
  add(tool: Tool): this {
    const { name, description, input_schema } = tool.definition;
    if (!NAME_RE.test(name))
      throw new ToolError(`tool name ${JSON.stringify(name)} must be letters, digits, _ and -, starting with a letter, at most 64 long`);
    if (this.#tools.has(name)) throw new ToolError(`tool ${name} is registered twice`);
    if (description.trim() === "") throw new ToolError(`tool ${name} needs a description`);
    const problems = schemaProblems(input_schema);
    if (problems.length > 0) throw new ToolError(`tool ${name}: ${problems.join("; ")}`);
    this.#tools.set(name, tool);
    return this;
  }

  /** Take a tool out (an MCP server was reconnected). Only done between loops. */
  remove(name: string): boolean {
    return this.#tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.#tools.get(name);
  }

  names(): string[] {
    return [...this.#tools.keys()].sort();
  }

  /** The definitions, sorted by name (the order they are rendered in must never depend on registration order). */
  definitions(): ToolDefinition[] {
    return this.names().flatMap((n) => this.#tools.get(n)?.definition ?? []);
  }

  /** The pins for an `agent_setup` change: each definition's canonical bytes go into `blobs/`. */
  async pin(blobs: BlobStore): Promise<Record<string, PinnedDefinition>> {
    const out: Record<string, PinnedDefinition> = {};
    for (const t of this.definitions()) out[t.name] = await pinDefinition("tool", t, { store: "blob", blobs });
    return out;
  }

  /** Check a call the model made. Returns the tool, or the message to send back as an error result. */
  check(call: {
    name: string;
    args: unknown;
    args_raw?: string | undefined;
    ext?: unknown;
  }): { tool: Tool; args: Record<string, unknown> } | { error: string } {
    const tool = this.#tools.get(call.name);
    if (tool === undefined) return { error: `there is no tool called ${call.name}; the tools are: ${this.names().join(", ")}` };
    // A dialect that could not read the call without guessing says what to tell the model (`Emit` `error`, providers/dialect.ts).
    const said = jsonOr(call.ext)["call_error"];
    if (typeof said === "string") return { error: said };
    if (call.args_raw !== undefined)
      return {
        error: `the arguments for ${call.name} were not valid JSON: ${call.args_raw.length > 200 ? `${call.args_raw.slice(0, 200)}...` : call.args_raw}`,
      };
    const args = coerceArgs(tool.definition.input_schema, tool.normalize === undefined ? call.args : tool.normalize(call.args));
    const problems = validateArgs(tool.definition.input_schema, args);
    if (problems.length > 0) return { error: `${call.name}: ${problems.join("; ")}` };
    const checked = asJson(args);
    if (checked === undefined) return { error: `${call.name}: the arguments are not an object` };
    return { tool, args: checked };
  }
}

// ---- result shaping ----------------------------------------------------------------------------------------

export const DEFAULT_RESULT_LIMIT = 30_000;

export interface ShapeOptions {
  /** The most bytes of a result the model is shown. Default 30,000. */
  limit?: number;
  /**
   * Called with the full output when it is cut; returns where the model can read it (for example `blob:<sha256>`),
   * named in the marker. Without it the marker only says how much was left out.
   */
  keep?: (full: Uint8Array) => Promise<string>;
}

export interface ShapedResult {
  content: string;
  is_error: boolean;
  truncated: boolean;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Move `i` to a UTF-8 character boundary at or before it. */
const boundaryBefore = (b: Uint8Array, i: number): number => {
  while (i > 0 && i < b.length && (nth(b, i) & 0xc0) === 0x80) i--;
  return i;
};
/** Move `i` to a UTF-8 character boundary at or after it. */
const boundaryAfter = (b: Uint8Array, i: number): number => {
  while (i < b.length && (nth(b, i) & 0xc0) === 0x80) i++;
  return i;
};

/**
 * The transcript form of a tool's output. Output over the limit is cut to its head and tail (the start says what
 * ran, the end says how it finished) with a marker between them, and `truncated` is set.
 */
export async function shapeResult(output: ToolOutput, opts: ShapeOptions = {}): Promise<ShapedResult> {
  const limit = opts.limit ?? DEFAULT_RESULT_LIMIT;
  const is_error = output.is_error === true;
  const bytes = enc.encode(output.content);
  if (bytes.length <= limit) return { content: output.content, is_error, truncated: false };
  const where = opts.keep === undefined ? undefined : await opts.keep(bytes);
  const headEnd = boundaryBefore(bytes, Math.floor(limit * 0.7));
  const tailStart = boundaryAfter(bytes, bytes.length - (limit - Math.floor(limit * 0.7)));
  const omitted = tailStart - headEnd;
  const marker = `\n... ${omitted} of ${bytes.length} bytes omitted${where === undefined ? "" : `; the full output is ${where}`} ...\n`;
  return { content: dec.decode(bytes.subarray(0, headEnd)) + marker + dec.decode(bytes.subarray(tailStart)), is_error, truncated: true };
}
