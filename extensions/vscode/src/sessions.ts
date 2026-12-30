/**
 * Edit sessions in the editor: the command to put a file in another file's session, to take it out, to forget a session and to look at what
 * one holds, a status bar item that says how much the file in front has, and the text of a session's other files for a request. What a session
 * is, which files are in which, and what is kept on disk is in `app/sessions.ts`; this turns the person's choices into calls on it.
 */
import * as vscode from "vscode";
import type { MultiFileSupport } from "chattree/app/completions";
import type { InlineSession } from "chattree/app/inline-session";
import type { SessionRegistry } from "chattree/app/sessions";
import { recentChangeOf, type ContextFile, type EditSession } from "chattree/providers/completion";

/** What the commands need from the completions that are set up (they are not, until the settings have been read). */
export interface SessionsDeps {
  inline(): InlineSession | undefined;
  /** Whether the models of the settings take the changes of several files, and if not, why. */
  multiFile(): MultiFileSupport;
  /** The path a file goes by in a session, or undefined for a file that has no place in one. */
  pathOf(uri: vscode.Uri): string | undefined;
}

/** What a request is given of each other file of a session, and in all: a small model's context is not for a whole project. */
const FILE_CHARS = 16_000;
const TOTAL_CHARS = 64_000;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const ago = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
};

export function registerSessions(context: vscode.ExtensionContext, log: vscode.LogOutputChannel, deps: SessionsDeps) {
  const registry = (): SessionRegistry | undefined => deps.inline()?.sessions;
  const root = (): vscode.Uri | undefined => vscode.workspace.workspaceFolders?.[0]?.uri;
  const activePath = (): { path: string; uri: vscode.Uri } | undefined => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const path = uri === undefined ? undefined : deps.pathOf(uri);
    return uri === undefined || path === undefined ? undefined : { path, uri };
  };
  const label = (s: EditSession): string => [...s.files].join(", ");

  /** The text of a session's other files, from the editor if it has them open and from disk if not, cut short. */
  const memberFiles = async (_path: string, others: readonly string[]): Promise<ContextFile[]> => {
    const out: ContextFile[] = [];
    let total = 0;
    for (const p of others) {
      if (total >= TOTAL_CHARS) break;
      const open = vscode.workspace.textDocuments.find((d) => deps.pathOf(d.uri) === p);
      let text: string | undefined = open?.getText();
      const base = root();
      if (text === undefined && base !== undefined) {
        try {
          text = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(base, p)));
        } catch {
          text = undefined;
        }
      }
      if (text === undefined) continue;
      const cut = text.slice(0, Math.min(FILE_CHARS, TOTAL_CHARS - total));
      total += cut.length;
      out.push({ path: p, text: cut });
    }
    return out;
  };

  // ---- the status bar: the session of the file in front ----------------------------------------------------------------------------

  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  item.command = "chattree.sessions.show";
  const refresh = (): void => {
    const a = activePath();
    const s = a === undefined ? undefined : registry()?.sessionOf(a.path);
    if (s === undefined) {
      item.hide();
      return;
    }
    item.text = `$(history) ${s.ledger.length}`;
    item.tooltip = `chattree edit session: ${plural(s.ledger.length, "change")}, ${plural(s.files.size, "file")} (${label(s)}). Click to see them.`;
    item.show();
  };
  let unsubscribe: (() => void) | undefined;
  const watch = (): void => {
    const r = registry();
    if (r === undefined) return;
    unsubscribe?.();
    unsubscribe = r.subscribe(refresh);
    refresh();
  };

  // ---- the commands ---------------------------------------------------------------------------------------------------------------

  const needSession = (): { r: SessionRegistry; inline: InlineSession; path: string } | undefined => {
    const inline = deps.inline();
    const a = activePath();
    if (inline === undefined || a === undefined) {
      void vscode.window.showInformationMessage("chattree: open a file, with completions set up, to use edit sessions.");
      return undefined;
    }
    return { r: inline.sessions, inline, path: a.path };
  };

  const add = async (): Promise<void> => {
    const c = needSession();
    if (c === undefined) return;
    const support = deps.multiFile();
    if (!support.ok) {
      void vscode.window.showWarningMessage(`chattree: an edit session of several files needs a model that takes them: ${support.reason}.`);
      return;
    }
    const targets = c.r.sessions().filter((s) => !s.files.has(c.path));
    if (targets.length === 0) {
      void vscode.window.showInformationMessage("chattree: there is no other session to add this file to: edit another file first.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      targets.map((s) => ({ label: label(s), description: plural(s.ledger.length, "change"), session: s })),
      { title: `Add ${c.path} to which edit session?`, placeHolder: "the files of the session" },
    );
    if (picked === undefined) return;
    const own = c.r.onlyFileOf(c.path);
    if (own !== undefined && own.ledger.length > 0) {
      const ok = await vscode.window.showWarningMessage(
        `${c.path} has an edit session of its own (${plural(own.ledger.length, "change")}). Adding it to another deletes that one.`,
        { modal: true },
        "Add",
      );
      if (ok === undefined) return;
    }
    const { session } = await c.r.add(c.path, picked.session);
    log.info(`edit session: added ${c.path} (now ${[...session.files].join(", ")})`);
    void vscode.window.setStatusBarMessage(
      `chattree: ${c.path} is in an edit session with ${plural(session.files.size - 1, "other file")}`,
      5000,
    );
  };

  const forget = async (): Promise<void> => {
    const c = needSession();
    if (c === undefined) return;
    const s = c.r.sessionOf(c.path);
    if (s === undefined) {
      void vscode.window.showInformationMessage("chattree: this file has no edit session yet.");
      return;
    }
    if (s.ledger.length > 0) {
      const ok = await vscode.window.showWarningMessage(
        `Forget ${plural(s.ledger.length, "change")} in ${plural(s.files.size, "file")}? The session is deleted.`,
        { modal: true },
        "Forget",
      );
      if (ok === undefined) return;
    }
    await c.inline.reset(c.path);
    log.info(`edit session: forgot the session of ${c.path}`);
  };

  const removeFile = async (): Promise<void> => {
    const c = needSession();
    if (c === undefined) return;
    const s = c.r.sessionOf(c.path);
    if (s === undefined) return;
    if (s.files.size === 1) return forget();
    await c.r.remove(c.path);
    log.info(`edit session: removed ${c.path}`);
    void vscode.window.setStatusBarMessage(`chattree: ${c.path} is out of its edit session`, 5000);
  };

  const show = async (): Promise<void> => {
    const c = needSession();
    if (c === undefined) return;
    const s = c.r.sessionOf(c.path);
    if (s === undefined || s.ledger.length === 0) {
      void vscode.window.showInformationMessage("chattree: this file's edit session has no changes yet.");
      return;
    }
    const now = Date.now();
    const rows = [...s.ledger].reverse().map((e) => {
      const ch = recentChangeOf(e.path, e.before, e.after);
      const text = ch.updated === "" ? `(removed ${plural(ch.original.split("\n").length, "line")})` : (ch.updated.split("\n")[0] ?? "");
      return {
        label: `$(edit) ${e.path}:${ch.start}`,
        description: `${e.source ?? "user"} · ${ago(now - e.at)}${s.files.has(e.path) ? "" : " · left the session"}`,
        detail: text.trim().slice(0, 160),
        entry: e,
        line: ch.start,
      };
    });
    const picked = await vscode.window.showQuickPick(rows, {
      title: `Edit session: ${plural(s.ledger.length, "change")} in ${label(s)}`,
      placeHolder: "newest first; choose one to go to it",
    });
    const base = root();
    if (picked === undefined || base === undefined) return;
    const at = new vscode.Position(Math.max(0, picked.line - 1), 0);
    const editor = await vscode.window.showTextDocument(vscode.Uri.joinPath(base, picked.entry.path)).then(
      (e) => e,
      () => undefined,
    );
    if (editor !== undefined) {
      editor.selection = new vscode.Selection(at, at);
      editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenter);
    }
  };

  context.subscriptions.push(
    item,
    { dispose: () => unsubscribe?.() },
    vscode.commands.registerCommand("chattree.sessions.addFile", add),
    vscode.commands.registerCommand("chattree.sessions.removeFile", removeFile),
    vscode.commands.registerCommand("chattree.sessions.forget", forget),
    vscode.commands.registerCommand("chattree.sessions.show", show),
    vscode.window.onDidChangeActiveTextEditor(refresh),
  );
  return { memberFiles, watch };
}
