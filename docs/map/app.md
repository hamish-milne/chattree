# `app/`: application services

**Purpose.** What every host needs that is not a turn: the user's settings file, the provider registry (with the local models' runtime), and `init`. The CLI and the extension's controller both use it. Reasons: ADR 36.

**Depends on:** `transcript/`, `harness/`, `providers/`, `localmodels/`, `src/`. It imports nothing from `cli/` or `ui/` and nothing terminal-shaped.

## Files

| File | Role |
|---|---|
| `env.ts` | `AppEnv`: the host, environment variables, working directory, clock and settings. A terminal's `Io` extends it. |
| `errors.ts` | `AppError(message, hint)`: a problem the person can fix. The CLI's `CliError` is one. |
| `completions.ts` | `createCompletionService`: code completion for an editor. Chooses the model and format from the `completions` setting and each model's `completion` block (`auto` for a pause, `explicit` for a request), finds and starts the local model host, waits out the pause (`debounce_ms`), stops the request a newer one replaces (one lane for pauses, one for the rest), and never lets a completion think. Also `samplingOptions`, `callSettings` and `adapterAt`, which the completion bench uses so it makes the same calls. |
| `inline-session.ts` | `InlineSession`: what an editor needs between its events and the completion service. Keeps the person's recent edits in an `EditSession` (`reset()` closes it and begins another), keeps the suggestion on show so typing it out answers from it (`advanceSuggestion`), and records a suggestion that was taken as the suggestion's own change. Knows nothing of the editor. |
| `session-panel.ts` | `panelState`: what the edit-session panel shows of one session, as rows newest first (a change by who made it, a file added or removed between the changes it came between, the start), which are in the window and the point going back to each means, cut to 300 rows; `minimalChange`, the smallest replacement between two texts, for going back as a small edit. |
| `sessions.ts` | `SessionRegistry`: which file is in which edit session (a file is in one), a session made for a file at its first edit, paused when none of its files is open and taken up when one is, an `external` change recorded for a file that changed while closed (`opened`), `rename` (a file or folder moved in the editor: its session follows it, and a session the new name had loses that file), moving a file to another session or out of one (a session left with no file is closed), `close` (deletes), and `restore` of every session the store has. |
| `session-store.ts` | `SessionStore`: edit sessions on disk, one JSON-lines file each in a directory the caller chooses: `attach` follows a session and appends what it settles (a change as the exact lines taken out and put in, a file's text when a run of changes to it begins), `restore` reads one back and rewrites the file, `list`, `delete`; a closed session's file is deleted. |
| `argv-json.ts` | `enableProposedApi`: the one text edit that names an extension in `enable-proposed-api` in VS Code's `argv.json` (JSON with comments; scanned, not parsed, so the rest of the file stays as it was). |
| `settings.ts` | The user-level settings file: schema, load, template, create. |
| `providers.ts` | The provider registry for this machine; the local models' catalog (read from the settings at each call, so an editor that loads them late works) and address; `schemaRegistry` (every adapter's schema, for the settings form's fixture); sampling lookup. |
| `init.ts` | `runInit`: write the config, start the conversation (new repository or adopt one), pin model setup and prices. `InitEnv` adds `ask` for a terminal. `provider: "none"` starts with no provider and no model pinned (a graphical host adds them in its settings): requests, compaction and price pinning then refuse with `NoModelPinned` until the first setup is made. |
| `toolset.ts` | `buildToolSet`: the tools a session offers its model (built-ins `harness.yml` lists, thread and job tools, subagent and fork tools when pumped, accepted MCP servers) with their jobs; finds busybox and ffmpeg for the host (`resolveBusybox`, `resolveFfmpeg`, `mediaFor`). |
| `environment.ts` | What this machine is, for the note the model gets (`hostEnvironment`). |
| `tool-lines.ts` | How a tool call looks: one summary line, the longer description shown before approval, result lines. Pure strings, used by the terminal and the extension. |
| `project.ts` | A project is a git working tree with `harness.yml`; maps thread names to worktrees and conversations (`findProject`, `openThread`, `conversationOptions`, `createFork` with its worktree); never climbs across a repository boundary. |
| `owner.ts` | Who this process is in run leases and journals; whether a lease's owner is dead. Node-only (pid, hostname). |
| `quick-start.ts` | `quickStart`: a conversation for a repository, kept in the `conversations` folder of the data directory, with the repository linked in (ADR 40); `linkNameFor`, `conversationsHome`. |
| `workspace.ts` | `inspectFolder`/`inspectWorkspace`: what can be done with each folder of a workspace: it holds a conversation (found from the folder or one inside it; the header's format version is read, the thread is not locked), a conversation can be started in it (`new` repository, or `adopt` a repository it is the top of), or it is unusable and why. A folder that is a submodule of a conversation's project (an attached repository, ADR 38) belongs to that conversation: `attachedAs` is its name in it. A `WorkspaceLink` (the editor's record of where a code repository's conversation is) makes the conversation the folder's: the folder is shown as it, with `linked` set so the controller makes the link again if the code has moved. A repository's top level with no conversation is `init: quick`. |

## To change X

- *Add something both hosts need:* put it here, take an `AppEnv`, throw `AppError`.
- *Something only the terminal needs* (drafts, prompt, escape handling) stays in `cli/`.
