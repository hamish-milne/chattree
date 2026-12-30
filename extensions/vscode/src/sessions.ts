/**
 * Edit sessions in the editor: the command to put a file in another file's session, to take it out, to forget a session and to look at what
 * one holds, a status bar item that says how much the file in front has (it opens the panel, `sessions-panel.ts`), and the text of a session's other files for a request. What a session
 * is, which files are in which, and what is kept on disk is in `app/sessions.ts`; this turns the person's choices into calls on it.
 */
import * as vscode from "vscode";
import type { MultiFileSupport } from "chattree/app/completions";
import type { InlineSession } from "chattree/app/inline-session";
import type { SessionRegistry } from "chattree/app/sessions";
import type { ContextFile, EditSession } from "chattree/providers/completion";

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

export function registerSessions(context: vscode.ExtensionContext, log: vscode.LogOutputChannel, deps: SessionsDeps) {
  const registry = (): SessionRegistry | undefined => deps.inline()?.sessions;
  /**
   * The file a session path names. A path is as the editor's `asRelativePath` gives it: from the folder (with several folders, from its name),
   * or the whole path for a file outside every folder. A path that does not start with a folder's name is tried in the first folder.
   */
  const resolve = (path: string): vscode.Uri | undefined => {
    if (path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path)) return vscode.Uri.file(path);
    const folders = vscode.workspace.workspaceFolders ?? [];
    const [head = "", ...rest] = path.split("/");
    const named = folders.length > 1 ? folders.find((f) => f.name === head) : undefined;
    if (named !== undefined) return vscode.Uri.joinPath(named.uri, ...rest);
    const first = folders[0]?.uri;
    return first === undefined ? undefined : vscode.Uri.joinPath(first, path);
  };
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
      const uri = text === undefined ? resolve(p) : undefined;
      if (uri !== undefined) {
        try {
          text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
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

  // ---- what the person can do to a session, by file (the commands do it to the file in front, the panel to any) ----------------------

  const need = (): { r: SessionRegistry; inline: InlineSession } | undefined => {
    const inline = deps.inline();
    if (inline === undefined) {
      void vscode.window.showInformationMessage("chattree: set up completions to use edit sessions.");
      return undefined;
    }
    return { r: inline.sessions, inline };
  };

  /** The file's URI: an open file's own, else the file in the workspace folder that the path is relative to. */
  const uriOf = (path: string): vscode.Uri | undefined => {
    const open = vscode.workspace.textDocuments.find((d) => deps.pathOf(d.uri) === path);
    return open?.uri ?? resolve(path);
  };

  /** Put a file in a session, after asking if that deletes a session of its own that has changes. Returns whether it was done. */
  const moveInto = async (path: string, target: EditSession): Promise<boolean> => {
    const c = need();
    if (c === undefined) return false;
    const support = deps.multiFile();
    if (!support.ok) {
      void vscode.window.showWarningMessage(`chattree: an edit session of several files needs a model that takes them: ${support.reason}.`);
      return false;
    }
    const own = c.r.onlyFileOf(path);
    if (own !== undefined && own !== target && own.ledger.length > 0) {
      const ok = await vscode.window.showWarningMessage(
        `${path} has an edit session of its own (${plural(own.ledger.length, "change")}). Adding it to another deletes that one.`,
        { modal: true },
        "Add",
      );
      if (ok === undefined) return false;
    }
    const { session } = await c.r.add(path, target);
    log.info(`edit session: added ${path} (now ${[...session.files].join(", ")})`);
    return true;
  };

  /** Delete the session a file is in, after asking if it has changes. */
  const forgetOf = async (path: string): Promise<void> => {
    const c = need();
    const s = c?.r.sessionOf(path);
    if (c === undefined || s === undefined) {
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
    await c.inline.reset(path);
    log.info(`edit session: forgot the session of ${path}`);
  };

  /** Take a file out of its session (the last file of one deletes it, after asking). */
  const takeOut = async (path: string): Promise<void> => {
    const c = need();
    const s = c?.r.sessionOf(path);
    if (c === undefined || s === undefined) return;
    if (s.files.size === 1) return forgetOf(path);
    await c.r.remove(path);
    log.info(`edit session: removed ${path}`);
  };

  // ---- the commands ---------------------------------------------------------------------------------------------------------------

  const activeOrSay = (): string | undefined => {
    const a = activePath();
    if (a === undefined) void vscode.window.showInformationMessage("chattree: open a file to use edit sessions.");
    return a?.path;
  };

  const add = async (): Promise<void> => {
    const c = need();
    const path = activeOrSay();
    if (c === undefined || path === undefined) return;
    const targets = c.r.sessions().filter((s) => !s.files.has(path));
    if (targets.length === 0) {
      void vscode.window.showInformationMessage("chattree: there is no other session to add this file to: edit another file first.");
      return;
    }
    const picked = await vscode.window.showQuickPick(
      targets.map((s) => ({ label: label(s), description: plural(s.ledger.length, "change"), session: s })),
      { title: `Add ${path} to which edit session?`, placeHolder: "the files of the session" },
    );
    if (picked !== undefined && (await moveInto(path, picked.session))) {
      const n = (c.r.sessionOf(path)?.files.size ?? 1) - 1;
      void vscode.window.setStatusBarMessage(`chattree: ${path} is in an edit session with ${plural(n, "other file")}`, 5000);
    }
  };

  const show = (): Thenable<void> => vscode.commands.executeCommand("chattree.sessions.focus");

  context.subscriptions.push(
    item,
    { dispose: () => unsubscribe?.() },
    vscode.commands.registerCommand("chattree.sessions.addFile", add),
    vscode.commands.registerCommand("chattree.sessions.removeFile", async () => {
      const path = activeOrSay();
      if (path !== undefined) await takeOut(path);
    }),
    vscode.commands.registerCommand("chattree.sessions.forget", async () => {
      const path = activeOrSay();
      if (path !== undefined) await forgetOf(path);
    }),
    vscode.commands.registerCommand("chattree.sessions.show", show),
    vscode.window.onDidChangeActiveTextEditor(refresh),
  );
  return { memberFiles, watch, uriOf, moveInto, forgetOf, takeOut, activePath };
}

export type SessionsHandle = ReturnType<typeof registerSessions>;
