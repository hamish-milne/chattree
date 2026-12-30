/**
 * The edit-session panel: the timeline of the session of the file in front, as the host describes it, and what the person can do to it.
 * Its own small protocol, apart from the controller's, because a session lives in the editor and not in a conversation: the host sends
 * `sessions.state` (the whole picture, again after every change) and the view posts `SessionIntent`s. This knows nothing of the editor
 * or the DOM; the view reads its signals and calls its actions.
 */
import { computed, createModel, signal } from "@preact/signals-core";

/** What a row of the timeline is: a change by who made it, a file joining or leaving the session, or the start. */
export type RowKind = "user" | "assistant" | "external" | "revert" | "join" | "leave" | "start";

export interface PanelRow {
  /** Unique in the timeline. */
  key: string;
  kind: RowKind;
  path: string;
  /** When (ms since the epoch); 0 for the start. */
  at: number;
  /** For a change: the lines it put in and took out, the first of them (cut short), and the line it is at (from 1). */
  added: number;
  removed: number;
  text: string;
  line: number;
  /** Whether the file is in the session now: a change of one that left is shown dimmed and cannot be gone back to. */
  member: boolean;
  /** Whether a prompt is made from this change. */
  inWindow: boolean;
  /** Going back to just after this row (the session's own id of it); undefined when that does nothing or cannot be done. */
  point: number | undefined;
}

export interface PanelFile {
  path: string;
  /** What to show of the path (the file's name), and where it is. */
  name: string;
  open: boolean;
}

export interface PanelState {
  /** The file in front (undefined: none the editor can keep a session for) and whether it has a session. */
  active: string | undefined;
  session: { id: string; paused: boolean } | undefined;
  files: PanelFile[];
  /** Newest first, ending with the start. */
  rows: PanelRow[];
  /** How many older changes the session has that are not in `rows`. */
  hidden: number;
  /** The open files that are not in the session, for adding. */
  addable: PanelFile[];
  /** Whether the models set up take changes to several files; if not, adding a file is off, for this reason. */
  several: { ok: true } | { ok: false; reason: string };
}

export type PanelEvent = { type: "sessions.state"; state: PanelState };

export type SessionIntent =
  | { type: "sessions.ready" }
  | { type: "sessions.reveal"; path: string; line: number }
  | { type: "sessions.revert"; point: number }
  | { type: "sessions.add"; path: string }
  | { type: "sessions.drop"; uris: string[] }
  | { type: "sessions.remove"; path: string }
  | { type: "sessions.forget" };

/** What a webview posted, if it is an intent of the panel: it is another context and is not trusted. */
export function parseSessionIntent(m: unknown): SessionIntent | undefined {
  if (typeof m !== "object" || m === null) return undefined;
  const o: Record<string, unknown> = Object.fromEntries(Object.entries(m));
  const str = (k: string): string | undefined => (typeof o[k] === "string" ? o[k] : undefined);
  const int = (k: string): number | undefined => (typeof o[k] === "number" && Number.isInteger(o[k]) && o[k] >= 0 ? o[k] : undefined);
  switch (o["type"]) {
    case "sessions.ready":
      return { type: "sessions.ready" };
    case "sessions.forget":
      return { type: "sessions.forget" };
    case "sessions.reveal": {
      const path = str("path");
      const line = int("line");
      return path === undefined || line === undefined ? undefined : { type: "sessions.reveal", path, line };
    }
    case "sessions.revert": {
      const point = int("point");
      return point === undefined ? undefined : { type: "sessions.revert", point };
    }
    case "sessions.add": {
      const path = str("path");
      return path === undefined ? undefined : { type: "sessions.add", path };
    }
    case "sessions.remove": {
      const path = str("path");
      return path === undefined ? undefined : { type: "sessions.remove", path };
    }
    case "sessions.drop": {
      const raw: unknown = o["uris"];
      const uris = Array.isArray(raw) ? raw.filter((u): u is string => typeof u === "string") : [];
      return Array.isArray(raw) && uris.length === raw.length && uris.length <= 200 ? { type: "sessions.drop", uris } : undefined;
    }
    default:
      return undefined;
  }
}

/** The paths a drop carries: the explorer's own list, else a list of URIs, else text that is one. */
export function droppedUris(data: { getData(type: string): string }): string[] {
  const own = data.getData("resourceurls");
  if (own !== "") {
    try {
      const parsed: unknown = JSON.parse(own);
      if (Array.isArray(parsed)) return parsed.filter((u): u is string => typeof u === "string");
    } catch {
      /* try the next */
    }
  }
  const list = data.getData("text/uri-list");
  const text = list !== "" ? list : data.getData("text/plain");
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("file:"));
}

export const isPanelEvent = (m: unknown): m is PanelEvent =>
  typeof m === "object" && m !== null && (m as { type?: unknown }).type === "sessions.state";

export const SessionPanelModel = createModel((send: (intent: SessionIntent) => void) => {
  const state = signal<PanelState | undefined>(undefined);
  /** The row the pointer or keyboard is on, for the revert button of that row. */
  const hovered = signal<string | undefined>(undefined);
  /** A file being dragged over the panel. */
  const dropping = signal(false);
  /** The list of files to add is open. */
  const menuOpen = signal(false);

  /** The first and last of the rows a prompt is made from, so the view can draw one box round them (and what is between). */
  const box = computed((): { from: number; to: number } | undefined => {
    const rows = state.value?.rows ?? [];
    const from = rows.findIndex((r) => r.inWindow);
    const to = rows.findLastIndex((r) => r.inWindow);
    return from < 0 ? undefined : { from, to };
  });
  const canAdd = computed(() => {
    const s = state.value;
    return s !== undefined && s.session !== undefined && s.several.ok && s.addable.length > 0;
  });
  /** Why adding is not possible, for the control to say; undefined when it is. */
  const addReason = computed((): string | undefined => {
    const s = state.value;
    if (s === undefined || s.session === undefined) return "Edit this file first: a session starts with its first change.";
    if (!s.several.ok) return `Several files in a session need a model that takes them: ${s.several.reason}.`;
    if (s.addable.length === 0) return "No other file is open.";
    return undefined;
  });

  return {
    state,
    hovered,
    dropping,
    menuOpen,
    box,
    canAdd,
    addReason,
    apply(event: unknown): void {
      if (isPanelEvent(event)) state.value = event.state;
    },
    ready: (): void => send({ type: "sessions.ready" }),
    reveal: (row: PanelRow): void => {
      if (row.kind !== "start" && row.line > 0) send({ type: "sessions.reveal", path: row.path, line: row.line });
      else if (row.kind === "join" || row.kind === "leave") send({ type: "sessions.reveal", path: row.path, line: 1 });
    },
    revert: (row: PanelRow): void => {
      if (row.point !== undefined) send({ type: "sessions.revert", point: row.point });
    },
    toggleMenu: (): void => {
      menuOpen.value = !menuOpen.peek();
    },
    closeMenu: (): void => {
      menuOpen.value = false;
    },
    add: (path: string): void => {
      menuOpen.value = false;
      send({ type: "sessions.add", path });
    },
    drop: (uris: readonly string[]): void => {
      dropping.value = false;
      if (uris.length > 0) send({ type: "sessions.drop", uris: [...uris] });
    },
    remove: (path: string): void => send({ type: "sessions.remove", path }),
    forget: (): void => send({ type: "sessions.forget" }),
  };
});
