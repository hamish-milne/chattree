import type { Sampling } from "../localmodels/config.ts";
import { modeSampling, type ModelEntry } from "../localmodels/config.ts";
import { resolveName } from "../localmodels/catalog.ts";
import { AdapterRegistry, localModelsDefinition } from "../providers/index.ts";
import {
  chooseFormat,
  completionFormat,
  suggest,
  type CompleteOptions,
  type SuggestInput,
  type SuggestMode,
  type SuggestTarget,
  type Suggestion,
} from "../providers/completion/index.ts";
import { entryDialect, localRuntime } from "./providers.ts";
import type { AppEnv } from "./env.ts";

/**
 * Code completion as the editor uses it: `suggest` (providers/completion/suggest.ts) with the model and the format chosen from the settings
 * (`completions`, and the `completion` block of each model), the local model host found, a pause in typing waited for, and the request that
 * a newer one replaces stopped. A completion never thinks: the model is asked not to, whatever else its entry says.
 */

/** The request fields that sampling is, for the server. */
export function samplingOptions(s: Sampling | undefined): Pick<CompleteOptions, "temperature" | "extra"> {
  if (s === undefined) return {};
  const extra: Record<string, unknown> = {};
  for (const k of ["top_p", "top_k", "min_p", "repeat_penalty", "presence_penalty", "frequency_penalty"] as const)
    if (s[k] !== undefined) extra[k] = s[k];
  return { temperature: s.temperature, extra };
}

/**
 * The settings of a request to the provider, for a format that asks for tool calls: the tokens, the sampling (greedy unless the model's settings
 * say otherwise, so a completion is repeatable), the dialect, and whether it thinks (with a budget in tokens).
 */
export function callSettings(
  target: {
    sampling?: { thinking: Sampling; nonThinking: Sampling | undefined } | undefined;
    dialect?: { dialect: string; options?: Record<string, unknown> | undefined } | undefined;
  },
  thinking: boolean,
  plan: { editTokens: number; thinkBudget: number },
  seed?: number,
): Record<string, unknown> {
  const sampling = samplingOptions(thinking ? target.sampling?.thinking : target.sampling?.nonThinking);
  const budget = thinking ? Math.max(0, Math.floor(plan.thinkBudget)) : 0;
  const extra: Record<string, unknown> = { ...sampling.extra, ...(seed === undefined ? {} : { seed }) };
  const settings: Record<string, unknown> = { max_output_tokens: plan.editTokens + budget };
  settings["temperature"] = sampling.temperature ?? 0;
  const d = target.dialect;
  if (d !== undefined) {
    settings["dialect"] = d.dialect;
    settings["dialect_options"] = { ...d.options, thinking };
  } else extra["chat_template_kwargs"] = { enable_thinking: thinking };
  if (budget > 0) settings["reasoning_budget"] = budget;
  if (Object.keys(extra).length > 0) settings["extra"] = extra;
  return settings;
}

/** A provider adapter for the formats that ask for tool calls, at a server that is already running. */
export function adapterAt(baseUrl: string): NonNullable<SuggestTarget["provider"]>["adapter"] {
  const adapter = new AdapterRegistry()
    .register(localModelsDefinition({ connect: async () => ({ baseUrl, ids: {} }), catalog: () => ({}), resolve: (id) => id }))
    .get("local-models")
    ?.create({ $tag: "local-models" }, { get: () => undefined });
  if (adapter === undefined) throw new Error("the local-models provider is not available");
  return adapter;
}

/** What the settings route a kind of request to. */
export interface CompletionRoute {
  /** The model's name in `local_models`. */
  model: string;
  /** The completion format id. */
  format: string;
}

/** Whether the models the settings use can be given the changes to several files (`multiFile` of their formats), and if not, why. */
export type MultiFileSupport = { ok: true } | { ok: false; reason: string };

export interface CompletionService {
  /** Whether the settings name a model for completions at all. */
  readonly configured: boolean;
  /** The model and format a mode would use, or why there is none. */
  route(mode: SuggestMode): CompletionRoute;
  /**
   * Whether an edit session may hold several files: every model that is given the person's changes (the models of `auto` and of a next edit,
   * when their format is not fill-in, which never sees them) has to take them for several files.
   */
  multiFile(): MultiFileSupport;
  /**
   * The suggestion for a request, or undefined when the request was replaced by a newer one of its kind (a pause and what was asked for are
   * separate: asking does not stop the pause being answered, and the reverse) or stopped by the caller. Anything else that goes wrong throws.
   */
  suggest(input: SuggestInput): Promise<Suggestion | undefined>;
}

export interface CompletionServiceOptions {
  fetch?: typeof fetch | undefined;
  /** How the server is found; default: the local model host of the settings, started if it is not running. */
  connect?: (() => Promise<{ baseUrl: string }>) | undefined;
  /** For the tests: how a pause is waited for. */
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
}

const sleepFor = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });

export function createCompletionService(
  io: Pick<AppEnv, "host" | "env" | "settings">,
  o: CompletionServiceOptions = {},
): CompletionService {
  const cfg = io.settings?.completions;
  const models = io.settings?.local_models;
  const runtime = localRuntime(io);
  const connect = o.connect ?? ((): Promise<{ baseUrl: string }> => runtime.connect());
  const sleep = o.sleep ?? sleepFor;
  const lanes = new Map<"auto" | "explicit", AbortController>();
  let server: Promise<{ baseUrl: string }> | undefined;

  const entryOf = (name: string): { name: string; entry: ModelEntry } => {
    const resolved = models === undefined ? name : resolveName(models, name);
    const entry = models?.models[resolved];
    if (entry === undefined) throw new Error(`completions: ${name} is not in local_models`);
    return { name: resolved, entry };
  };

  function route(mode: SuggestMode): CompletionRoute & { entry: ModelEntry; resolved: string } {
    if (cfg === undefined) throw new Error("the settings have no completions section (completions: { auto: MODEL })");
    const model = mode === "auto" ? cfg.auto : (cfg.explicit ?? cfg.auto);
    const { name, entry } = entryOf(model);
    const format = chooseFormat(entry.completion?.format, mode);
    if (format === undefined) throw new Error(`${model} has no completion format (completion: { format: ... } in its local_models entry)`);
    completionFormat(format);
    if (entry.completion?.thinking === true)
      throw new Error(`${model}: a completion that thinks is not supported yet (completion.thinking)`);
    return { model, format, entry, resolved: name };
  }

  return {
    configured: cfg !== undefined,
    route: (mode) => {
      const { model, format } = route(mode);
      return { model, format };
    },
    multiFile() {
      if (cfg === undefined) return { ok: false, reason: "the settings have no completions section" };
      const reasons: string[] = [];
      let uses = false;
      for (const mode of ["auto", "next_edit"] as const) {
        try {
          const { model, format } = route(mode);
          const f = completionFormat(format);
          if (f.kind === "fim") continue;
          uses = true;
          const why = `${model} (${f.id}) is shown only the changes to the file being edited`;
          if (f.multiFile !== true && !reasons.includes(why)) reasons.push(why);
        } catch (e) {
          return { ok: false, reason: e instanceof Error ? e.message : String(e) };
        }
      }
      if (!uses)
        return {
          ok: false,
          reason: "the models of the completions settings are fill-in models, which are not shown recent changes at all",
        };
      return reasons.length === 0 ? { ok: true } : { ok: false, reason: reasons.join("; ") };
    },
    async suggest(input) {
      const lane = input.mode === "auto" ? "auto" : "explicit";
      lanes.get(lane)?.abort();
      const mine = new AbortController();
      lanes.set(lane, mine);
      const signal = input.signal === undefined ? mine.signal : AbortSignal.any([mine.signal, input.signal]);
      try {
        const r = route(input.mode);
        // A pause is asked about once typing has stopped; a request that is replaced in the meantime never reaches the model.
        if (lane === "auto" && (cfg?.debounce_ms ?? 150) > 0) await sleep(cfg?.debounce_ms ?? 150, signal);
        if (signal.aborted) return undefined;
        server ??= connect();
        const { baseUrl } = await server.catch((e: unknown) => {
          server = undefined;
          throw e;
        });
        const format = completionFormat(r.format);
        const sampling = r.entry.sampling_non_thinking === undefined ? undefined : modeSampling(r.entry, false);
        const tokens = format.kind === "fim" ? (cfg?.max_tokens ?? 128) : (cfg?.edit_tokens ?? 512);
        const dialect = entryDialect(models, r.resolved);
        const asCalls = format.kind === "instruct" && format.calls !== undefined;
        const target: SuggestTarget = {
          format,
          call: {
            baseUrl,
            model: r.resolved,
            maxTokens: tokens,
            timeoutMs: cfg?.timeout_ms ?? 30_000,
            fetch: o.fetch,
            ...samplingOptions(sampling),
          },
          asCalls,
          ...(asCalls
            ? {
                provider: {
                  adapter: adapterAt(baseUrl),
                  model: r.resolved,
                  settings: callSettings({ sampling: { thinking: modeSampling(r.entry, true), nonThinking: sampling }, dialect }, false, {
                    editTokens: tokens,
                    thinkBudget: 0,
                  }),
                },
              }
            : {}),
        };
        const made = await suggest({ ...input, signal }, target);
        // An answer to a request that was replaced or stopped while it ran is not wanted, however it came out.
        return signal.aborted ? undefined : made;
      } catch (e) {
        if (signal.aborted) return undefined;
        throw e;
      } finally {
        if (lanes.get(lane) === mine) lanes.delete(lane);
      }
    },
  };
}
