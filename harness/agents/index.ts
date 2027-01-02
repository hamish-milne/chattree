/** Agents working together: subagents, forks and merges as tools, thread tools and search. Other subsystems import from here and nowhere else in this directory (ADR 45). */
export { type ForkDeps, forkTool, mergeTool } from "./fork-tools.ts";
export { searchTool } from "./search-tool.ts";
export { openEntry, parseRef, parseScope, SCOPES, search, SearchError } from "./search.ts";
export { skillTool } from "./skill-tool.ts";
export { resolveSubagentModels } from "./subagent-models.ts";
export { deliverSubagents, subagentChildRegistry, subagentGrants, subagentNudge, subagentTool } from "./subagent.ts";
export { threadTools } from "./thread-tools.ts";
