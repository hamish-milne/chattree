/** The tool contract: the registry and Tool interface, argument helpers, tool schemas and their projection per provider, job logs, approval keys and the answer-needed check. Tool implementations depend on this and not the other way around. Other subsystems import from here and nowhere else in this directory (ADR 45). */
export {
  addGrants,
  ALL,
  FOREVER,
  type GrantStore,
  keyProblem,
  liveKeys,
  permitted,
  revokeGrants,
  untilAfter,
  untilMs,
} from "./approvals.ts";
export { JobLog, type LogChunk } from "./job-log.ts";
export {
  type ApprovalContext,
  isStarted,
  shapeResult,
  type StartedJob,
  type Tool,
  type ToolContext,
  type ToolOutput,
  ToolRegistry,
} from "./registry.ts";
export { projectDefinitions, projectSchema, toolSchemaLevel, toPortableSchema } from "./schema-project.ts";
export {
  type CallNeed,
  callsIn,
  decisionsIn,
  foldTip,
  mergeAllow,
  threadGrantsIn,
  type TipState,
  unanswered,
  unseenQueued,
} from "./tip.ts";
export { optNumberArg, optStringArg, stringArg, type ToolArgs } from "./tool-args.ts";
export { flatProblems, schemaProblems } from "./tool-schema.ts";
