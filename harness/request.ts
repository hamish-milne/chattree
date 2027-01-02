/**
 * Builds what one request sends, from the transcript and the agent's setup: the context the model is shown, with media
 * converted where the sink needs it, and the cost checks. Used before every request, by the loop and by compaction. The
 * transcript is never changed here; a request that differs from it (a converted file, a note in place of a file) says so
 * in `converted` and `warnings`.
 */
import { createHash } from "node:crypto";
import { NoModelPinned, type Conversation } from "./conversation.ts";
import { buildContext, type ModelContext } from "../transcript/context-builder.ts";
import type { ToolDefinition } from "../transcript/definitions.ts";
import {
  assertDefinitions,
  INSTRUCTIONS_NAME,
  instructionsOf,
  loadDefinitions,
  loadPinned,
  type DefinitionSource,
} from "../transcript/definitions.ts";
import type { ChangeKind } from "../transcript/entries.ts";
import { DEFAULT_RENDERER, findRenderer, type Renderers } from "../transcript/renderer.ts";
import { contextJson, estimateRequest, type Estimate } from "./estimate.ts";
import { computeLedger, type Ledger } from "./ledger.ts";
import { checkLimits, LimitExceeded, type CostWarning } from "./limits.ts";
import { ChangeNotAllowed, pendingAppends, servedModelId, type AgentSetup } from "../transcript/setup.ts";
import { projectDefinitions, toolSchemaLevel } from "./schema-project.ts";
import { fileUpdates, loadInstructionFiles, withFiles } from "./instruction-files.ts";
import { hasSkillTool, skillCatalog, skillUpdates, withCatalog } from "./skills.ts";
import { tableHash } from "../providers/pricing.ts";
import { hostConvertCache, type ConvertCache } from "./convert-cache.ts";
import type { Converter } from "./converter.ts";
import { takesMedia } from "../transcript/media-spec.ts";
import { prepareMedia, type MediaConversion } from "./prepare-media.ts";

export interface PrepareOptions {
  /** The harness's own prompt. Part of the pinned prefix. */
  system: string;
  /** The host's hook for definitions that are pinned `external`, and for detecting drift in all of them. */
  source?: DefinitionSource;
  /** Change kinds the host accepts without asking, for provider-observed changes (see `Conversation.checkRequest`). */
  standing?: readonly ChangeKind[];
  /** Renderers beyond the built-in ones, by id. The setup's `renderer` must be among them or built in. */
  renderers?: Renderers;
  /** Definition drift the host accepts for this request. */
  allowDrift?: readonly ChangeKind[];
  /**
   * Cost checks run when the conversation was opened with providers: the price table must be the one the agent is
   * pinned to (`pricing_changed` otherwise, accepted with `allowDrift` or by `pinPricing()`), and the request must fit
   * the limits in `harness.yml` (`LimitExceeded` otherwise). `false` turns them off.
   */
  cost?: false;
  /**
   * When to ask the provider to count the request's tokens, where its adapter can: `auto` (the default) only when the
   * byte estimate is near a limit, the context window or a long-context threshold, since only then does the exact
   * figure change a decision; `always`; or `never`. A failed count keeps the estimate and adds a `token_count_failed` warning.
   */
  count?: "auto" | "always" | "never";
  /**
   * Converting pictures and sound a model cannot take (harness/prepare-media.ts). `converter` is asked for only when a file needs
   * converting, so a missing setting is an error only then; without it such files become notes to the model. `cache` defaults to
   * a directory in the git directory outside any commit; `false` converts every time.
   */
  media?: { converter?: () => Promise<Converter | undefined>; cache?: ConvertCache | false };
}

const counts = new WeakMap<Conversation, Map<string, number>>();

export interface Prepared {
  setup: AgentSetup;
  context: ModelContext;
  /** The id of the last entry the context was built from (what `context_tip` records). */
  tip?: string;
  /** Present when cost checks ran. */
  estimate?: Estimate;
  ledger?: Ledger;
  /** Things to tell the user before sending: nearing a limit, an unknown price, the context window. */
  warnings: CostWarning[];
  /** Files turned into another format for this model: where the request differs from the transcript. */
  converted?: MediaConversion[];
}

/** The tools as this model is shown them. A tool it cannot be shown is a failure of the loop's own check (`toolConventionProblems`), so it is dropped here only if that was bypassed. */
function projectedTools(convo: Conversation, model: AgentSetup["model"], tools: ToolDefinition[]): ToolDefinition[] {
  return projectDefinitions(tools, toolSchemaLevel(convo, model)).tools;
}

/**
 * Everything a request needs, checked: the setup (refusing if a provider-observed change is unacknowledged),
 * definitions that still match their pins, and the context built for the model the setup names (the dated model
 * once the provider has reported it). Throws `ChangeNotAllowed` for anything the host has not accepted, and
 * `NoModelPinned` if the agent has no model yet. The cost checks (price pin, token count, limits) run last and
 * throw `LimitExceeded` or `ChangeNotAllowed` before anything is sent; they are skipped when `cost` is false or the
 * conversation has no providers.
 */
export async function prepareContext(convo: Conversation, opts: PrepareOptions): Promise<Prepared> {
  const setup = await convo.checkRequest(opts.standing);
  if (setup.model === undefined) throw new NoModelPinned("make a request");
  await assertDefinitions(setup, opts.source, opts.allowDrift);
  const defs = await loadDefinitions(setup, { blobs: convo.store, ...(opts.source === undefined ? {} : { source: opts.source }) });
  const entries = (await convo.readEntries()).flatMap((e) => (e.ok ? [e.value] : []));
  const lastWithId = entries.findLast((e) => "id" in e && typeof e.id === "string" && e.$tag !== "approval");
  const tip = lastWithId !== undefined && "id" in lastWithId ? lastWithId.id : undefined;
  const dec = new TextDecoder();
  // Instructions changed since the prefix was last rebuilt are shown where they were changed, not rewritten into the prefix.
  const instructionUpdates = new Map<string, string>();
  for (const e of pendingAppends(entries)) {
    if (e.instructions !== undefined)
      instructionUpdates.set(
        e.id,
        instructionsOf(
          await loadPinned("instructions", INSTRUCTIONS_NAME, e.instructions, {
            blobs: convo.store,
            ...(opts.source === undefined ? {} : { source: opts.source }),
          }),
        ),
      );
  }
  const renderer = findRenderer(setup.renderer ?? DEFAULT_RENDERER, opts.renderers);
  // The same for instruction files, and the files the prefix shows (in order of path, so the prefix does not depend on when each was added).
  const fileNotes = await fileUpdates(entries, pendingAppends(entries), convo.store);
  const prefixFiles = await loadInstructionFiles(setup.prefix.files, convo.store);
  // The same for skills; the catalog in the prefix lists what the prefix shows, not what is current, and only for a model that has the tool.
  const skillNotes = await skillUpdates(entries, pendingAppends(entries), {
    blobs: convo.store,
    ...(opts.source === undefined ? {} : { source: opts.source }),
  });
  // What the sink takes of pictures, sound and PDFs: it decides whether the model is offered `mm_read`, and what the request's files become.
  const adapterFor = convo.providers.get(setup.model.provider);
  const spec = adapterFor?.mediaSpec === undefined ? undefined : await adapterFor.mediaSpec(setup);
  const toolDefs = spec === undefined || takesMedia(spec) ? defs.tools : defs.tools.filter((t) => t.name !== "mm_read");
  const built = await buildContext(entries, {
    renderer,
    system: opts.system,
    instructions: withCatalog(
      withFiles(renderer, defs.prefixInstructions, prefixFiles),
      hasSkillTool(setup) ? skillCatalog(renderer, defs.prefixSkills) : undefined,
    ),
    instructionUpdates,
    fileUpdates: fileNotes,
    skillUpdates: skillNotes,
    tools: projectedTools(convo, setup.model, toolDefs),
    target: { provider: setup.model.provider, model: servedModelId(setup.model) },
    readBytes: async (r) => {
      const bytes = await convo.store.get(r.sha256);
      if (bytes === undefined) throw new Error(`blob ${r.sha256} is missing`);
      return bytes;
    },
    readText: async (r) => {
      const bytes = await convo.store.get(r.sha256);
      if (bytes === undefined) throw new Error(`blob ${r.sha256} is missing`);
      return dec.decode(bytes);
    },
  });
  // What the model is sent differs from the transcript where a picture or sound had to be converted or could not be shown.
  const cache =
    opts.media?.cache === false
      ? undefined
      : (opts.media?.cache ?? hostConvertCache(convo.host, convo.host.path.join(await convo.git.commonDir(), "chattree", "convert")));
  const prepared =
    spec === undefined
      ? { context: built, converted: [] as MediaConversion[], warnings: [] as CostWarning[] }
      : await prepareMedia(built, {
          spec,
          ...(opts.media?.converter === undefined ? {} : { converter: opts.media.converter }),
          ...(cache === undefined ? {} : { cache }),
        });
  const context = prepared.context;
  const mediaOut = { ...(prepared.converted.length === 0 ? {} : { converted: prepared.converted }) };
  if (opts.cost === false || convo.providers.size === 0)
    return { setup, context, ...(tip === undefined ? {} : { tip }), warnings: prepared.warnings, ...mediaOut };

  // Prices: the agent's pin must be the provider's current table, or the host must have said it accepts the difference.
  const model = setup.model;
  const current = convo.priceTable(model.provider);
  if (current !== undefined) {
    const pinned = setup.pricing?.table;
    if (pinned !== tableHash(current) && !(opts.allowDrift ?? []).includes("pricing_changed")) {
      throw new ChangeNotAllowed([
        {
          kind: "pricing_changed",
          message:
            pinned === undefined
              ? "no price table is pinned for this agent; pin the current one with pinPricing()"
              : "the provider's price table is not the one this agent is pinned to; pin the new one with pinPricing()",
        },
      ]);
    }
  }
  const resolver = convo.priceResolver();
  const pinnedTable = setup.pricing === undefined ? undefined : await resolver.table(setup.pricing.table);
  const config = await convo.readConfig();
  const limits = config?.ok === true ? config.value.limits : {};
  const modelRef = { id: servedModelId(model), settings: model.settings };
  const table = pinnedTable ?? current;
  const info = convo.modelInfo(model.provider, servedModelId(model));
  let estimate = estimateRequest(context, modelRef, table, info);
  const ledger = await computeLedger(entries, resolver);
  let checked = checkLimits({ limits, ledger, estimate });
  const adapter = convo.providers.get(model.provider);
  const mode = opts.count ?? "auto";
  const near = (n: number | undefined): boolean => n !== undefined && estimate.inputTokens >= n * 0.6;
  const matters =
    checked.violations.length > 0 ||
    checked.warnings.some((w) => w.kind === "near_limit" || w.kind === "context_window" || w.kind === "long_context") ||
    near(estimate.contextWindow) ||
    near(estimate.longContextAt);
  let countFailed: CostWarning | undefined;
  if (adapter?.countTokens !== undefined && mode !== "never" && (mode === "always" || matters)) {
    const key = createHash("sha256")
      .update(contextJson([model.provider, modelRef.id, context]))
      .digest("hex");
    const tokenCache = counts.get(convo) ?? new Map<string, number>();
    counts.set(convo, tokenCache);
    try {
      let n = tokenCache.get(key);
      if (n === undefined) {
        n = await adapter.countTokens({ context, setup, signal: AbortSignal.timeout(15_000) });
        tokenCache.set(key, n);
      }
      estimate = estimateRequest(context, modelRef, table, info, n);
      checked = checkLimits({ limits, ledger, estimate });
    } catch (e) {
      countFailed = {
        kind: "token_count_failed",
        message: `could not count the request's tokens (${e instanceof Error ? e.message : String(e)}); using the size estimate, which errs high`,
      };
    }
  }
  const { violations } = checked;
  const warnings = [...prepared.warnings, ...(countFailed === undefined ? checked.warnings : [...checked.warnings, countFailed])];
  if (violations.length > 0) throw new LimitExceeded(violations);
  return { setup, context, ...(tip === undefined ? {} : { tip }), estimate, ledger, warnings, ...mediaOut };
}
