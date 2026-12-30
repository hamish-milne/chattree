import { defaultRegistry, localModelsDefinition, type AdapterRegistry, type LocalModelsRuntime } from "../providers/index.ts";
import { builtinDialects, dialectForModel } from "../providers/dialects/index.ts";
import { catalog, resolveName } from "../localmodels/catalog.ts";
import { dialectChoice, modelSource, type ModelEntry } from "../localmodels/config.ts";
import { ensureDaemon, launchDetached } from "../localmodels/client.ts";
import { dataDir } from "../localmodels/plan.ts";
import { resolveSampling, type ResolvedSampling } from "../localmodels/sampling.ts";
import type { AppEnv } from "./env.ts";

/**
 * Adapts the CLI's settings and machine to the provider layer. The local-models provider gets its catalog from the
 * settings file and its address from the local model host, which this module starts on demand.
 */

/**
 * The dialect of ours a model is talked to with, or undefined for the server's own chat template. What the entry's `dialect` says; not said,
 * it is found from the name: the entry's, then the Hugging Face repository's, then the file's.
 */
export function effectiveDialect(name: string, m: ModelEntry): string | undefined {
  const choice = dialectChoice(m);
  if (choice.kind === "dialect") return choice.id;
  if (choice.kind !== "auto") return undefined;
  const src = modelSource(m);
  const from = [
    name,
    ...(src === undefined || src.kind === "url" ? [] : [src.repo]),
    ...(src?.kind === "hf" || src?.kind === "url" ? [src.file] : []),
  ];
  for (const n of from) {
    const found = dialectForModel(n);
    if (found !== undefined && builtinDialects().some((d) => d.id === found)) return found;
  }
  return undefined;
}

/** How the settings say a model is talked to (its dialect and the dialect's options), by its name or alias; undefined for the server's own template. */
export function entryDialect(
  config: Parameters<typeof catalog>[0] | undefined,
  id: string,
): { dialect: string; options?: Record<string, unknown> } | undefined {
  const name = config === undefined ? id : resolveName(config, id);
  const m = config?.models[name];
  const dialect = m === undefined ? undefined : effectiveDialect(name, m);
  return m === undefined || dialect === undefined
    ? undefined
    : { dialect, ...(m.dialect_options === undefined ? {} : { options: m.dialect_options }) };
}

/** The local models as a provider sees them: the catalog from the settings, the address from the running host. */
export function localRuntime(io: Pick<AppEnv, "host" | "env" | "settings">): LocalModelsRuntime {
  // Read at each call, not once: an editor loads the settings after it starts and again when the file changes.
  const configNow = () => io.settings?.local_models;
  return {
    catalog: () => {
      const config = configNow();
      return config === undefined ? {} : catalog(config);
    },
    resolve: (id) => {
      const config = configNow();
      return config === undefined ? id : resolveName(config, id);
    },
    dialectOf: (id) => entryDialect(configNow(), id),
    async connect(signal) {
      const config = configNow();
      if (config === undefined)
        throw new Error("the settings file has no local_models section, so there are no local models (`chattree settings edit`)");
      const data = dataDir(io.host, io.env, io.settings?.data_dir);
      if (data === undefined) throw new Error("there is no data directory on this machine (set data_dir in the settings file)");
      const deadline = Date.now() + 60_000;
      for (;;) {
        // A host that is not running (stopped, or gone because its code changed) is started: asking for a model is asking for it to be there.
        // Nothing is installed or downloaded without the user's yes, so a first start still has to be `chattree models start`.
        const client = await ensureDaemon({ data, launch: () => launchDetached(data, io.env) });
        let status = await client.status();
        if (status.state.phase === "idle" || status.state.phase === "stopped") status = await client.start({ yes: false });
        // A settings file that cannot be used is an error for every consumer, not something to find in `status`.
        if (status.settingsError !== undefined)
          throw new Error(
            `the local model host is not using the current settings: ${status.settingsError} (fix the settings file; \`chattree models status\` shows more)`,
          );
        const st = status.state;
        if (st.phase === "ready" && st.baseUrl !== undefined) {
          if (st.error !== undefined) throw new Error(`the local model host could not apply the current settings: ${st.error}`);
          return { baseUrl: st.baseUrl, ids: st.ids };
        }
        // A host that is restarting is given a moment; anything else is for the user to look at.
        if (!["restarting", "starting"].includes(st.phase) || Date.now() > deadline || signal?.aborted === true) {
          throw new Error(
            `the local model host is ${st.phase}${st.error === undefined ? "" : `: ${st.error}`}; \`chattree models status\` shows more, \`chattree models start\` starts it`,
          );
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    },
  };
}

/** The adapters that ship with chattree, and `local-models`, which needs this machine's settings and host. */
export function providerRegistry(io: Pick<AppEnv, "host" | "env" | "settings">): AdapterRegistry {
  return defaultRegistry().register(localModelsDefinition(localRuntime(io)));
}

/** The registry as the settings form sees it: every adapter's schema, with `local-models` that has no settings or host behind it. */
export function schemaRegistry(): AdapterRegistry {
  const none = (): never => {
    throw new Error("a registry for its schema cannot run models");
  };
  return defaultRegistry().register(localModelsDefinition({ connect: none, catalog: () => ({}), resolve: (id) => id }));
}

/**
 * The sampling for one of the settings' models, looking through the model's own metadata when the settings have none.
 * Never throws: a model not in the settings, or metadata that cannot be read, comes back as notes in the result.
 */
export async function lookupSampling(
  io: Pick<AppEnv, "env" | "settings">,
  name: string,
  o: { fetch?: typeof fetch | undefined; hfBase?: string | undefined; localFile?: string | undefined } = {},
): Promise<ResolvedSampling> {
  const config = io.settings?.local_models;
  const entry = config?.models[resolveName(config, name)];
  if (config === undefined || entry === undefined)
    return { values: {}, source: undefined, detail: undefined, notes: [`${name} is not in local_models`] };
  const tokenVar = config.hf_token_env;
  const token = tokenVar === undefined ? undefined : io.env[tokenVar];
  // An empty variable counts as no token. The lookup is bounded, so an unreachable model host cannot stall the command.
  return resolveSampling(entry, {
    fetch: o.fetch,
    hfBase: o.hfBase,
    localFile: o.localFile,
    token: token === "" ? undefined : token,
    signal: AbortSignal.timeout(15_000),
  });
}
