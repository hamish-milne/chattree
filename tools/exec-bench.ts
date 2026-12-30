/**
 * Measure how models do at completing code that has to work: the tasks (`tools/exec-suite.ts`) are small JavaScript modules, and an answer is
 * right if the module, run on its tests, gives what the original gives, whatever the text. Two kinds, by the model's format:
 *
 * - a fill-in-the-middle format (qwen2.5-coder, seed-coder, mellum, starcoder2, deepseek-coder): a span of the module is taken out and the model
 *   writes it, asked with our own prompt (`completion`) and with the server's (`infill`);
 * - a next-edit format (sweep-next-edit, or sweep-next-edit-1.5b, which is laid out differently): the person's first edit of a change is shown and the file as it now is, which no longer works, and the
 *   model writes the lines again so that it does (`edit`).
 *
 *   node tools/exec-bench.ts --server http://127.0.0.1:8080 --model qwen=qwen2.5-coder --model sweep=sweep-next-edit
 *   node tools/exec-bench.ts --model mellum-4b=mellum --arms completion --limit 5
 *   node tools/exec-bench.ts --summarize bench-runs/exec-a,bench-runs/exec-b --out bench-runs/exec-all   (the samples of several runs, together)
 *
 * --model NAME=FORMAT (repeatable), --server URL and --yes are as for `tools/completion-bench.ts`. --arms completion,infill (fill-in-the-middle
 * formats only; default both), `edit` for the edit tasks. The others: `completion+files` and `infill+files` (the other files of a cross-file task in the
 * prompt), `completion+notes`, `completion+notes-file` and `completion+notes-near` (the note at the top of the file, as a pseudo-file, and as a
 * comment above the line being written), and for a next-edit format `edit-no-history` (the edit tasks without the recent change), `edit+files` (the cross-file edit tasks with the other file's text and no history) and
 * `edit-as-completion`, `edit-as-completion+files`, `edit-as-completion+notes-near` (the fill-in tasks as a file with a gap and the cursor in it). A
 * model is only given the arms its format has. A chat model has two instruct formats, `instruct` (it answers in blocks of ours, through the chat
 * endpoint) and `instruct-tools` (it answers by calling tools, in its dialect's syntax through `/completion`, or its server's template if it has no
 * dialect), and the same model can be given both (`--model lfm3=instruct --model lfm3=instruct-tools`; the rows say `lfm3/instruct` and
 * `lfm3/instruct-tools`) to see which is better for it. `--model NAME` with no format uses the model's `completion.format` in the settings (one format, or
 * one for the pause and one for what the person asked for), and runs no thinking arms unless `completion.thinking` is on. `--seeds N`: every sample N times, with seeds 1 to N
 * (llama-server's `seed`; it only differs where the sampling is not greedy). --limit N: only N tasks of each kind, spread evenly through the suite. --only TEXT: tasks whose id has TEXT in it.
 * --max-tokens N (default 128; 512 for edits), --timeout-seconds N (default 180), --no-filters (do not score the answer as it would be shown),
 * --out DIR, --resume DIR. The code that models write is run in a child process with no access to files, processes or the network, which is
 * enough for a test of a local model and not a defence against code made to attack.
 *
 * Every request goes through `suggest()` (providers/completion/suggest.ts), the code the editor uses, so what is measured is what ships. The arms that
 * put a note in the file itself (`completion+notes`, `edit-as-completion+notes-near`) are experiments that `suggest` does not do.
 *
 * Output, in the run's directory: samples.jsonl (one line a sample, written as it finishes), summary.md and summary.json.
 */
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { adapterAt, callSettings as appCallSettings, samplingOptions } from "../app/completions.ts";
import { entryDialect, localRuntime } from "../app/providers.ts";
import { loadSettings } from "../app/settings.ts";
import type { ProviderAdapter } from "../providers/types.ts";
import { modeSampling, type Sampling } from "../localmodels/config.ts";
import { resolveName } from "../localmodels/catalog.ts";
import { nodeIo } from "../cli/io.ts";
import { ensureLocalModels } from "../cli/models.ts";
import {
  CompletionError,
  completeRaw,
  chooseFormat,
  completionFormat,
  suggest,
  applyEdits,
  type Suggestion,
  type SuggestInput,
  type SuggestTarget,
  noteNear,
  type ChatOptions,
  type CompleteOptions,
  type EditRequest,
  type InstructRequest,
  type FimRequest,
  type Timings,
} from "../providers/completion/index.ts";
import {
  editTasksOf,
  fimTasksOf,
  grade,
  loadSuite,
  withFill,
  type ExecEditTask,
  type ExecFimTask,
  type ExecKind,
  type Spec,
  type Verdict,
} from "./exec-suite.ts";

export type ExecArm =
  | "completion"
  | "infill"
  | "completion+files"
  | "infill+files"
  | "completion+notes"
  | "completion+notes-file"
  | "completion+notes-near"
  | "edit"
  | "edit-no-history"
  | "edit+files"
  | "edit-as-completion"
  | "edit-as-completion+files"
  | "edit-as-completion+notes-near"
  | "instruct"
  | "instruct+files"
  | "instruct+notes"
  | "instruct+notes-near"
  | "instruct-complete"
  | "instruct-think"
  | "instruct-complete-think"
  | "instruct-edit"
  | "instruct-next-edit"
  | "instruct-edit-think"
  | "instruct-next-edit-think";
export type ExecTaskKind = ExecKind | "rename" | "call-site" | "cross-file";
/** A row of the summary can also be a part of the suite. */
export type ExecRowKind = ExecTaskKind | "all" | `set:${string}`;
export const FIM_ARMS: readonly ExecArm[] = [
  "completion",
  "infill",
  "completion+files",
  "infill+files",
  "completion+notes",
  "completion+notes-file",
  "completion+notes-near",
];
/**
 * The arms for a next-edit format. `edit` is the edit tasks as they are made; `edit-no-history` the same without the recent change, to
 * see what the history is worth; `edit+files` the same without it too but with the other files of a cross-file task as they are now (the whole text,
 * not the change), to see whether the change to the other file or the file itself is what a model needs; `edit-as-completion*` give the fill-in tasks to an edit model as a file with a gap and the cursor in
 * it, apply what it proposes and run the result, which is what a next-edit model as a completion model would do.
 */
export const EDIT_ARMS: readonly ExecArm[] = [
  "edit",
  "edit-no-history",
  "edit+files",
  "edit-as-completion",
  "edit-as-completion+files",
  "edit-as-completion+notes-near",
];
/**
 * The arms for the instruct format (a chat model, our own prompt: `providers/completion/instruct.ts`). The same data goes into every arm of a set;
 * the arms differ in how the task is framed, and `-think` gives the model a small thinking budget first (a model whose template cannot think
 * ignores it). The fill-in tasks: `instruct` (task `auto`: the person has paused), `instruct-complete` (a command for the text at the cursor),
 * `+files`, `+notes` (in the notes block) and `+notes-near` (also said again above the task) as for the other formats, with `auto`. The edit tasks,
 * each with the recent change in the log of changes: `instruct-edit` (`auto`) and `instruct-next-edit` (a command for what else must change).
 * Whether the answer used an insertion is recorded: an edit task should get none.
 */
export const INSTRUCT_ARMS: readonly ExecArm[] = [
  "instruct",
  "instruct-complete",
  "instruct-think",
  "instruct-complete-think",
  "instruct+files",
  "instruct+notes",
  "instruct+notes-near",
  "instruct-edit",
  "instruct-next-edit",
  "instruct-edit-think",
  "instruct-next-edit-think",
];
export const ALL_ARMS: readonly ExecArm[] = [...FIM_ARMS, ...EDIT_ARMS, ...INSTRUCT_ARMS];
const isInstructArm = (arm: ExecArm): boolean => INSTRUCT_ARMS.includes(arm);
const isInstructEditArm = (arm: ExecArm): boolean => arm.startsWith("instruct-edit") || arm.startsWith("instruct-next-edit");
const thinks = (arm: ExecArm): boolean => arm.endsWith("-think");

/** A fill-in task as a request to the instruct format: the file with the gap empty and the cursor in it. */
export function instructRequestFor(task: ExecFimTask, arm: ExecArm): InstructRequest | undefined {
  const base: InstructRequest = { path: task.path, text: task.prefix + task.suffix, cursor: task.prefix.length, kind: "auto" };
  switch (arm) {
    case "instruct":
    case "instruct-think":
      return base;
    case "instruct-complete":
    case "instruct-complete-think":
      return { ...base, kind: "complete" };
    case "instruct+files":
      return task.context.length === 0 ? undefined : { ...base, files: task.context };
    case "instruct+notes":
      return task.notes === undefined ? undefined : { ...base, notes: task.notes };
    case "instruct+notes-near":
      return task.notes === undefined ? undefined : { ...base, notes: task.notes, remindNotes: true };
    default:
      return undefined;
  }
}

/** An edit task as a request to the instruct format: the file as the person left it, and the change they made in the log. */
export function instructEditRequestFor(task: ExecEditTask, arm: ExecArm): InstructRequest {
  return {
    path: task.path,
    text: task.stale,
    cursor: task.cursor,
    kind: arm.startsWith("instruct-next-edit") ? "next_edit" : "auto",
    changes: [{ ...task.recent, source: "user" as const }],
  };
}
const isEditArm = (arm: ExecArm): boolean => EDIT_ARMS.includes(arm);
/** The arms that are given the edit tasks (the others of `EDIT_ARMS` are given the fill-in tasks). */
const isEditTaskArm = (arm: ExecArm): boolean => arm === "edit" || arm === "edit-no-history" || arm === "edit+files";

/** A fill-in task as a request to a next-edit format: the file with the gap empty, the cursor in the gap, nothing recent. */
export function editRequestFor(task: ExecFimTask, arm: ExecArm): EditRequest | undefined {
  const text = task.prefix + task.suffix;
  const base: EditRequest = { path: task.path, text, before: text, cursor: task.prefix.length };
  switch (arm) {
    case "edit-as-completion":
      return base;
    case "edit-as-completion+files":
      return task.context.length === 0 ? undefined : { ...base, files: task.context };
    case "edit-as-completion+notes-near": {
      if (task.notes === undefined) return undefined;
      const prefix = noteNear(task.notes, task.prefix);
      const noted = prefix + task.suffix;
      return { ...base, text: noted, before: noted, cursor: prefix.length };
    }
    default:
      return undefined;
  }
}

/** The arms that run on every task; the others need the task to have files or notes to give. */
export const PLAIN_ARMS: readonly ExecArm[] = ["completion", "infill"];
/** The default: what the suite measured before the context arms were added. */
export const DEFAULT_ARMS: readonly ExecArm[] = [...PLAIN_ARMS, "edit"];

/** The note, as a comment at the top of the file being completed. */
export const noteBanner = (notes: string): string =>
  `// Project notes:\n${notes
    .split("\n")
    .map((l) => `// ${l}`)
    .join("\n")}\n\n`;

export { noteNear };

/** The request for a task under an arm, or undefined when the arm does not apply to it. */
export function requestFor(task: ExecFimTask, arm: ExecArm): FimRequest | undefined {
  const req: FimRequest = { path: task.path, prefix: task.prefix, suffix: task.suffix };
  switch (arm) {
    case "completion":
    case "infill":
      return req;
    case "completion+files":
    case "infill+files":
      return task.context.length === 0 ? undefined : { ...req, files: task.context };
    case "completion+notes":
      return task.notes === undefined ? undefined : { ...req, prefix: noteBanner(task.notes) + task.prefix };
    case "completion+notes-near":
      return task.notes === undefined ? undefined : { ...req, prefix: noteNear(task.notes, task.prefix) };
    case "completion+notes-file":
      return task.notes === undefined ? undefined : { ...req, files: [{ path: "NOTES.md", text: task.notes }] };
    case "edit":
    case "edit-no-history":
    case "edit+files":
    case "edit-as-completion":
    case "edit-as-completion+files":
    case "edit-as-completion+notes-near":
    case "instruct":
    case "instruct+files":
    case "instruct+notes":
    case "instruct+notes-near":
    case "instruct-edit":
    case "instruct-complete":
    case "instruct-think":
    case "instruct-complete-think":
    case "instruct-next-edit":
    case "instruct-edit-think":
    case "instruct-next-edit-think":
      break;
  }
  return undefined;
}
const isInfill = (arm: ExecArm): boolean => arm.startsWith("infill");

/** The format a request of this kind is given for the target: the explicit one for the kinds the person asked for. */
export const formatOfTarget = (target: Pick<ExecTarget, "format" | "explicitFormat">, kind: InstructRequest["kind"]): string =>
  chooseFormat({ auto: target.format, explicit: target.explicitFormat }, kind) ?? target.format;

export interface ExecTarget {
  label: string;
  /** The format of the model's requests (for an instruct model, of the `auto` ones). */
  format: string;
  /** For an instruct model, the format of the requests the person asked for (a completion, a next edit), when it is another one. */
  explicitFormat?: string | undefined;
  /** Whether the settings let a completion request think (`completion.thinking`); not said in them: not known, and both are run. */
  completionThinking?: boolean | undefined;
  model?: string | undefined;
  /**
   * What the model's settings say for each mode, over the model's `sampling` (`modeSampling`), when the model has settings. The `-think` arms
   * use the thinking one; the others use the non-thinking one if there is one, and are otherwise greedy (temperature 0), so a run is repeatable.
   */
  sampling?: { thinking: Sampling; nonThinking: Sampling | undefined } | undefined;
  /** What the settings say about running the model without thinking (`thinking` of the model's entry); not said: both are run. */
  thinking?: "optional" | "always" | "never" | undefined;
  /** How the settings say to talk to the model (its dialect and the dialect's options); none: the server's chat template. Used by the formats that ask for tool calls. */
  dialect?: { dialect: string; options?: Record<string, unknown> | undefined } | undefined;
}

/**
 * Whether an arm can be run on the model: a model with no thinking mode has no `-think` arms, and a model that always thinks has only those
 * (a plain arm would ask it not to think, and it would think anyway, in the tokens meant for its answer).
 */
export function canRun(target: Pick<ExecTarget, "thinking" | "completionThinking">, arm: ExecArm): boolean {
  if (!isInstructArm(arm)) return true;
  if (target.completionThinking === false && thinks(arm)) return false;
  if (target.thinking === "never") return !thinks(arm);
  if (target.thinking === "always") return thinks(arm);
  return true;
}

export { samplingOptions };

export interface ExecSample {
  target: string;
  format: string;
  arm: ExecArm;
  task: string;
  kind: ExecTaskKind;
  /** The part of the suite the task is in (from the module's name). */
  set?: string | undefined;
  /** The seed the request was made with, when the run has seeds. */
  seed?: number | undefined;
  /** What the model wrote (for an edit, the lines it wrote). */
  text?: string | undefined;
  /** Whether the module worked with it in, and how it failed if not. */
  verdict?: Verdict | undefined;
  /** The same, after the filters that cut what repeats the text after the cursor; only for fill-in-the-middle. */
  shownVerdict?: Verdict | "suppressed" | undefined;
  /** For the instruct format: whether the answer had an insertion at the cursor (an edit task should not). */
  inserted?: boolean | undefined;
  /** For a next-edit or instruct format: whether the answer had an edit that undid the change the task is about (`suggest()` leaves it out of what is shown). */
  reverted?: boolean | undefined;
  /** Whether the text is the same as the original's (blank space at the ends aside): it need not be to pass. */
  exact?: boolean | undefined;
  unsupported?: boolean | undefined;
  error?: { message: string; status?: number | undefined } | undefined;
  stopType?: string | undefined;
  timings?: Timings | undefined;
}

export interface ExecPlan {
  baseUrl: string;
  targets: readonly ExecTarget[];
  arms: readonly ExecArm[];
  specs: readonly Spec[];
  fim: readonly ExecFimTask[];
  edits: readonly ExecEditTask[];
  maxTokens: number;
  editTokens: number;
  /** Tokens the `-think` arms may think for (default 512). */
  thinkBudget: number;
  timeoutMs: number;
  filters: boolean;
  fetch?: typeof fetch | undefined;
  /** The seeds to run every sample with, one pass each (llama-server's `seed`); none: one pass, with the server's own. */
  seeds?: readonly number[] | undefined;
  /** The local-models provider, for the formats that ask for tool calls (they go through it, as an agent's requests do). */
  adapter?: ProviderAdapter | undefined;
}

/** The settings of a request to the provider for a format that asks for tool calls (`app/completions.ts`). */
export const callSettings = (
  target: ExecTarget,
  thinking: boolean,
  plan: Pick<ExecPlan, "editTokens" | "thinkBudget">,
  seed?: number,
): Record<string, unknown> => appCallSettings(target, thinking, plan, seed);

const key = (s: { target: string; arm: string; task: string; seed?: number | undefined }): string =>
  `${s.target}|${s.arm}|${s.task}${s.seed === undefined ? "" : `|${s.seed}`}`;
const same = (a: string, b: string): boolean => a.trim() === b.trim();

/** Put every task to every target it fits, task by task so that a slow patch of the machine falls on all alike. */
export async function runExecSamples(
  plan: ExecPlan,
  hooks: { done?: ReadonlySet<string>; onSample?: (s: ExecSample) => void | Promise<void> } = {},
): Promise<ExecSample[]> {
  const out: ExecSample[] = [];
  const noInfill = new Set<string>();
  const spec = (id: string): Spec => plan.specs.find((s) => s.id === id) as Spec;
  let seed: number | undefined;
  const emit = async (s: ExecSample): Promise<void> => {
    if (seed !== undefined) s.seed = seed;
    out.push(s);
    await hooks.onSample?.(s);
  };
  const base = (target: ExecTarget, maxTokens: number): CompleteOptions => ({
    baseUrl: plan.baseUrl,
    model: target.model,
    maxTokens,
    timeoutMs: plan.timeoutMs,
    fetch: plan.fetch,
    ...(seed === undefined ? {} : { extra: { seed } }),
  });
  const fail = (s: ExecSample, e: unknown): void => {
    s.error = { message: e instanceof Error ? e.message : String(e), status: e instanceof CompletionError ? e.status : undefined };
  };

  /**
   * What the model's answer scores as it was written (the answer with the edits left out for undoing the person's change put back), and as `suggest()`
   * shows it; the two are the same unless an edit was left out.
   */
  const score = async (sample: ExecSample, sp: Spec, text: string, r: Suggestion, wanted: string): Promise<void> => {
    const shown = applyEdits(text, r.edits);
    const asked =
      r.reverted === undefined
        ? shown
        : applyEdits(
            text,
            [...r.edits, ...r.reverted].sort((a, b) => a.start - b.start),
          );
    sample.reverted = r.reverted !== undefined;
    Object.assign(sample, { text: r.raw, stopType: r.stopType, timings: r.timings, exact: same(asked, wanted) });
    sample.verdict = await grade(sp, asked);
    sample.shownVerdict = r.reverted === undefined ? sample.verdict : await grade(sp, shown);
  };

  /** The target of a request, as the service makes it: the format, the server, the sampling and, for a format that asks for tool calls, the provider. */
  const targetOf = (t: ExecTarget, formatId: string, arm: ExecArm, maxTokens: number): SuggestTarget => {
    const format = completionFormat(formatId);
    const instruct = isInstructArm(arm);
    const think = instruct && thinks(arm);
    let call: ChatOptions = base(t, maxTokens);
    if (instruct) {
      const o = samplingOptions(think ? t.sampling?.thinking : t.sampling?.nonThinking);
      call = { ...call, ...(seed === undefined ? o : { ...o, extra: { ...o.extra, seed } }), thinkingBudget: think ? plan.thinkBudget : 0 };
    }
    const calls = format.kind === "instruct" && format.calls !== undefined;
    if (calls && plan.adapter === undefined) throw new Error("this format asks for tool calls, which need the local-models provider");
    return {
      format,
      call,
      infill: isInfill(arm),
      asCalls: calls,
      provider:
        calls && plan.adapter !== undefined
          ? { adapter: plan.adapter, model: t.model ?? t.label, settings: callSettings(t, think, plan, seed) }
          : undefined,
    };
  };

  for (const pass of plan.seeds ?? [undefined]) {
    seed = pass;
    // One model at a time, all its tasks: switching the model on the server is slow, and would show in the timings of whatever came next.
    for (const target of plan.targets) {
      for (const task of plan.fim) {
        const format = completionFormat(target.format);
        if (format.kind !== "fim") continue;
        for (const arm of plan.arms) {
          const req = requestFor(task, arm);
          if (req === undefined) continue;
          if (!format.files && req.files !== undefined) continue;
          if (hooks.done?.has(key({ target: target.label, arm, task: task.id, seed })) === true) continue;
          const sample: ExecSample = { target: target.label, format: target.format, arm, task: task.id, kind: task.kind, set: task.set };
          if (isInfill(arm) && noInfill.has(target.label)) {
            sample.unsupported = true;
            await emit(sample);
            continue;
          }
          try {
            const near = arm === "completion+notes-near";
            const input: SuggestInput = {
              mode: "auto",
              path: task.path,
              text: near ? task.prefix + task.suffix : req.prefix + req.suffix,
              cursor: near ? task.prefix.length : req.prefix.length,
              files: req.files,
              notes: near ? task.notes : undefined,
            };
            const r = await suggest(input, targetOf(target, target.format, arm, plan.maxTokens));
            const text = r.raw ?? "";
            const s = spec(task.spec);
            Object.assign(sample, { text, stopType: r.stopType, timings: r.timings, exact: same(text, task.expected) });
            sample.verdict = await grade(s, withFill(s, task, text));
            if (plan.filters) {
              const [edit] = r.edits;
              sample.shownVerdict =
                edit === undefined ? "suppressed" : edit.text === text ? sample.verdict : await grade(s, withFill(s, task, edit.text));
            }
          } catch (e) {
            if (e instanceof CompletionError && e.status === 501 && isInfill(arm)) {
              sample.unsupported = true;
              noInfill.add(target.label);
            } else fail(sample, e);
          }
          await emit(sample);
        }
      }
    }

    for (const target of plan.targets) {
      const format = completionFormat(target.format);
      if (format.kind !== "edit") continue;
      for (const arm of plan.arms.filter(isEditArm)) {
        const items: readonly (ExecEditTask | ExecFimTask)[] = isEditTaskArm(arm) ? plan.edits : plan.fim;
        for (const task of items) {
          let input: SuggestInput;
          if ("recent" in task) {
            // A change to another file is shown only to a format that says it reads the changes of several files; the editor never gives one to the others.
            if (arm === "edit" && task.kind === "cross-file" && format.multiFile !== true) continue;
            if (arm === "edit+files" && task.context.length === 0) continue;
            input = {
              mode: arm === "edit" ? "next_edit" : "auto",
              path: task.path,
              text: task.stale,
              before: task.before,
              cursor: task.cursor,
              changes: arm === "edit" ? [{ ...task.recent, source: "user" as const }] : [],
              ...(arm === "edit+files" ? { files: task.context } : {}),
            };
          } else {
            const request = editRequestFor(task, arm);
            if (request === undefined) continue;
            input = {
              mode: "auto",
              path: request.path,
              text: request.text,
              before: request.before,
              cursor: request.cursor,
              files: request.files,
            };
          }
          if (hooks.done?.has(key({ target: target.label, arm, task: task.id, seed })) === true) continue;
          const sample: ExecSample = {
            target: target.label,
            format: target.format,
            arm,
            task: task.id,
            kind: task.kind,
            set: "recent" in task ? undefined : task.set,
          };
          try {
            const r = await suggest(input, targetOf(target, target.format, arm, plan.editTokens));
            const s = spec(task.spec);
            await score(sample, s, input.text, r, "recent" in task ? task.after : withFill(s, task, task.expected));
          } catch (e) {
            fail(sample, e);
          }
          await emit(sample);
        }
      }
    }
    for (const target of plan.targets) {
      if (completionFormat(target.format).kind !== "instruct") continue;
      for (const arm of plan.arms.filter((a) => isInstructArm(a) && canRun(target, a))) {
        const items: readonly (ExecEditTask | ExecFimTask)[] = isInstructEditArm(arm) ? plan.edits : plan.fim;
        for (const task of items) {
          const request = "recent" in task ? instructEditRequestFor(task, arm) : instructRequestFor(task, arm);
          if (request === undefined) continue;
          if (hooks.done?.has(key({ target: target.label, arm, task: task.id, seed })) === true) continue;
          const formatId = formatOfTarget(target, request.kind);
          const format = completionFormat(formatId);
          if (format.kind !== "instruct") continue;
          const sample: ExecSample = {
            target: target.label,
            format: formatId,
            arm,
            task: task.id,
            kind: task.kind,
            set: "recent" in task ? undefined : task.set,
          };
          try {
            const input: SuggestInput = {
              mode: request.kind,
              path: request.path,
              text: request.text,
              cursor: request.cursor,
              files: request.files,
              notes: request.notes,
              remindNotes: request.remindNotes,
              changes: request.changes,
            };
            const r = await suggest(input, targetOf(target, formatId, arm, plan.editTokens));
            sample.inserted = r.inserted;
            const s = spec(task.spec);
            await score(sample, s, input.text, r, "recent" in task ? task.after : withFill(s, task, task.expected));
          } catch (e) {
            fail(sample, e);
          }
          await emit(sample);
        }
      }
    }
  }
  return out;
}

// ---- the summary --------------------------------------------------------------------------------------------------

const pct = (n: number, of: number): string => (of === 0 ? "-" : `${Math.round((100 * n) / of)}%`);
const median = (xs: readonly number[]): string => {
  if (xs.length === 0) return "-";
  const sorted = [...xs].sort((a, b) => a - b);
  return String(Math.round(sorted[Math.floor(sorted.length / 2)] as number));
};

export interface ExecRow {
  target: string;
  arm: ExecArm;
  kind: ExecRowKind;
  n: number;
  errors: number;
  unsupported: number;
  pass: number;
  /** After the filters. */
  shownPass: number;
  exact: number;
  /** Passed with text that is not the original's: what an exact-match score would have marked wrong. */
  passNotExact: number;
  wrong: number;
  syntax: number;
  timeout: number;
  crash: number;
  /** For the instruct format: how many answers had an insertion. */
  inserted: string;
  /** For an edit or instruct format with changes in the request: how many answers had an edit that undid the change. */
  reverted: string;
  /** Whether the samples have a score as shown. */
  hasShown: boolean;
  ms: string;
}

export function execRowFor(target: string, arm: ExecArm, kind: ExecRowKind, all: readonly ExecSample[]): ExecRow {
  const ss = all.filter(
    (s) =>
      s.target === target && s.arm === arm && (kind === "all" || (kind.startsWith("set:") ? `set:${s.set}` === kind : s.kind === kind)),
  );
  const ok = ss.filter((s) => s.verdict !== undefined);
  const count = (v: Verdict): number => ok.filter((s) => s.verdict === v).length;
  return {
    target,
    arm,
    kind,
    n: ok.length,
    errors: ss.filter((s) => s.error !== undefined).length,
    unsupported: ss.filter((s) => s.unsupported === true).length,
    pass: count("pass"),
    shownPass: ok.filter((s) => s.shownVerdict === "pass").length,
    exact: ok.filter((s) => s.exact === true).length,
    passNotExact: ok.filter((s) => s.verdict === "pass" && s.exact !== true).length,
    wrong: count("wrong"),
    syntax: count("syntax"),
    timeout: count("timeout"),
    crash: count("crash"),
    inserted: ok.some((s) => s.inserted !== undefined) ? pct(ok.filter((s) => s.inserted === true).length, ok.length) : "-",
    reverted: ok.some((s) => s.reverted !== undefined) ? pct(ok.filter((s) => s.reverted === true).length, ok.length) : "-",
    hasShown: ok.some((s) => s.shownVerdict !== undefined),
    ms: median(ok.flatMap((s) => (s.timings === undefined ? [] : [s.timings.totalMs]))),
  };
}

export function summarizeExec(samples: readonly ExecSample[]): { rows: ExecRow[]; markdown: string } {
  const targets = [...new Set(samples.map((s) => s.target))];
  const rows: ExecRow[] = [];
  for (const t of targets) {
    for (const a of ALL_ARMS) {
      const mine = samples.filter((s) => s.target === t && s.arm === a);
      if (mine.length === 0) continue;
      const kinds = [...new Set(mine.map((s) => s.kind))].sort();
      const sets = [...new Set(mine.flatMap((s) => (s.set === undefined || s.set === "single" ? [] : [`set:${s.set}` as const])))].sort();
      for (const k of ["all", ...kinds, ...sets] as const) rows.push(execRowFor(t, a, k, samples));
    }
  }
  const head =
    "| model | arm | kind | n | err | no-infill | **works** | works, as shown | exact text | works but not exact | wrong output | syntax error | timeout | crash | with insert | undoes edit | ms p50 |\n" +
    "|---|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|\n";
  const body = rows
    .filter((r) => r.n + r.errors + r.unsupported > 0)
    .map(
      (r) =>
        `| ${r.target} | ${r.arm} | ${r.kind} | ${r.n} | ${r.errors} | ${r.unsupported} | **${pct(r.pass, r.n)}** | ${r.hasShown ? pct(r.shownPass, r.n) : "-"} | ${pct(r.exact, r.n)} | ${r.passNotExact} | ${r.wrong} | ${r.syntax} | ${r.timeout} | ${r.crash} | ${r.inserted} | ${r.reverted} | ${r.ms} |`,
    )
    .join("\n");
  const errors = [...new Set(samples.flatMap((s) => (s.error === undefined ? [] : [`${s.target} ${s.arm}: ${s.error.message}`])))].slice(
    0,
    20,
  );
  const notes =
    "\n\n*works*: the module, run on its tests with the answer in, gave the original's outputs; *as shown*: the same after the filters that cut what repeats " +
    "the text after the cursor and drop an empty answer; *exact text*: the answer was the original text (blank space at the ends aside); *works but not exact*: " +
    "how many answers an exact-match score would have called wrong." +
    (errors.length === 0 ? "" : `\n\nErrors:\n\n${errors.map((e) => `- ${e}`).join("\n")}`) +
    "\n";
  return { rows, markdown: head + body + notes };
}

// ---- the command --------------------------------------------------------------------------------------------------

export interface ExecCliOptions {
  server?: string | undefined;
  /** `format` not said: the one in the model's settings (`completion.format`). */
  models: { name: string; format?: string | undefined }[];
  /** `--seeds N`: every sample is made N times, with the seeds 1 to N. */
  seeds?: number | undefined;
  arms: ExecArm[];
  limit?: number | undefined;
  only?: string | undefined;
  maxTokens: number;
  editTokens: number;
  thinkBudget: number;
  timeoutSeconds: number;
  filters: boolean;
  out?: string | undefined;
  summarize?: string | undefined;
  resume?: string | undefined;
  yes: boolean;
}

export function parseExecArgs(argv: readonly string[]): ExecCliOptions {
  const o: ExecCliOptions = {
    models: [],
    arms: [...DEFAULT_ARMS],
    maxTokens: 128,
    editTokens: 512,
    thinkBudget: 512,
    timeoutSeconds: 180,
    filters: true,
    yes: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    const int = (): number => {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 0) throw new Error(`${a} needs a whole number`);
      return n;
    };
    switch (a) {
      case "--server":
        o.server = value();
        break;
      case "--model": {
        const v = value();
        const eq = v.lastIndexOf("=");
        if (eq === 0) throw new Error(`--model needs NAME or NAME=FORMAT, got ${v}`);
        if (eq < 0) o.models.push({ name: v });
        else {
          completionFormat(v.slice(eq + 1));
          o.models.push({ name: v.slice(0, eq), format: v.slice(eq + 1) });
        }
        break;
      }
      case "--arms":
        o.arms = value()
          .split(",")
          .map((x) => {
            if (!(ALL_ARMS as readonly string[]).includes(x)) throw new Error(`unknown arm ${x}; known: ${ALL_ARMS.join(", ")}`);
            return x as ExecArm;
          });
        break;
      case "--limit":
        o.limit = int();
        break;
      case "--seeds":
        o.seeds = int();
        break;
      case "--only":
        o.only = value();
        break;
      case "--max-tokens":
        o.maxTokens = int();
        break;
      case "--edit-tokens":
        o.editTokens = int();
        break;
      case "--think-budget":
        o.thinkBudget = int();
        break;
      case "--timeout-seconds":
        o.timeoutSeconds = int();
        break;
      case "--no-filters":
        o.filters = false;
        break;
      case "--out":
        o.out = value();
        break;
      case "--summarize":
        o.summarize = value();
        break;
      case "--resume":
        o.resume = value();
        break;
      case "--yes":
      case "-y":
        o.yes = true;
        break;
      default:
        throw new Error(`unknown option ${a}`);
    }
  }
  return o;
}

/** Every `limit`-th task so that N are left, always including the first: a spread through the suite, not its first few modules. */
export function spread<T>(items: readonly T[], limit: number | undefined): T[] {
  if (limit === undefined || limit >= items.length) return [...items];
  const out: T[] = [];
  for (let i = 0; i < limit; i++) out.push(items[Math.floor((i * items.length) / limit)] as T);
  return out;
}

export function planTasks(
  specs: readonly Spec[],
  o: Pick<ExecCliOptions, "limit" | "only">,
): { fim: ExecFimTask[]; edits: ExecEditTask[] } {
  const match = (id: string): boolean => o.only === undefined || id.includes(o.only);
  const fim = specs.flatMap(fimTasksOf).filter((t) => match(t.id));
  const edits = specs.flatMap(editTasksOf).filter((t) => match(t.id));
  const perKind = <T extends { kind: string }>(ts: T[]): T[] =>
    [...new Set(ts.map((t) => t.kind))].flatMap((k) =>
      spread(
        ts.filter((t) => t.kind === k),
        o.limit,
      ),
    );
  const order = <T extends { id: string }>(ts: T[]): T[] => [...ts].sort((a, b) => a.id.localeCompare(b.id));
  return { fim: order(perKind(fim)), edits: order(perKind(edits)) };
}

async function readSamples(file: string): Promise<ExecSample[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as ExecSample);
}

async function main(): Promise<void> {
  const o = parseExecArgs(process.argv.slice(2));
  const dir = o.resume ?? o.summarize ?? o.out ?? join("bench-runs", `exec-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
  const file = join(dir, "samples.jsonl");
  const writeSummary = async (all: readonly ExecSample[]): Promise<void> => {
    const s = summarizeExec(all);
    await writeFile(join(dir, "summary.md"), s.markdown);
    await writeFile(join(dir, "summary.json"), JSON.stringify(s.rows, null, 2));
  };
  if (o.summarize !== undefined) {
    // Several runs (one directory for each model, say) are summarised together, into --out if given and else the first.
    const dirs = o.summarize.split(",");
    const all = (await Promise.all(dirs.map((d) => readSamples(join(d, "samples.jsonl"))))).flat();
    const [first = dir] = dirs;
    const into = o.out ?? first;
    await mkdir(into, { recursive: true });
    const s = summarizeExec(all);
    await writeFile(join(into, "summary.md"), s.markdown);
    await writeFile(join(into, "summary.json"), JSON.stringify(s.rows, null, 2));
    console.log(s.markdown);
    return;
  }
  if (o.models.length === 0) throw new Error("give at least one --model NAME or NAME=FORMAT");
  const specs = await loadSuite();
  const { fim, edits } = planTasks(specs, o);
  // A model with no format on the command line uses its settings' (`completion.format`): one format, or one for each way a request comes.
  const early = (await loadSettings(nodeIo()).catch(() => undefined))?.local_models;
  const resolved = o.models.map((m) => {
    if (m.format !== undefined) return { name: m.name, format: m.format, explicitFormat: undefined as string | undefined };
    const choice = early?.models[resolveName(early, m.name)]?.completion?.format;
    const auto = chooseFormat(choice, "auto");
    if (auto === undefined)
      throw new Error(`${m.name}: no format on the command line (--model ${m.name}=FORMAT) and none in its settings (completion.format)`);
    const explicit = chooseFormat(choice, "complete");
    for (const f of [auto, explicit]) if (f !== undefined) completionFormat(f);
    return { name: m.name, format: auto, explicitFormat: explicit === auto ? undefined : explicit };
  });
  const kinds = new Set(
    resolved.flatMap((m) => [m.format, m.explicitFormat]).flatMap((f) => (f === undefined ? [] : [completionFormat(f).kind])),
  );
  const asCompletion = o.arms.some((a) => isEditArm(a) && a.startsWith("edit-as-completion"));
  const wantsFim =
    kinds.has("fim") ||
    (kinds.has("edit") && asCompletion) ||
    (kinds.has("instruct") && o.arms.some((a) => isInstructArm(a) && !isInstructEditArm(a)));
  const wantsEdit =
    (kinds.has("edit") && o.arms.some(isEditTaskArm)) || (kinds.has("instruct") && o.arms.some((a) => isInstructEditArm(a)));
  const plan0 = { fim: wantsFim ? fim : [], edits: wantsEdit ? edits : [] };
  if (plan0.fim.length + plan0.edits.length === 0) throw new Error("no tasks match");
  let baseUrl = o.server;
  let nameOf = (n: string): string => n;
  let settings: Awaited<ReturnType<typeof loadSettings>> | undefined;
  // The settings are read, when there are any, for what they say about each mode's sampling, whichever server is used.
  const samplingOf = (name: string): ExecTarget["sampling"] => {
    const lm = settings?.local_models;
    const m = lm?.models[resolveName(lm, name)];
    return lm === undefined || m === undefined
      ? undefined
      : {
          thinking: modeSampling(m, true),
          nonThinking: m.sampling_non_thinking === undefined ? undefined : modeSampling(m, false),
        };
  };
  const thinkingOf = (name: string): ExecTarget["thinking"] => {
    const lm = settings?.local_models;
    return lm?.models[resolveName(lm, name)]?.thinking;
  };
  const completionThinkingOf = (name: string): boolean | undefined => {
    const c = settings?.local_models?.models[resolveName(settings.local_models, name)]?.completion;
    return c === undefined ? undefined : c.thinking === true;
  };
  if (baseUrl === undefined) {
    const io = nodeIo();
    io.settings = await loadSettings(io);
    settings = io.settings;
    await ensureLocalModels(io, { yes: o.yes });
    const rt = localRuntime(io);
    baseUrl = (await rt.connect()).baseUrl;
    nameOf = (n) => rt.resolve(n);
  } else {
    settings = await loadSettings(nodeIo()).catch(() => undefined);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plan.json"), JSON.stringify({ ...o, fim: plan0.fim.length, edits: plan0.edits.length }, null, 2));
  const done = new Set((await readSamples(file)).map(key));
  const plan: ExecPlan = {
    baseUrl,
    targets: resolved.map((m) => ({
      label: resolved.filter((x) => x.name === m.name).length > 1 ? `${m.name}/${m.format}` : m.name,
      format: m.format,
      explicitFormat: m.explicitFormat,
      completionThinking: completionThinkingOf(m.name),
      model: nameOf(m.name),
      sampling: samplingOf(m.name),
      thinking: thinkingOf(m.name),
      dialect: entryDialect(settings?.local_models, m.name),
    })),
    // The formats that ask for tool calls go through the local-models provider, at the same server.
    adapter: adapterAt(baseUrl),
    arms: o.arms,
    specs,
    ...plan0,
    maxTokens: o.maxTokens,
    editTokens: o.editTokens,
    thinkBudget: o.thinkBudget,
    timeoutMs: o.timeoutSeconds * 1000,
    filters: o.filters,
    ...(o.seeds === undefined || o.seeds === 0 ? {} : { seeds: Array.from({ length: o.seeds }, (_, i) => i + 1) }),
  };
  console.error(
    `${dir}: ${plan.fim.length} fill-in tasks, ${plan.edits.length} edit tasks, ${plan.targets.length} models; ${done.size} samples already done`,
  );
  // A model is loaded by the first request it gets, which can take a minute: ask once for nothing, so that time is not in a sample.
  for (const t of plan.targets) {
    const skipped = plan.arms.filter((a) => !canRun(t, a));
    if (skipped.length > 0)
      console.error(`note: ${t.label}: thinking is ${t.thinking ?? ""} for it, so the arms ${skipped.join(", ")} are not run`);
    const loaded = await completeRaw({ prompt: "x", stop: [] }, { baseUrl, model: t.model, maxTokens: 1, timeoutMs: 600_000 }).then(
      () => undefined,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    if (loaded !== undefined) console.error(`note: ${t.label}: ${loaded}`);
  }
  let n = done.size;
  await runExecSamples(plan, {
    done,
    onSample: async (s) => {
      await appendFile(file, `${JSON.stringify(s)}\n`);
      console.error(
        `${++n} ${s.target} ${s.arm} ${s.task} ${s.error !== undefined ? "error" : s.unsupported === true ? "no-infill" : s.verdict}`,
      );
    },
  });
  await writeSummary(await readSamples(file));
  console.log(`wrote ${join(dir, "summary.md")}`);
}

if (import.meta.main) await main();
