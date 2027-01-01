/**
 * What a session keeps between lines (the draft, drafts, staged files, preferences, history) and the small types the terminal
 * and the tool approver share with the engine. Nothing here refers to the engine, so the files that only need these types do
 * not depend on it.
 */
import type { Thinking, ToolView } from "./output.ts";
import type { Settings } from "../app/settings.ts";

/** A file staged for the next prompt. Only the path and what was decided about it are kept; the blob is made when the prompt is sent. */
export interface StagedAttachment {
  path: string;
  name: string;
  mime: string;
  charset?: string;
  size: number;
  mtimeMs: number;
}

/** A named message written ahead in the editor, kept in the session until it is sent. Persisted by the session store. */
export interface NamedDraft {
  name: string;
  text: string;
}

/** One answer to a question: the key that names it (what comes back), and what it means. */
export interface Choice {
  key: string;
  label: string;
}
/** A question for the user. With `choices` a terminal can offer a selection; the answer is the chosen key (or what was typed). */
export type AskFn = (question: string, fallback?: string, choices?: readonly Choice[]) => Promise<string>;

export interface SessionState {
  draft: string;
  /** Messages written ahead in the editor (`/draft [name]`), sent one at a time with `/send`. */
  drafts: NamedDraft[];
  attachments: StagedAttachment[];
  thinking: Thinking;
  /** How much of tool calls and results is shown (`/display tools`). */
  tools: ToolView;
  /** What the user has entered, oldest first (for the up arrow). */
  history: string[];
}

export const emptyState = (display?: Settings["display"]): SessionState => ({
  draft: "",
  drafts: [],
  attachments: [],
  thinking: display?.thinking ?? "off",
  tools: display?.tools ?? "brief",
  history: [],
});

/** Nothing waiting to be sent: a session in this state is not worth keeping. (Preferences and history alone are not.) */
export const hasPendingState = (s: SessionState): boolean => s.draft.trim() !== "" || s.drafts.length > 0 || s.attachments.length > 0;
