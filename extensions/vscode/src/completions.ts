/**
 * Code completion in the editor: ghost text for a pause in typing and for "complete here", and a preview of a next edit or a rewrite that is
 * not at the cursor (which the stable inline API cannot show: see docs/parking-lot.md, "The VS Code probe"). Everything that is not the editor
 * is in `app/inline-session.ts` and `app/completions.ts`; this file turns VS Code's events into their calls, and what they return into
 * what is on screen.
 */
import * as vscode from "vscode";
import { nodeHost } from "chattree/hosts/node";
import { createCompletionService, type CompletionService } from "chattree/app/completions";
import { InlineSession, type DocState } from "chattree/app/inline-session";
import { loadSettings } from "chattree/app/settings";
import { type SuggestMode, type Suggestion, type TextEdit } from "chattree/providers/completion";

const PENDING = "chattree.pendingEdit";

interface Pending {
  uri: vscode.Uri;
  /** The text of the file when the edit was made: the edit is only offered while it is still this. */
  text: string;
  edits: TextEdit[];
}

const watched = (d: vscode.TextDocument): boolean => d.uri.scheme === "file" || d.uri.scheme === "untitled";

export function registerCompletions(context: vscode.ExtensionContext, log: vscode.LogOutputChannel): void {
  const host = nodeHost();
  let service: CompletionService | undefined;
  let session: InlineSession | undefined;
  let told = false;

  const enabled = (): boolean => vscode.workspace.getConfiguration("chattree").get<boolean>("completions.enabled", true);

  /** Fails once, in words, and then quietly: a request to a model that is not running is made at every pause. */
  const failed = (e: unknown): void => {
    const message = e instanceof Error ? e.message : String(e);
    log.error(`completion: ${message}`);
    if (told) return;
    told = true;
    void vscode.window.showWarningMessage(`chattree completions: ${message}`);
  };

  const ready = loadSettings({ host, env: process.env }).then(
    (settings) => {
      service = createCompletionService({ host, env: process.env, settings });
      if (!service.configured) {
        log.info("completions: the settings have no `completions:` section, so none are offered");
        return;
      }
      session = new InlineSession(service, {
        repo: vscode.workspace.workspaceFolders?.[0]?.name,
        notes: undefined,
      });
      log.info("completions: ready");
    },
    (e: unknown) => failed(e),
  );

  // The text of each open file as it was before the last change: the history is made of whole texts, which an editor's change event does not give.
  const texts = new Map<string, string>();
  const remember = (d: vscode.TextDocument): void => {
    if (watched(d)) texts.set(d.uri.toString(), d.getText());
  };
  vscode.workspace.textDocuments.forEach(remember);

  const rel = (uri: vscode.Uri): string => vscode.workspace.asRelativePath(uri, false);
  const stateOf = (d: vscode.TextDocument, at: vscode.Position): DocState => ({
    path: rel(d.uri),
    text: d.getText(),
    cursor: d.offsetAt(at),
  });

  // ---- a next edit or a rewrite, not at the cursor: a preview, taken with a key ---------------------------------------------------

  let pending: Pending | undefined;
  const removed = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("diffEditor.removedTextBackground"),
    textDecoration: "line-through",
  });
  const added = vscode.window.createTextEditorDecorationType({});
  const clearPending = (): void => {
    pending = undefined;
    void vscode.commands.executeCommand("setContext", PENDING, false);
    for (const e of vscode.window.visibleTextEditors) {
      e.setDecorations(removed, []);
      e.setDecorations(added, []);
    }
  };
  const showPending = (editor: vscode.TextEditor, edits: TextEdit[]): void => {
    clearPending();
    const d = editor.document;
    pending = { uri: d.uri, text: d.getText(), edits };
    editor.setDecorations(
      removed,
      edits.filter((e) => e.end > e.start).map((e) => new vscode.Range(d.positionAt(e.start), d.positionAt(e.end))),
    );
    editor.setDecorations(
      added,
      edits
        .filter((e) => e.text !== "")
        .map((e) => ({
          range: new vscode.Range(d.positionAt(e.end), d.positionAt(e.end)),
          renderOptions: {
            after: {
              contentText: e.text.replace(/\n/g, "⏎"),
              color: new vscode.ThemeColor("editorGhostText.foreground"),
              backgroundColor: new vscode.ThemeColor("diffEditor.insertedTextBackground"),
            },
          },
        })),
    );
    const first = edits[0];
    if (first !== undefined) {
      const at = new vscode.Range(d.positionAt(first.start), d.positionAt(first.start));
      editor.revealRange(at, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    void vscode.commands.executeCommand("setContext", PENDING, true);
  };
  const apply = async (editor: vscode.TextEditor, edits: readonly TextEdit[]): Promise<boolean> => {
    const d = editor.document;
    return editor.edit((b) => {
      for (const e of edits) b.replace(new vscode.Range(d.positionAt(e.start), d.positionAt(e.end)), e.text);
    });
  };

  // ---- the inline provider: a pause, or "complete here" ---------------------------------------------------------------------------

  const ask = async (
    doc: vscode.TextDocument,
    at: vscode.Position,
    mode: SuggestMode,
    token: vscode.CancellationToken,
    more: { instruction?: string; selection?: { start: number; end: number } } = {},
  ): Promise<Suggestion | undefined> => {
    await ready;
    if (session === undefined || !enabled()) return undefined;
    const stop = new AbortController();
    token.onCancellationRequested(() => stop.abort());
    try {
      const made = await session.suggest(stateOf(doc, at), mode, { signal: stop.signal, ...more });
      if (made !== undefined && made.problems.length > 0) log.debug(`completion (${made.format}): ${made.problems.join("; ")}`);
      if (made?.timings !== undefined) log.debug(`completion ${mode} ${made.format}: ${JSON.stringify(made.timings)}`);
      return made;
    } catch (e) {
      failed(e);
      return undefined;
    }
  };

  context.subscriptions.push(
    removed,
    added,
    vscode.languages.registerInlineCompletionItemProvider(
      { pattern: "**" },
      {
        async provideInlineCompletionItems(doc, position, ctx, token) {
          if (!watched(doc)) return undefined;
          const mode: SuggestMode = ctx.triggerKind === vscode.InlineCompletionTriggerKind.Invoke ? "complete" : "auto";
          const made = await ask(doc, position, mode, token);
          if (made === undefined || token.isCancellationRequested) return undefined;
          const cursor = doc.offsetAt(position);
          // Ghost text can only insert at the cursor. An edit that is anywhere else is a preview, shown with the key to take it.
          const here = made.edits.find((e) => e.start === cursor && e.end === cursor);
          if (here !== undefined) return [new vscode.InlineCompletionItem(here.text, new vscode.Range(position, position))];
          const editor = vscode.window.activeTextEditor;
          if (made.edits.length > 0 && editor?.document === doc) showPending(editor, made.edits);
          return undefined;
        },
      },
    ),
    vscode.commands.registerCommand("chattree.complete", () => vscode.commands.executeCommand("editor.action.inlineSuggest.trigger")),
    vscode.commands.registerCommand("chattree.nextEdit", async () => {
      const editor = vscode.window.activeTextEditor;
      if (editor === undefined || !watched(editor.document)) return;
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "chattree: next edit", cancellable: true },
        async (_p, token) => {
          const made = await ask(editor.document, editor.selection.active, "next_edit", token);
          if (made === undefined || token.isCancellationRequested) return;
          if (made.edits.length === 0) void vscode.window.setStatusBarMessage("chattree: no next edit", 3000);
          else showPending(editor, made.edits);
        },
      );
    }),
    vscode.commands.registerCommand("chattree.rewrite", async () => {
      const editor = vscode.window.activeTextEditor;
      if (editor === undefined || !watched(editor.document)) return;
      const instruction = await vscode.window.showInputBox({
        prompt: "What should change here?",
        placeHolder: "e.g. return early when the list is empty",
      });
      if (instruction === undefined || instruction.trim() === "") return;
      const d = editor.document;
      const sel = editor.selection;
      const selection = sel.isEmpty ? undefined : { start: d.offsetAt(sel.start), end: d.offsetAt(sel.end) };
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "chattree: rewrite", cancellable: true },
        async (_p, token) => {
          const made = await ask(d, sel.active, "rewrite", token, { instruction, ...(selection === undefined ? {} : { selection }) });
          if (made === undefined || token.isCancellationRequested) return;
          if (made.edits.length === 0)
            void vscode.window.showInformationMessage(
              `chattree: nothing to change${made.problems.length > 0 ? ` (${made.problems[0]})` : ""}`,
            );
          else showPending(editor, made.edits);
        },
      );
    }),
    vscode.commands.registerCommand("chattree.acceptEdit", async () => {
      const editor = vscode.window.activeTextEditor;
      const p = pending;
      if (p === undefined || editor === undefined || editor.document.uri.toString() !== p.uri.toString()) return;
      // An edit made for a file that has since changed is not the edit that was shown.
      if (editor.document.getText() !== p.text) return clearPending();
      clearPending();
      if (!(await apply(editor, p.edits))) return;
      // The cursor goes to the end of the last thing written.
      let shift = 0;
      let end = 0;
      for (const e of p.edits) {
        end = e.start + shift + e.text.length;
        shift += e.text.length - (e.end - e.start);
      }
      const at = editor.document.positionAt(end);
      editor.selection = new vscode.Selection(at, at);
    }),
    vscode.commands.registerCommand("chattree.dismissEdit", () => {
      clearPending();
      session?.dismissed();
    }),
    // The history: every change to a file, as its whole text before and after.
    vscode.workspace.onDidOpenTextDocument(remember),
    vscode.workspace.onDidCloseTextDocument((d) => texts.delete(d.uri.toString())),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!watched(e.document) || e.contentChanges.length === 0) return;
      const key = e.document.uri.toString();
      const before = texts.get(key);
      const after = e.document.getText();
      texts.set(key, after);
      if (before !== undefined) session?.edited(rel(e.document.uri), before, after);
      // The edit on show was for the text as it was.
      if (pending?.uri.toString() === key && pending.text !== after) clearPending();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => clearPending()),
  );
}
