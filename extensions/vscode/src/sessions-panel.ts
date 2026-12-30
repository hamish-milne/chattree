/**
 * The edit-session panel in the editor: a webview that shows the timeline of the session of the file in front (`ui/model/session-panel.ts`
 * is what it draws, `app/session-panel.ts` what it is told) and turns what the person does there into calls on the registry. Going back to
 * a point is one edit of the files, so the editor's own undo takes it back.
 */
import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { MultiFileSupport } from "chattree/app/completions";
import type { InlineSession } from "chattree/app/inline-session";
import { minimalChange, panelState } from "chattree/app/session-panel";
import { parseSessionIntent, type SessionIntent } from "chattree/ui/model/session-panel";
import { webviewHtml } from "./html.ts";
import type { SessionsHandle } from "./sessions.ts";

export interface SessionsPanelDeps {
  inline(): InlineSession | undefined;
  multiFile(): MultiFileSupport;
  pathOf(uri: vscode.Uri): string | undefined;
  sessions: SessionsHandle;
}

const VIEW = "chattree.sessions";

/** The smallest edit that turns `from` into `to`, in a document that has `from`. */
export function minimalEdit(doc: vscode.TextDocument, from: string, to: string): vscode.TextEdit {
  const c = minimalChange(from, to);
  return vscode.TextEdit.replace(new vscode.Range(doc.positionAt(c.start), doc.positionAt(c.end)), c.text);
}

export function registerSessionsPanel(context: vscode.ExtensionContext, log: vscode.LogOutputChannel, deps: SessionsPanelDeps) {
  const ui = deps.sessions;
  /** The file the panel is about: the last file in front (focus in the panel itself leaves it as it was). */
  let focus: string | undefined = ui.activePath()?.path;
  let view: vscode.WebviewView | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;

  const openPaths = (): string[] => {
    const out = new Set<string>();
    for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
      if (!(tab.input instanceof vscode.TabInputText)) continue;
      const p = deps.pathOf(tab.input.uri);
      if (p !== undefined) out.add(p);
    }
    return [...out];
  };

  const build = () => {
    const inline = deps.inline();
    const session = focus === undefined ? undefined : inline?.sessions.sessionOf(focus);
    return panelState({
      active: focus,
      session,
      open: openPaths(),
      name: (p) => p.split("/").at(-1) ?? p,
      several: deps.multiFile(),
      now: Date.now(),
    });
  };

  const push = (): void => {
    timer = undefined;
    if (view !== undefined) void view.webview.postMessage({ type: "sessions.state", state: build() });
  };
  /** Many changes in a burst (typing) are one message. */
  const later = (): void => {
    if (view === undefined || timer !== undefined) return;
    timer = setTimeout(push, 120);
  };

  const sessionOfFocus = () => (focus === undefined ? undefined : deps.inline()?.sessions.sessionOf(focus));

  const reveal = async (path: string, line: number): Promise<void> => {
    const uri = ui.uriOf(path);
    if (uri === undefined) return;
    const editor = await vscode.window.showTextDocument(uri, { preserveFocus: false }).then(
      (e) => e,
      () => undefined,
    );
    if (editor === undefined) return;
    const at = new vscode.Position(Math.max(0, Math.min(line - 1, editor.document.lineCount - 1)), 0);
    editor.selection = new vscode.Selection(at, at);
    editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenter);
  };

  /** Put the files of the session back to how they were just after the change `point`, as one edit. */
  const revert = async (point: number): Promise<void> => {
    const session = sessionOfFocus();
    const inline = deps.inline();
    if (session === undefined || inline === undefined) return;
    const texts = new Map<string, string>();
    for (const p of session.files) {
      const uri = ui.uriOf(p);
      if (uri === undefined) continue;
      const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      try {
        texts.set(p, open?.getText() ?? new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
      } catch {
        /* the plan says the text is not known */
      }
    }
    const plan = session.revertPlan(point, texts);
    if (!plan.ok) {
      void vscode.window.showWarningMessage(`chattree: cannot go back to that point: ${plan.reason}.`);
      return;
    }
    if (plan.files.length === 0) {
      void vscode.window.setStatusBarMessage("chattree: the files are already as they were then", 4000);
      return;
    }
    const edit = new vscode.WorkspaceEdit();
    const marked: string[] = [];
    for (const f of plan.files) {
      const uri = ui.uriOf(f.path);
      if (uri === undefined) continue;
      const doc = await vscode.workspace.openTextDocument(uri);
      if (doc.getText() !== f.from) {
        void vscode.window.showWarningMessage(`chattree: ${f.path} changed while going back: try again.`);
        return;
      }
      edit.set(uri, [minimalEdit(doc, f.from, f.to)]);
      marked.push(f.path);
    }
    // The editor reports the edit as any other: say that this one is a going back, so the timeline shows it as that.
    for (const p of marked) inline.mark(p);
    const done = await vscode.workspace.applyEdit(edit);
    for (const p of marked) inline.unmark(p);
    if (!done) {
      void vscode.window.showWarningMessage("chattree: the editor did not take the change.");
      return;
    }
    log.info(`edit session: went back to ${point === 0 ? "the start" : `change ${point}`} in ${marked.join(", ")}`);
    void vscode.window.setStatusBarMessage(
      `chattree: went back in ${marked.length === 1 ? marked[0] : `${marked.length} files`} (not saved; undo it with the editor's undo)`,
      6000,
    );
  };

  /** Files dropped on the panel: the ones that are files in the workspace go into the session. */
  const drop = async (uris: readonly string[]): Promise<void> => {
    const target = sessionOfFocus();
    if (target === undefined) {
      void vscode.window.showInformationMessage("chattree: edit this file first: a session starts with its first change.");
      return;
    }
    for (const raw of uris) {
      let uri: vscode.Uri;
      try {
        uri = vscode.Uri.parse(raw, true);
      } catch {
        continue;
      }
      if (uri.scheme !== "file") continue;
      const kind = await vscode.workspace.fs.stat(uri).then(
        (s) => s.type,
        () => undefined,
      );
      const path = deps.pathOf(uri);
      if (kind !== vscode.FileType.File || path === undefined) continue;
      if (!(await ui.moveInto(path, target))) return;
    }
  };

  const handle = async (m: SessionIntent): Promise<void> => {
    switch (m.type) {
      case "sessions.ready":
        push();
        return;
      case "sessions.reveal":
        return reveal(m.path, m.line);
      case "sessions.revert":
        return revert(m.point);
      case "sessions.add": {
        const target = sessionOfFocus();
        if (target !== undefined) await ui.moveInto(m.path, target);
        return;
      }
      case "sessions.drop":
        return drop(m.uris);
      case "sessions.remove":
        return ui.takeOut(m.path);
      case "sessions.forget":
        if (focus !== undefined) await ui.forgetOf(focus);
        return;
    }
  };

  const provider: vscode.WebviewViewProvider = {
    resolveWebviewView(v) {
      view = v;
      const dist = vscode.Uri.joinPath(context.extensionUri, "dist", "webview");
      v.webview.options = { enableScripts: true, localResourceRoots: [dist] };
      v.webview.html = webviewHtml({
        view: "sessions",
        script: v.webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.js")).toString(),
        style: v.webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.css")).toString(),
        cspSource: v.webview.cspSource,
        nonce: randomBytes(16).toString("base64"),
      });
      const listen = v.webview.onDidReceiveMessage((m: unknown) => {
        const intent = parseSessionIntent(m);
        if (intent === undefined) log.warn("sessions panel: ignored a message it does not understand");
        else
          handle(intent).catch((e: unknown) => {
            log.error(`sessions panel: ${intent.type} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
            void vscode.window.showErrorMessage(`chattree: ${e instanceof Error ? e.message : String(e)}`);
          });
      });
      v.onDidDispose(() => {
        listen.dispose();
        if (view === v) view = undefined;
      });
      v.onDidChangeVisibility(() => {
        if (v.visible) later();
      });
    },
  };

  const watch = (): void => {
    unsubscribe?.();
    unsubscribe = deps.inline()?.sessions.subscribe(later);
    later();
  };
  // What is in the window depends on the time as well as on the changes: look again now and then while the panel is shown.
  const clock = setInterval(() => {
    if (view?.visible === true) later();
  }, 30_000);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    { dispose: () => unsubscribe?.() },
    { dispose: () => clearInterval(clock) },
    vscode.window.onDidChangeActiveTextEditor((e) => {
      const p = e === undefined ? undefined : deps.pathOf(e.document.uri);
      if (p !== undefined) focus = p;
      later();
    }),
    vscode.window.tabGroups.onDidChangeTabs(later),
    { dispose: () => timer !== undefined && clearTimeout(timer) },
  );
  return { watch };
}
