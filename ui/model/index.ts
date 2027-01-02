/** The UI's state models and the protocol between the extension host and the webview. Runs in the webview, so it imports no Node or DOM API. Other UI code imports from here and nowhere else in ui/model/ (ADR 45). */
export {
  type Activity,
  type Approval,
  type ChatBanner,
  type ChatState,
  type Composer,
  type JobView,
  type LogChunk,
  type ModelChoice,
  type StatusBar,
} from "./chat.ts";
export { type FormIssue, type FormSpec } from "./form.ts";
export { actionsFor, canDragThread, canDropOn, canSwitch } from "./graph-actions.ts";
export {
  GRAPH_KINDS,
  type GraphCommit,
  type GraphData,
  type GraphKind,
  type GraphThread,
  type RepoEntry,
  type ThreadStatus,
} from "./graph.ts";
export { parseIntent, type UiEvent, type UiIntent } from "./protocol.ts";
export { type PanelFile, type PanelRow, type PanelState, parseSessionIntent, type SessionIntent } from "./session-panel.ts";
export { type InstructionState, type ModelInfo, type ProviderModels, type ProviderStatus } from "./settings.ts";
export { type AttachmentView, type Block } from "./transcript.ts";
