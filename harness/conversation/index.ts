/** A conversation in Git: the Conversation class and everything that stores, reads, recovers and branches it. Other subsystems import from here and nowhere else in this directory (ADR 45). */
export { discoverAttached, mayHaveAttached, pushAttached, type RestoreResult } from "./attached.ts";
export { assistantFromCompleted, toEntryBlocks } from "./blocks.ts";
export {
  type Appended,
  type BranchInfo,
  CHAT_FILE,
  CONFIG_FILE,
  Conversation,
  ConversationError,
  type ConversationOptions,
  type EntryRef,
  type NewEntry,
  NoModelPinned,
  WorkspaceDirty,
} from "./conversation.ts";
export { externalTarget } from "./external.ts";
export { type CommitGraph, readCommitGraph } from "./graph.ts";
export { Journal, JournalBusy, type JournalOptions, RequestSuperseded } from "./journal.ts";
export { StreamAccumulator } from "./partial.ts";
export { verifyHistory } from "./verify.ts";
