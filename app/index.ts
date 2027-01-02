/** Application services the terminal and the extension share: the settings file, the provider registry, projects and threads, the tool set, completions and edit sessions. Other systems import from here and nowhere else in app/ (ADR 45); add to this list when something else needs a name. */
export { enableProposedApi } from "./argv-json.ts";
export { type CompletionService, createCompletionService, type MultiFileSupport } from "./completions.ts";
export { type AppEnv } from "./env.ts";
export { hostEnvironment } from "./environment.ts";
export { AppError } from "./errors.ts";
export { DEFAULT_MODEL, runInit } from "./init.ts";
export { type DocState, InlineSession } from "./inline-session.ts";
export { localOwner } from "./owner.ts";
export { createFork, findProject, nextForkName, type OpenedThread, openThread, type Project, threadDir } from "./project.ts";
export { effectiveDialect, lookupSampling, providerRegistry } from "./providers.ts";
export { linkNameFor, quickStart } from "./quick-start.ts";
export { SessionStore } from "./session-store.ts";
export { SessionRegistry } from "./sessions.ts";
export { editorFor, ensureSettingsFile, loadSettings, type Settings, settingsPath } from "./settings.ts";
export { describeCall, resultLines, summarizeCall } from "./tool-lines.ts";
export { buildToolSet, busyboxFor, mcpDeps, mediaFor, type ToolSet } from "./toolset.ts";
export { inspectWorkspace, type WorkspaceFolder, type WorkspaceLink } from "./workspace.ts";
