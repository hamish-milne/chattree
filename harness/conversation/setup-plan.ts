/**
 * What an agent-setup change amounts to, decided from the setup and entries as they are: the classification of a change, and
 * the `agent_setup` entry (or entries) to append for a change, a prefix rebuild and a response that names a different model.
 * These are pure functions; `Conversation` folds the setup, calls them under the branch lock and appends what they return.
 */

import {
  applyChange,
  type AgentSetup,
  type Change,
  ChangeNotAllowed,
  type ChangeKind,
  type Classifier,
  type ChatEntry,
  coreClassify,
  DEFAULT_RENDERER,
  hasRequested,
  inToolLoop,
  minimizeChange,
  prefixLags,
  sameSetup,
  servedModelId,
  type SetupChange,
  withDefsOf,
} from "../../transcript/index.ts";
import { ConversationError } from "./conversation-errors.ts";
import type { NewEntry } from "./conversation-types.ts";

/** The setup as folded from the entries, and the entries it was folded from. */
export interface FoldedSetup {
  setup: AgentSetup;
  entries: ChatEntry[];
}

/**
 * The kinds of change that lose the cached prefix anyway. When the prefix is lagging behind the setup, a change of these
 * kinds rewrites it at no extra cost, since the cache is lost either way.
 */
const PREFIX_BREAKING: readonly ChangeKind[] = ["cache_break", "tools_changed", "renderer_changed", "model_changed", "provider_changed"];

/** What a change of setup does: what the harness can tell, plus what the provider adapter's `classify` adds. */
export function classifyChange(classify: Classifier | undefined, from: AgentSetup, to: AgentSetup, midLoop: boolean): Change[] {
  if (from.model === undefined) return []; // an agent's first setup changes nothing
  const ctx = { midLoop };
  return [...coreClassify(from, to, ctx), ...(classify?.(from, to, ctx) ?? [])];
}

/**
 * The entry for changing the agent's setup (see `Conversation.setupChange`), or undefined when nothing changes. Throws
 * `ChangeNotAllowed` for a kind of change not in `allow`.
 */
export function planSetupChange(
  { setup, entries }: FoldedSetup,
  change: SetupChange,
  opts: { allow?: readonly ChangeKind[]; reason?: "user" | "fork" | "subagent"; acknowledges?: readonly string[] },
  classify: Classifier | undefined,
): NewEntry | undefined {
  // An agent's first setup records the renderer explicitly, so what the model is shown never depends on a later
  // default.
  const first = setup.model === undefined && change.model !== undefined && change.renderer === undefined && setup.renderer === undefined;
  const delta = minimizeChange(setup, first ? { ...change, renderer: DEFAULT_RENDERER } : change);
  const acknowledges = (opts.acknowledges ?? []).filter((id) => setup.unacknowledged.some((u) => u.id === id));
  for (const id of opts.acknowledges ?? [])
    if (!acknowledges.includes(id)) throw new ConversationError(`${id} is not an unacknowledged provider change on this branch`);
  if (Object.keys(delta).length === 0 && acknowledges.length === 0) return undefined;
  const next = applyChange(setup, delta);
  // A change to nothing but the instructions and skills is shown to the model where it is made: the cached prefix
  // keeps what it has, so it is classified as if the instructions and skills had not changed.
  const touchesDefs = delta.instructions !== undefined || delta.skills !== undefined || delta.files !== undefined;
  const defsOnly =
    touchesDefs &&
    setup.model !== undefined &&
    delta.model === undefined &&
    delta.tools === undefined &&
    delta.mcp === undefined &&
    delta.renderer === undefined;
  // Before the first request nothing is cached: the change goes straight into the prefix, and costs nothing.
  const appendOnly = defsOnly && hasRequested(entries);
  const seen = defsOnly ? withDefsOf(next, setup) : next;
  const changes = sameSetup(setup, seen) ? [] : classifyChange(classify, setup, seen, inToolLoop(entries));
  const allowed = new Set(opts.allow ?? []);
  const refused = changes.filter((c) => !allowed.has(c.kind));
  if (refused.length > 0) throw new ChangeNotAllowed(refused);
  const used = [...new Set(changes.map((c) => c.kind))];
  // The prefix is rewritten, for free, when the cache is lost anyway; otherwise it is left to lag.
  const breaksCache = changes.some((c) => PREFIX_BREAKING.includes(c.kind));
  const apply = touchesDefs ? (appendOnly ? "append" : "rebuild") : breaksCache && prefixLags(setup) ? "rebuild" : undefined;
  return {
    $tag: "agent_setup",
    reason: opts.reason ?? "user",
    ...(apply === undefined ? {} : { apply }),
    ...delta,
    ...(used.length > 0 ? { allow: used } : {}),
    ...(acknowledges.length > 0 ? { acknowledges } : {}),
  };
}

/** The entry that folds what the model was only told about into the cached prefix (see `Conversation.rebuildPrefix`), or undefined when it already shows everything. */
export function planRebuild(
  { setup, entries }: FoldedSetup,
  opts: { allow?: readonly ChangeKind[] },
  classify: Classifier | undefined,
): NewEntry | undefined {
  if (!prefixLags(setup)) return undefined;
  const changes = [...classifyChange(classify, withDefsOf(setup, setup.prefix), setup, inToolLoop(entries))];
  if (!changes.some((c) => c.kind === "cache_break"))
    changes.push({
      kind: "cache_break",
      message: "the cached prefix is rewritten: the whole conversation is read again at the full input price",
    });
  const allowed = new Set(opts.allow ?? []);
  const refused = changes.filter((c) => !allowed.has(c.kind));
  if (refused.length > 0) throw new ChangeNotAllowed(refused);
  return { $tag: "agent_setup", reason: "user", apply: "rebuild", allow: [...new Set(changes.map((c) => c.kind))] };
}

/**
 * The entries to append for a response: the response itself, preceded by the `agent_setup` entry that records a model the
 * provider reported differently from the setup (see `Conversation.appendResponse`).
 */
export function planResponse(
  { setup, entries }: FoldedSetup,
  response: NewEntry & { $tag: "assistant" },
  observed: { model?: string },
  classify: Classifier | undefined,
): NewEntry[] {
  const served = observed.model ?? response.model;
  const out: NewEntry[] = [];
  const m = setup.model;
  if (m !== undefined && served !== servedModelId(m)) {
    const reason = m.resolved === undefined ? "resolved" : "provider";
    const next = { ...m, resolved: served };
    const to = applyChange(setup, { model: next });
    const changes = reason === "provider" ? [...new Set(classifyChange(classify, setup, to, inToolLoop(entries)).map((c) => c.kind))] : [];
    out.push({ $tag: "agent_setup", reason, model: next, ...(changes.length > 0 ? { changes } : {}) });
  }
  out.push({ ...response, model: served });
  return out;
}
