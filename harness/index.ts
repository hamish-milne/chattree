/** The agent harness: conversations in Git, turns, tools, limits and cost. Other systems import from here and nowhere else in harness/ (ADR 45). It re-exports the subsystems' indexes; add a name to the index of the subsystem it lives in, then here. */

// Configuration, trust and secrets
export {
  canonicalInstructionPath,
  configHash,
  configJsonSchema,
  ConfigNotTrusted,
  type ConfigTrust,
  envSource,
  harnessConfig,
  isRepoPath,
} from "./config/index.ts";

// The thread lease
export { type LeaseOwner, type LeaseState, ThreadBusy } from "./lease/index.ts";

// Cost and limits
export { type EntrySpend, entrySpends, type Ledger, LimitExceeded } from "./cost/index.ts";

// Media conversion
export { type Converter, ffmpegConverter } from "./media/index.ts";

// The tool contract
export { type CallNeed, keyProblem, liveKeys, ToolRegistry, unanswered, untilAfter } from "./tools/index.ts";

// MCP servers
export { describeServer, type McpDeps, McpPool, McpServers, pinServer, serverOf, serverState, type ServerStatus } from "./mcp/index.ts";

// The starter tools
export { leafTools, shellStage } from "./starter/index.ts";

// A conversation in Git
export {
  type Appended,
  type BranchInfo,
  CHAT_FILE,
  type CommitGraph,
  CONFIG_FILE,
  Conversation,
  ConversationError,
  type ConversationOptions,
  type EntryRef,
  externalTarget,
  JournalBusy,
  type NewEntry,
  pushAttached,
  readCommitGraph,
  type RestoreResult,
  verifyHistory,
  WorkspaceDirty,
} from "./conversation/index.ts";

// Running a turn
export {
  type Approval,
  type ApprovalRequest,
  askModel,
  asSkill,
  CompactionInsufficient,
  compactionSettings,
  ContextFull,
  type CycleEnd,
  driftSize,
  hasSkillTool,
  type HostEnvironment,
  JobRegistry,
  type JobsEvent,
  jobTools,
  type LoopEvent,
  type LoopResult,
  type OneShot,
  Pump,
  type Question,
  requestStream,
  runLoop,
  type RunOptions,
  scanSkills,
  skillDrift,
  type SkillDrift,
  skillRoots,
  type SkillScan,
  skillText,
  type SkillValue,
  syncMcpTools,
  syncSkills,
  syncTools,
  SYSTEM_PROMPT,
  ThreadRuns,
  toolDrift,
  ToolsNotSupported,
  ToolsOutOfSync,
  userSkillsDir,
} from "./turn/index.ts";

// Agents working together
export {
  deliverSubagents,
  type ForkDeps,
  forkTool,
  mergeTool,
  openEntry,
  parseRef,
  parseScope,
  resolveSubagentModels,
  SCOPES,
  search,
  SearchError,
  searchTool,
  skillTool,
  subagentChildRegistry,
  subagentGrants,
  subagentNudge,
  subagentTool,
  threadTools,
} from "./agents/index.ts";
