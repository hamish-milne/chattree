import { Type, type StaticDecode } from "typebox";
import { parseConfig } from "../src/config.ts";
import type { Host } from "../src/host.ts";
import { localModelsSchema } from "../localmodels/config.ts";
import { strictObject } from "../src/validate.ts";
import { AppError } from "./errors.ts";

/**
 * The user-level settings file: things that belong to the person and the machine, not to a thread, so they are not in
 * `harness.yml`. Read once at startup; a file that does not parse is an error, never silently ignored.
 */
const opt = Type.Optional;
const nonEmpty = Type.String({ minLength: 1 });
export const settingsSchema = strictObject({
  /** The editor command (it may carry arguments, "code -w"). Before `$VISUAL` and `$EDITOR`. */
  editor: opt(nonEmpty),
  /** Windows: where `run` gets cat, ls, grep and the rest. `auto` (the default) uses the busybox.exe that is there or fetches the pinned release, `off` never fetches, anything else is the path of a busybox.exe. */
  busybox: opt(nonEmpty),
  /**
   * Where ffmpeg comes from, which converts pictures and sound into a form a model takes. `auto`: the one that
   * is there (CHATTREE_FFMPEG, the PATH), else on Windows the pinned build is fetched; a path: that program; `false`: never convert. There is no
   * default: a conversion that is needed while this is not set is an error, since what was meant is not known. `chattree init` makes the file with `auto`.
   */
  ffmpeg: opt(Type.Union([Type.Literal(false), nonEmpty])),
  /** Where downloaded programs and models are kept. Default: the user data directory (`$XDG_DATA_HOME/chattree`, `%LOCALAPPDATA%\\chattree`). */
  data_dir: opt(nonEmpty),
  /** The models chattree downloads and runs itself, through its local model host. */
  local_models: opt(localModelsSchema),
  /**
   * Code completion in the editor (autocomplete and next edit): which of the `local_models` answers. `auto` is for the pause in typing and
   * `explicit` for what the person asked for (a completion, a next edit, a rewrite; not said: the same as `auto`). How each model is talked to
   * is its `completion` block (a format for each of the two, and whether it may think). Not said: no completions.
   */
  completions: opt(
    strictObject({
      auto: nonEmpty,
      explicit: opt(nonEmpty),
      /** Tokens a fill-in answer may be (default 128) and the other kinds' (default 512). */
      max_tokens: opt(Type.Integer({ minimum: 1 })),
      edit_tokens: opt(Type.Integer({ minimum: 1 })),
      /** How long typing must stop before a pause is asked about, in ms (default 150), and how long a request may take (default 30,000). */
      debounce_ms: opt(Type.Integer({ minimum: 0 })),
      timeout_ms: opt(Type.Integer({ minimum: 1 })),
    }),
  ),
  /** What new sessions show; `/display` changes it for one session. */
  display: opt(
    strictObject({
      thinking: opt(Type.Enum(["on", "brief", "off"])),
      tools: opt(Type.Enum(["full", "brief", "off"])),
    }),
  ),
});

export type Settings = StaticDecode<typeof settingsSchema>;

/** Where the file is: `CHATTREE_SETTINGS`, else `chattree/settings.yml` under the user's config directory. Undefined when there is no way to tell. */
export function settingsPath(host: Host, env: Readonly<Record<string, string | undefined>>): string | undefined {
  const set = env["CHATTREE_SETTINGS"];
  if (set !== undefined && set !== "") return host.path.resolve(set);
  const base =
    host.platform === "windows"
      ? env["APPDATA"]
      : (env["XDG_CONFIG_HOME"] ?? (env["HOME"] === undefined || env["HOME"] === "" ? undefined : host.path.join(env["HOME"], ".config")));
  return base === undefined || base === "" ? undefined : host.path.join(base, "chattree", "settings.yml");
}

/** What reading the settings file needs of the machine: the host and the environment variables. */
export interface SettingsEnv {
  host: Host;
  env: Record<string, string | undefined>;
}

/** The settings; empty when there is no file. A file that cannot be read or does not match the schema is an AppError naming it. */
export async function loadSettings(io: SettingsEnv): Promise<Settings> {
  const path = settingsPath(io.host, io.env);
  if (path === undefined) return {};
  const bytes = await io.host.fs.read(path).catch(() => undefined);
  if (bytes === undefined) return {};
  const parsed = await parseConfig(new TextDecoder().decode(bytes), settingsSchema);
  if (!parsed.ok) {
    throw new AppError(
      `${path} is not valid:\n${parsed.issues.map((i) => `  ${i.path === "" ? "" : `${i.path}: `}${i.message}`).join("\n")}`,
      "fix it with `chattree settings edit`, or move it away",
    );
  }
  return parsed.value;
}

/**
 * The settings file a new machine starts with, for the platform: the keys that have no good default are set (`ffmpeg: auto`; on Windows also
 * `busybox: auto`, which is what a missing key means there anyway), the rest are shown commented out.
 */
export function settingsTemplate(platform: "windows" | "posix" | undefined): string {
  const windows = platform === "windows";
  return `# chattree settings (user level; thread settings are in harness.yml)
# editor: code -w
${windows ? "busybox: auto          # auto | off | path to busybox.exe: where run gets cat, ls, grep and the rest" : "# (busybox is for Windows only)"}
ffmpeg: auto           # auto | false | path to ffmpeg: converts pictures and sound a model cannot take; false never converts
# data_dir: ~/.local/share/chattree
# local_models:             # see docs/guide/local-models.md
#   llama_cpp: { tag: b12110, backend: auto }
#   models:
#     qwen: { hf: "Qwen/Qwen3-8B-GGUF:Q4_K_M", ctx_size: 16384 }
# completions:              # code completion in the editor; see "Code completion setups" in docs/guide/local-models.md
#   auto: qwen              # the model for a pause in typing (the model's completion.format says how it is asked)
#   explicit: qwen          # for a completion, next edit or rewrite the person asked for; not said: the same
# display:
#   thinking: brief    # on | brief | off
#   tools: brief       # full | brief | off
`;
}

/** The editor command: settings, then \`$VISUAL\`, then \`$EDITOR\`; undefined leaves the choice of a default to the host. */
export const editorFor = (io: Pick<SettingsEnv, "env"> & { settings?: Settings | undefined }): string | undefined =>
  io.settings?.editor ?? io.env["VISUAL"] ?? io.env["EDITOR"];

/** The file, created with a commented template when it is not there yet; the path to open. */
export async function ensureSettingsFile(io: SettingsEnv): Promise<string> {
  const path = settingsPath(io.host, io.env);
  if (path === undefined) throw new AppError("there is no settings location on this machine", "set CHATTREE_SETTINGS to a file path");
  if ((await io.host.fs.stat(path)) === undefined)
    await io.host.fs.writeAtomic(path, new TextEncoder().encode(settingsTemplate(io.host.platform)));
  return path;
}

/**
 * `chattree init`'s part: when there is no settings file, make one from the template for this platform; a file that is there is left
 * alone, whatever it says. Returns the path when it was made; undefined when there was a file or there is no place for one.
 */
export async function initSettingsFile(io: SettingsEnv): Promise<string | undefined> {
  const path = settingsPath(io.host, io.env);
  if (path === undefined || (await io.host.fs.stat(path)) !== undefined) return undefined;
  await io.host.fs.writeAtomic(path, new TextEncoder().encode(settingsTemplate(io.host.platform)));
  return path;
}
