/**
 * From settings to what the host has to do: the files to have, the preset file and the arguments that start llama-server in router mode.
 * Pure and deterministic, so the same settings always give the same preset, which is how the host knows whether a change needs a restart.
 */
import { createHash } from "node:crypto";
import type { Host } from "../src/host.ts";
import {
  dialectChoice,
  hfUrl,
  isDraftType,
  modelSource,
  type LocalModels,
  type ModelEntry,
  type ModelSource,
  type Sampling,
  type Sidecar,
  type Speculative,
} from "./config.ts";
import { typedKeys } from "./typed.ts";

type PathApi = Pick<Host["path"], "join">;

/** Where the data is kept: settings, then `CHATTREE_DATA`, then the user's data directory. */
export function dataDir(
  host: Pick<Host, "platform" | "path">,
  env: Readonly<Record<string, string | undefined>>,
  configured: string | undefined,
): string | undefined {
  if (configured !== undefined) return host.path.resolve(configured);
  const set = env["CHATTREE_DATA"];
  if (set !== undefined && set !== "") return host.path.resolve(set);
  const home = env["HOME"] === undefined || env["HOME"] === "" ? undefined : env["HOME"];
  const base =
    host.platform === "windows"
      ? env["LOCALAPPDATA"]
      : (env["XDG_DATA_HOME"] ?? (home === undefined ? undefined : host.path.join(home, ".local", "share")));
  return base === undefined || base === "" ? undefined : host.path.join(base, "chattree");
}

/**
 * What is asked of Hugging Face to find a file: the quantisation of a model, or (with `pick`) the projector or draft model of a repository.
 */
export interface Resolve {
  repo: string;
  revision: string;
  quant: string | undefined;
  pick?: "mmproj" | "draft";
}
/** The key a resolution is remembered by in the lock. */
export const resolveKey = (r: Resolve): string => `${r.repo}@${r.revision}:${r.quant ?? ""}${r.pick === undefined ? "" : `#${r.pick}`}`;

export interface Download {
  /** The model's name in the settings. */
  model: string;
  role: "model" | "mmproj" | "draft";
  /** The address to fetch from; undefined while a Hugging Face quantisation has still to be resolved to a file. */
  url: string | undefined;
  file: string | undefined;
  sha256: string | undefined;
  /** The size, when it is known beforehand. */
  size?: number | undefined;
  /** The directory all files are kept in (`filesDir`). */
  dir: string;
  /** Where it is kept once downloaded. Undefined with `file`. */
  dest: string | undefined;
  /** What the downloader must ask Hugging Face before it can fetch: the repository and quantisation to find the file of. */
  resolve?: Resolve;
}

export interface PlanIssue {
  model: string;
  message: string;
}

/**
 * Where every downloaded file is kept: `files/<16 hex digits of the SHA-256 of its address>/<file name>`, so models that name the same file
 * share it.
 */
export const filesDir = (path: PathApi, data: string): string => path.join(data, "files");
export const sourceHash = (url: string): string => createHash("sha256").update(url).digest("hex").slice(0, 16);
export const fileDest = (path: PathApi, data: string, url: string, file: string): string =>
  path.join(filesDir(path, data), sourceHash(url), file);
/** The directory the files of a model were kept in before they were shared (`models/<name>/`); only read, to bring them across. */
export const legacyDir = (path: PathApi, data: string, model: string): string => path.join(data, "models", model);

/** The models of the settings, in name order. */
export const modelsByName = (config: LocalModels): [string, ModelEntry][] =>
  Object.entries(config.models).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

const baseName = (file: string): string => file.split("/").at(-1) ?? file;

/**
 * The files the settings call for, in model order. A model that cannot be fetched (a URL that is not a GGUF file) is an issue, not a
 * download.
 */
export function downloadList(config: LocalModels, path: PathApi, data: string): { downloads: Download[]; issues: PlanIssue[] } {
  const downloads: Download[] = [];
  const issues: PlanIssue[] = [];
  for (const [model, m] of modelsByName(config)) {
    const dir = filesDir(path, data);
    const source = modelSource(m);
    if (source === undefined) {
      issues.push({ model, message: "the url does not end in a .gguf file name; use hf, or a url that names the file" });
      continue;
    }
    if (source.kind === "hf-quant") {
      downloads.push({
        model,
        role: "model",
        url: undefined,
        file: undefined,
        sha256: m.sha256,
        dir,
        dest: undefined,
        resolve: { repo: source.repo, revision: source.revision, quant: source.quant },
      });
    } else {
      const url = source.kind === "url" ? source.url : hfUrl(source.repo, source.revision, source.file);
      downloads.push({
        model,
        role: "model",
        url,
        file: source.file,
        sha256: m.sha256,
        dir,
        dest: fileDest(path, data, url, baseName(source.file)),
      });
    }
    for (const [role, spec] of [
      ["mmproj", m.mmproj],
      ["draft", m.speculative !== undefined && isDraftType(m.speculative.type) ? m.speculative.draft : undefined],
    ] as const) {
      if (spec !== undefined) downloads.push(sidecarDownload(model, role, spec, source, dir, path, data));
    }
  }
  return { downloads, issues };
}

/** The download of a file that goes with a model (`Sidecar`): fetched from where the settings say, or looked for in a repository. */
function sidecarDownload(
  model: string,
  role: "mmproj" | "draft",
  spec: Sidecar,
  source: ModelSource,
  dir: string,
  path: PathApi,
  data: string,
): Download {
  const direct = (url: string, file: string, sha256: string | undefined): Download => ({
    model,
    role,
    url,
    file,
    sha256,
    dir,
    dest: fileDest(path, data, url, baseName(file)),
  });
  const lookup = (resolve: Resolve, sha256: string | undefined): Download => ({
    model,
    role,
    url: undefined,
    file: undefined,
    sha256,
    dir,
    dest: undefined,
    resolve,
  });
  const own = source.kind === "url" ? undefined : { repo: source.repo, revision: source.revision };
  /** The model's own repository, for a file looked for there; the settings are checked to give one wherever it is asked for. */
  const ownRepo = (): { repo: string; revision: string } => {
    if (own === undefined) throw new Error(`the ${role} of ${model} is looked for in the model's repository, but the model is a url`);
    return own;
  };
  if (spec === "auto") return lookup({ ...ownRepo(), quant: undefined, pick: role }, undefined);
  if (spec.url !== undefined)
    return direct(
      spec.url,
      decodeURIComponent(
        new URL(spec.url).pathname
          .split("/")
          .filter((s) => s !== "")
          .at(-1) ?? "",
      ),
      spec.sha256,
    );
  if (spec.hf === undefined) {
    const o = ownRepo();
    if (spec.file === undefined) throw new Error(`the ${role} of ${model} names neither a url, a repository nor a file`);
    return direct(hfUrl(o.repo, o.revision, spec.file), spec.file, spec.sha256);
  }
  const at = spec.hf.indexOf(":");
  const repo = at < 0 ? spec.hf : spec.hf.slice(0, at);
  const revision = spec.revision ?? (own?.repo === repo ? own.revision : "main");
  if (spec.file !== undefined) return direct(hfUrl(repo, revision, spec.file), spec.file, spec.sha256);
  return lookup({ repo, revision, quant: at < 0 ? undefined : spec.hf.slice(at + 1), pick: role }, spec.sha256);
}

// ---- the preset file -------------------------------------------------------------------------------------------

const SAMPLING_KEYS: Readonly<Record<keyof Sampling, string>> = {
  temperature: "temp",
  top_p: "top-p",
  top_k: "top-k",
  min_p: "min-p",
  repeat_penalty: "repeat-penalty",
  presence_penalty: "presence-penalty",
  frequency_penalty: "frequency-penalty",
};

const PARAM_KEYS = {
  ctx_size: "ctx-size",
  n_gpu_layers: "n-gpu-layers",
  flash_attn: "flash-attn",
  threads: "threads",
  parallel: "parallel",
  cache_type_k: "cache-type-k",
  cache_type_v: "cache-type-v",
  sleep_idle_seconds: "sleep-idle-seconds",
} as const;

/**
 * llama-server names the n-gram options for each type (builds from about b9000 on; the unsuffixed `--spec-ngram-size-n` and
 * `--draft-max` were removed): `draft_max` and `draft_min` are the draft's own length for the map types, and for ngram-mod the
 * `n-max` and `n-min` of its own options, whose `n-match` is the length of the n-gram looked up.
 */
function specLines(sp: Speculative): [string, number | string][] {
  const out: [string, number | string][] = [["spec-type", sp.type]];
  const add = (flag: string, v: number | undefined): void => void (v === undefined ? undefined : out.push([flag, v]));
  if (sp.type === "ngram-mod") {
    add("spec-ngram-mod-n-match", sp.ngram_n);
    add("spec-ngram-mod-n-min", sp.draft_min);
    add("spec-ngram-mod-n-max", sp.draft_max);
  } else {
    add("spec-draft-n-max", sp.draft_max);
    add("spec-draft-n-min", sp.draft_min);
    add("spec-draft-p-min", sp.p_min);
    if (sp.type === "ngram-simple" || sp.type === "ngram-map-k" || sp.type === "ngram-map-k4v") {
      add(`spec-${sp.type}-size-n`, sp.ngram_n);
      add(`spec-${sp.type}-size-m`, sp.ngram_m);
      add(`spec-${sp.type}-min-hits`, sp.min_hits);
    }
  }
  return out;
}

type Params = Partial<Record<keyof typeof PARAM_KEYS, string | number | boolean | undefined>> & {
  speculative?: Speculative | undefined;
} & {
  options?: Record<string, string | number | boolean> | undefined;
};

function paramLines(p: Params): [string, string | number | boolean][] {
  const out: [string, string | number | boolean][] = [];
  for (const k of typedKeys(PARAM_KEYS)) {
    const v = p[k];
    if (v !== undefined) out.push([PARAM_KEYS[k], v]);
  }
  if (p.speculative !== undefined) out.push(...specLines(p.speculative));
  const options = p.options ?? {};
  for (const k of Object.keys(options).sort()) {
    const v = options[k];
    if (v !== undefined) out.push([k, v]);
  }
  return out;
}

export interface ModelFiles {
  /** The model file's path. */
  file: string;
  mmproj?: string;
  /** The draft model's path. */
  draft?: string;
  /** The chat template file, as a path. */
  template?: string;
}

/** One preset value. A line break would end the key early, so it is refused rather than written. */
const ini = (v: string | number | boolean): string => {
  const s = String(v);
  if (/[\r\n]/.test(s)) throw new Error("a preset value cannot contain a line break");
  return s;
};

/**
 * The router's preset file. `version = 1`, `[*]` for what every model shares, then one section per model by name. Sampling goes in as
 * the server's defaults for that model; the agent setup pins them again per call. A model's aliases are not written: the provider
 * resolves them before it asks the server.
 */
export function presetIni(config: LocalModels, files: Readonly<Record<string, ModelFiles>>): string {
  const lines: string[] = ["version = 1", ""];
  const shared = paramLines(config.defaults);
  lines.push("[*]");
  for (const [k, v] of shared) lines.push(`${k} = ${ini(v)}`);
  for (const [model, m] of modelsByName(config)) {
    const f = files[model];
    if (f === undefined) continue;
    lines.push("", `[${model}]`, `model = ${ini(f.file)}`);
    if (f.mmproj !== undefined) lines.push(`mmproj = ${ini(f.mmproj)}`);
    if (f.draft !== undefined) lines.push(`model-draft = ${ini(f.draft)}`);
    if (f.template !== undefined) lines.push(`chat-template-file = ${ini(f.template)}`);
    // The server's own engine is asked for when the entry says so: with `jinja` or a template file. A dialect of ours does not use it.
    const choice = dialectChoice(m);
    if (choice.kind === "jinja" || choice.kind === "template") lines.push("jinja = true");
    for (const [k, v] of paramLines(m)) lines.push(`${k} = ${ini(v)}`);
    const s = m.sampling ?? {};
    for (const k of typedKeys(SAMPLING_KEYS)) if (s[k] !== undefined) lines.push(`${SAMPLING_KEYS[k]} = ${ini(s[k])}`);
    if (m.load_on_startup !== undefined) lines.push(`load-on-startup = ${ini(m.load_on_startup)}`);
    if (m.embeddings === true) lines.push("embeddings = true");
  }
  return `${lines.join("\n")}\n`;
}

/** The arguments that start llama-server in router mode. `port` is the number the host settled on when the setting is `auto`. */
export function routerArgs(config: LocalModels, presetPath: string, port: number): string[] {
  const s = config.server;
  const args = ["--models-preset", presetPath, "--host", s.host, "--port", String(port), "--models-max", String(s.models_max)];
  if (!s.webui) args.push("--no-webui");
  return [...args, ...s.args];
}

/** A command as one line a shell would read back to the same arguments: those with anything but plain characters are in single quotes. */
export const commandLine = (binary: string, args: readonly string[]): string =>
  [binary, ...args].map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`)).join(" ");
