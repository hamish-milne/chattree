/**
 * Command-line entry: parses the arguments and runs one verb. Verbs that do not need a thread (`init`, `settings`,
 * `models`, `run`, `chat`) are handled here. Every other verb is turned into a slash-command line and sent through the
 * same `Engine` a session uses, so a verb and its in-session command share one implementation and one set of rules.
 */
import { AppError } from "../app/errors.ts";
import { parseArgs } from "node:util";
import { describeSettings } from "./commands/settings.ts";
import { editorFor, ensureSettingsFile, loadSettings } from "../app/settings.ts";
import { runInit } from "../app/init.ts";
import { runModels } from "./models.ts";
import { CliError, type Io } from "./io.ts";
import { Engine } from "./engine.ts";
import { defaultCommands } from "./commands/index.ts";
import { parseThinking, parseToolView, PlainRenderer } from "./output.ts";
import { findProject, openThread } from "../app/project.ts";
import { SessionStore } from "./session.ts";
import { runChat } from "./chat.ts";
import { runRunner } from "./run.ts";
import { Registry } from "./registry.ts";

const OPTIONS = {
  C: { type: "string", short: "C" },
  thread: { type: "string", short: "t" },
  plain: { type: "boolean" },
  session: { type: "string" },
  "new-session": { type: "boolean" },
  yes: { type: "boolean", short: "y" },
  help: { type: "boolean", short: "h" },
  thinking: { type: "string" },
  tools: { type: "string" },
  attach: { type: "string", multiple: true },
  mime: { type: "string" },
  provider: { type: "string" },
  "base-url": { type: "string" },
  model: { type: "string" },
  "max-output": { type: "string" },
  "key-env": { type: "string" },
  name: { type: "string" },
  adopt: { type: "boolean" },
  force: { type: "boolean" },
  once: { type: "boolean" },
  follow: { type: "boolean", short: "f" },
  lines: { type: "string", short: "n" },
} as const;

const HELP = `chattree: conversations with models, kept in git

usage: chattree [-C dir] [-t thread] <verb> [arguments]

  init [dir]         start a conversation (--provider anthropic|openai|compatible, --model, --base-url,
                     --key-env, --name <first thread>, --adopt for an existing repository, --force for a nested one)
  chat [thread]      the interactive session (--session <id> resumes one, --new-session starts another;
                     --plain reads lines from standard input: for scripts)
  run                run every thread that can go on without a person (subagents, forks, answered questions), until
                     stopped (--once: do what can be done now and leave; status 3 means questions are waiting)
  say <text>         send a message and print the reply ("-" reads standard input; --attach <file> may repeat)
  settings [edit]    show the user settings file, or open it in the editor
  models <verb>      the local model host (settings: local_models): start, restart, stop, status, list, info, pull, rm, prune, logs, update

Any session command works as a verb too (chattree status, chattree history 20, chattree threads archived,
chattree usage, chattree verify ...). Inside a session they are /status, /history 20, and so on; /help lists them.

options: -C <dir> run as if started there    -t <thread> the thread to use (default: the working tree's branch)
         -y answer yes to questions          --plain no styling or spinner    --thinking on|brief|off  --tools full|brief|off
`;

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Run the CLI. Resolves to the exit status: 0 done, 1 something failed, 2 it was used wrongly. */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], allowPositionals: true, options: OPTIONS });
  } catch (e) {
    io.err(`error: ${e instanceof Error ? e.message : String(e)}\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [verb, ...args] = positionals;
  if (values.help === true || verb === undefined || verb === "help") {
    io.out(HELP);
    return verb === undefined && values.help !== true ? 2 : 0;
  }
  const start = values.C === undefined ? io.cwd : (await import("node:path")).resolve(io.cwd, values.C);
  const where: Io = { ...io, cwd: start };
  try {
    if (verb === "init") {
      const r = await runInit(where, {
        dir: args[0],
        provider: values.provider,
        baseUrl: values["base-url"],
        model: values.model,
        ...(values["max-output"] === undefined ? {} : { maxOutput: Number(values["max-output"]) }),
        keyEnv: values["key-env"],
        branch: values.name,
        adopt: values.adopt,
        force: values.force,
        yes: values.yes,
      });
      io.out(
        `started a conversation in ${r.root}\n  thread: ${r.branch}\n  model:  ${r.provider}/${r.model}${r.pinned ? "  (prices pinned)" : ""}\n`,
      );
      for (const n of r.notes) io.err(`note: ${n}\n`);
      io.out(`next: cd ${r.root} && chattree chat\n`);
      return 0;
    }
    // The settings file is read once, here. `settings` is handled before that, so that a broken file can still be shown and edited.
    if (verb === "settings") {
      if (args.length === 0)
        return (where.out(`${describeSettings({ host: where.host, env: where.env, settings: await loadSettings(where) })}\n`), 0);
      if (args[0] === "edit" && args.length === 1 && where.edit !== undefined)
        return (await where.edit(await ensureSettingsFile(where), editorFor(where))) ? 0 : 1;
      throw new CliError("usage: chattree settings [edit]", "edit needs a terminal");
    }
    where.settings = await loadSettings(where);
    if (verb === "models") {
      return await runModels(where, args, {
        yes: values.yes === true,
        force: values.force === true,
        follow: values.follow === true,
        ...(values.lines === undefined ? {} : { lines: Number(values.lines) }),
      });
    }
    const registry = new Registry(defaultCommands());
    if (verb === "run") return await runRunner(where, start, { thread: values.thread ?? args[0], once: values.once === true });
    if (verb === "chat") {
      if (values.thinking !== undefined && parseThinking(values.thinking) === undefined)
        throw new CliError(`--thinking takes on, brief or off, not ${values.thinking}`);
      if (values.tools !== undefined && parseToolView(values.tools) === undefined)
        throw new CliError(`--tools takes full, brief or off, not ${values.tools}`);
      return await runChat(where, start, {
        thread: values.thread ?? args[0],
        session: values.session,
        newSession: values["new-session"] === true,
        plain: values.plain === true,
        thinking: parseThinking(values.thinking),
        tools: parseToolView(values.tools),
        yes: values.yes === true,
      });
    }
    if (registry.find(verb) === undefined) {
      io.err(`error: ${verb} is not a verb\n${HELP}`);
      return 2;
    }
    // Only verbs that call a model need providers configured; the others must still work without them.
    const needsProviders = ["say", "retry", "continue"].includes(verb);
    const project = await findProject(where, start);
    const opened = await openThread(where, project, values.thread, { providers: needsProviders ? "required" : "optional" });
    const sessions = await SessionStore.open(where, project.git);
    // `chattree trust` asks, as the session command does; every other verb answers its questions with -y or no.
    const ask = verb === "trust" ? where.ask?.bind(where) : undefined;
    const confirm = async (q: string): Promise<boolean> =>
      values.yes === true || (ask !== undefined && /^y(es)?$/i.test(await ask(q, "n")));
    const engine = new Engine({ io: where, commands: defaultCommands(), project, opened, sessions, confirm });
    if (values.thinking !== undefined) {
      const thinking = parseThinking(values.thinking);
      if (thinking === undefined) throw new CliError(`--thinking takes on, brief or off, not ${values.thinking}`);
      engine.state.thinking = thinking;
    }
    if (values.tools !== undefined) {
      const tools = parseToolView(values.tools);
      if (tools === undefined) throw new CliError(`--tools takes full, brief or off, not ${values.tools}`);
      engine.state.tools = tools;
    }

    let line: string;
    if (verb === "say") {
      // Attachments are staged with the same /attach command a session uses, before the message is sent.
      for (const f of values.attach ?? []) {
        const staged = await drain(engine, `/attach ${quote(f)}${values.mime === undefined ? "" : ` --mime ${quote(values.mime)}`}`, io);
        if (staged !== 0) return staged;
      }
      // Standard input is read only when asked for with `-`, or when there is no text and no terminal (a pipe).
      let text = args.join(" ");
      if (text === "-" || (text === "" && !io.interactive && (values.attach ?? []).length === 0))
        text = new TextDecoder().decode(await io.readStdin());
      line = text.trim() === "" ? "/say" : `/say ${text}`;
    } else line = `/${verb}${args.map((a) => ` ${quote(a)}`).join("")}`;
    return await drain(engine, line, io);
  } catch (e) {
    if (e instanceof AppError) {
      io.err(`error: ${e.message}\n${e.hint === undefined ? "" : `  ${e.hint}\n`}`);
      return 1;
    }
    throw e;
  }
}

/** Run one line through the engine, rendering plain output. 1 if it reported an error or the request did not complete. */
async function drain(engine: Engine, line: string, io: Io): Promise<number> {
  const render = new PlainRenderer(io, () => engine.convo, engine.state.thinking, undefined, engine.state.tools);
  let failed = false;
  for await (const o of engine.submit(line)) {
    if (o.type === "error" || (o.type === "request_end" && o.status !== "completed")) failed = true;
    await render.render(o);
  }
  return failed ? 1 : 0;
}
