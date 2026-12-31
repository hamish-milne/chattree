/**
 * Code completion in the editor: ghost text for a pause in typing and for "complete here", and a preview of a next edit or a rewrite that is
 * not at the cursor (which the stable inline API cannot show: see docs/completion-bench.md, "The VS Code probe"). Everything that is not the editor
 * is in `app/inline-session.ts` and `app/completions.ts`; this file turns VS Code's events into their calls, and what they return into
 * what is on screen.
 */
import * as vscode from "vscode";
import { registerEnableInlineEdits } from "./inline-edits.ts";
import { registerSessions } from "./sessions.ts";
import { registerSessionsPanel } from "./sessions-panel.ts";
import { nodeHost } from "chattree/hosts/node";
import { createCompletionService, type CompletionService } from "chattree/app/completions";
import { InlineSession, type DocState } from "chattree/app/inline-session";
import { SessionStore } from "chattree/app/session-store";
import { SessionRegistry } from "chattree/app/sessions";
import { loadSettings } from "chattree/app/settings";
import { diffEdits, joinEdits, type SuggestMode, type Suggestion, type TextEdit } from "chattree/providers/completion";

const PENDING = "chattree.pendingEdit";

interface Pending {
  uri: vscode.Uri;
  /** The text of the file when the edit was made: the edit is only offered while it is still this. */
  text: string;
  edits: TextEdit[];
}

/** Our own preview is one line of decoration: the first line, and how many more there are. */
const preview = (text: string): string => {
  const [first = "", ...more] = text.split("\n");
  return more.length === 0 ? first : `${first} ⏎ (+${more.length} line${more.length === 1 ? "" : "s"})`;
};

const watched = (d: vscode.TextDocument): boolean => d.uri.scheme === "file" || d.uri.scheme === "untitled";

/** A file with more text than this is not kept in a session: each change holds the whole text, and a file this big is not being edited by hand. */
const MAX_TRACKED_CHARS = 1_000_000;

/** What is left to do when the editor closes. */
export interface CompletionsHandle {
  /** Write what the edit sessions have not yet written, and stop. */
  shutdown(): Promise<void>;
}

export function registerCompletions(context: vscode.ExtensionContext, log: vscode.LogOutputChannel): CompletionsHandle {
  const host = nodeHost();
  let service: CompletionService | undefined;
  let session: InlineSession | undefined;
  let told = false;

  /** The proposed inline-edit API: built in, and asked for by the manifest (an extension that touches it without asking is refused whole). */
  const asked: unknown = Reflect.get(Object(context.extension.packageJSON), "enabledApiProposals");
  const inlineEdits = __PROPOSED__ && Array.isArray(asked) && asked.includes("inlineCompletionsAdditions");

  registerEnableInlineEdits(context, log, () => inlineEdits);

  // A file goes by its path in the workspace in a session: with several folders open the path starts with the folder's name, so two folders'
  // `src/index.ts` are two files (the editor's own rule; a file outside every folder goes by its whole path). A file that has not been saved has
  // no place in storage, so its session is not kept.
  const untitled = new Set<string>();
  const rel = (uri: vscode.Uri): string => vscode.workspace.asRelativePath(uri);
  const pathOf = (uri: vscode.Uri): string | undefined => {
    if (uri.scheme === "file") return rel(uri);
    if (uri.scheme !== "untitled") return undefined;
    untitled.add(uri.path);
    return uri.path;
  };
  const sessionsUi = registerSessions(context, log, {
    inline: () => session,
    multiFile: () => service?.multiFile() ?? { ok: false, reason: "completions are not set up" },
    pathOf,
  });
  const panel = registerSessionsPanel(context, log, {
    inline: () => session,
    multiFile: () => service?.multiFile() ?? { ok: false, reason: "completions are not set up" },
    pathOf,
    sessions: sessionsUi,
  });

  const enabled = (): boolean => vscode.workspace.getConfiguration("chattree").get<boolean>("completions.enabled", true);

  /** Fails once, in words, and then quietly: a request to a model that is not running is made at every pause. */
  const failed = (e: unknown): void => {
    const message = e instanceof Error ? e.message : String(e);
    log.error(`completion: ${message}`);
    if (told) return;
    told = true;
    void vscode.window.showWarningMessage(`chattree completions: ${message}`);
  };

  /** The sessions as they were kept in the workspace's storage; if they cannot be read, new ones in memory only. */
  let registry: SessionRegistry | undefined;
  const keptSessions = async (): Promise<SessionRegistry> => {
    const options = { persist: (p: string) => !untitled.has(p) };
    try {
      const dir = vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, "edit-sessions").fsPath;
      const store = new SessionStore(host, dir, {
        onError: (e) => log.warn(`edit sessions: could not write to ${dir}: ${e instanceof Error ? e.message : String(e)}`),
      });
      registry = await SessionRegistry.restore({ ...options, store });
      log.info(`edit sessions: ${registry.sessions().length} restored from ${dir}`);
    } catch (e) {
      log.warn(`edit sessions: not kept on disk (${e instanceof Error ? e.message : String(e)})`);
      registry = new SessionRegistry();
    }
    return registry;
  };

  const ready = loadSettings({ host, env: process.env }).then(
    async (settings) => {
      service = createCompletionService({ host, env: process.env, settings });
      if (!service.configured) {
        log.info("completions: the settings have no `completions:` section, so none are offered");
        return;
      }
      const sessions = await keptSessions();
      session = new InlineSession(service, {
        repo: vscode.workspace.workspaceFolders?.[0]?.name,
        notes: undefined,
        sessions,
        members: sessionsUi.memberFiles,
      });
      // What was open before the sessions were read: each file's session is taken up again, and a file that is not as it was left is noted.
      for (const d of vscode.workspace.textDocuments) {
        const path = watched(d) ? pathOf(d.uri) : undefined;
        if (path !== undefined) sessions.opened(path, d.getText());
      }
      sessionsUi.watch();
      panel.watch();
      if (__PROPOSED__ && !inlineEdits) {
        // VS Code takes `enabledApiProposals` out of an extension it has not been told to allow (the dev host of a stable release does not).
        log.warn(
          "completions: inline edits are off, so a next edit or rewrite is shown with a simple preview (run: chattree: Enable inline edits)",
        );
        void vscode.window
          .showInformationMessage(
            "chattree: next edits and rewrites need VS Code's proposed inline-edit API, which is not enabled for this extension.",
            "Enable inline edits",
          )
          .then((pick) => (pick === undefined ? undefined : vscode.commands.executeCommand("chattree.enableInlineEdits")));
      }
      log.info(`completions: ready (inline edits ${inlineEdits ? "on" : "off"}; set the log level to Debug for every request)`);
    },
    (e: unknown) => failed(e),
  );

  // The text of each open file as it was before the last change: the history is made of whole texts, which an editor's change event does not give.
  const texts = new Map<string, string>();
  const remember = (d: vscode.TextDocument): void => {
    if (watched(d)) texts.set(d.uri.toString(), d.getText());
  };
  vscode.workspace.textDocuments.forEach(remember);

  const stateOf = (d: vscode.TextDocument, at: vscode.Position): DocState => ({
    path: pathOf(d.uri) ?? rel(d.uri),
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
              contentText: preview(e.text),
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

  /** What a command asked the next provider call for. */
  let asking: { mode: SuggestMode; more: { instruction?: string; selection?: { start: number; end: number } }; at: number } | undefined;
  const trigger = (mode: SuggestMode, more: NonNullable<typeof asking>["more"] = {}): Thenable<unknown> => {
    asking = { mode, more, at: Date.now() };
    return vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  };

  /**
   * A suggestion as the editor shows it: an insertion at the cursor is ghost text; any other edit is an inline edit (the editor draws the lines
   * it changes, and Tab takes it) where the editor's proposed API is built in, and otherwise a preview of ours, taken with Tab and dropped with Esc.
   */
  const present = (doc: vscode.TextDocument, position: vscode.Position, made: Suggestion): vscode.InlineCompletionItem[] | undefined => {
    const cursor = doc.offsetAt(position);
    const items: vscode.InlineCompletionItem[] = [];
    const elsewhere: TextEdit[] = [];
    // An insertion at the cursor is ghost text; the rest is one change, shown as one (the editor pages through items, as if they were alternatives).
    const rest: TextEdit[] = [];
    for (const e of made.edits) {
      if (e.start === cursor && e.end === cursor) items.push(new vscode.InlineCompletionItem(e.text, new vscode.Range(position, position)));
      else rest.push(e);
    }
    const joined = joinEdits(doc.getText(), rest);
    for (const e of joined === undefined ? [] : [joined]) {
      const item = new vscode.InlineCompletionItem(e.text, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)));
      if (inlineEdits) {
        item.isInlineEdit = true;
        // The editor shows an inline edit only while the cursor is in this range. A next edit is somewhere else by nature, so the range is the whole
        // file: the cursor's own line (which the probe used) hides an automatic suggestion for any other line until the cursor goes there.
        item.showRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
        items.push(item);
      } else elsewhere.push(...diffEdits(doc.getText(), e));
    }
    const editor = vscode.window.activeTextEditor;
    if (elsewhere.length > 0 && editor?.document === doc) showPending(editor, elsewhere);
    return items.length > 0 ? items : undefined;
  };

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
    const say = (line: string): void => log.debug(line);
    const began = Date.now();
    say(`completion ${mode} requested: ${stateOf(doc, at).path} at ${doc.offsetAt(at)}`);
    try {
      const made = await session.suggest(stateOf(doc, at), mode, { signal: stop.signal, ...more });
      if (made === undefined) say(`completion ${mode}: replaced by a newer request or stopped`);
      else {
        say(
          `completion ${mode} (${made.format}, ${Date.now() - began} ms): ${made.edits.length} edit${made.edits.length === 1 ? "" : "s"}${
            made.problems.length > 0 ? `; ${made.problems.join("; ")}` : ""
          }`,
        );
        if (made.timings !== undefined) log.debug(`  timings ${JSON.stringify(made.timings)}`);
        if (made.raw !== undefined) log.debug(`  model wrote ${JSON.stringify(made.raw)}`);
        log.debug(`  edits ${JSON.stringify(made.edits)}`);
      }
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
          // A command (next edit, rewrite) asks for its own kind of suggestion through the same trigger, for the editor to show.
          // It stays until it has been answered: the editor may call the provider again before it has.
          const wanted = asking !== undefined && Date.now() - asking.at < 5000 ? asking : undefined;
          const mode: SuggestMode = wanted?.mode ?? (ctx.triggerKind === vscode.InlineCompletionTriggerKind.Invoke ? "complete" : "auto");
          log.debug(
            `provider called: ${mode}, trigger ${ctx.triggerKind === vscode.InlineCompletionTriggerKind.Invoke ? "invoke" : "automatic"}, line ${position.line}, suggest widget ${ctx.selectedCompletionInfo === undefined ? "closed" : "open"}`,
          );
          const made = await ask(doc, position, mode, token, wanted?.more);
          if (made === undefined || token.isCancellationRequested) {
            log.debug(`provider: ${made === undefined ? "no suggestion" : "cancelled"}`);
            return undefined;
          }
          if (wanted !== undefined && asking === wanted) asking = undefined;
          const items = present(doc, position, made);
          log.debug(
            `provider returns ${items?.length ?? 0} item(s): ${JSON.stringify(
              items?.map((i) => ({ range: i.range && [i.range.start.line, i.range.end.line], inlineEdit: i.isInlineEdit === true })),
            )}`,
          );
          if (wanted !== undefined && items === undefined) {
            // A command that gets nothing back says so: silence looks like a command that did nothing.
            const why = made.problems[0] ?? "the model suggested no change";
            void vscode.window.setStatusBarMessage(
              `chattree: ${mode === "rewrite" ? "nothing to rewrite" : "no next edit"} (${why})`,
              6000,
            );
          }
          return items === undefined ? undefined : new vscode.InlineCompletionList(items);
        },
        // What the editor did with what was returned (the proposal's lifecycle calls), for the log: they say why a suggestion that was made is not on screen.
        ...(inlineEdits
          ? {
              handleDidShowCompletionItem: (item: vscode.InlineCompletionItem) =>
                log.debug(`editor showed an item${item.isInlineEdit === true ? " (inline edit)" : ""}`),
              handleEndOfLifetime: (item: vscode.InlineCompletionItem, reason: vscode.EndOfLife) =>
                log.debug(
                  `item ended: ${["accepted", "rejected", "ignored"][reason.kind] ?? reason.kind}${
                    reason.kind === 2
                      ? ` (superseded: ${reason.supersededBy !== undefined}, typing disagreed: ${reason.userTypingDisagreed === true})`
                      : ""
                  }${item.isInlineEdit === true ? ", an inline edit" : ""}`,
                ),
              handleListEndOfLifetime: (_list: vscode.InlineCompletionList, reason: vscode.EndOfLife) =>
                log.debug(`list ended: ${["other", "empty", "cancelled", "lost a race", "not taken"][reason.kind] ?? reason.kind}`),
            }
          : {}),
      },
    ),
    vscode.commands.registerCommand("chattree.complete", () => {
      log.info("command complete");
      return vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
    }),
    vscode.commands.registerCommand("chattree.nextEdit", async () => {
      const editor = vscode.window.activeTextEditor;
      log.info(`command next edit (${editor === undefined ? "no editor" : editor.document.uri.scheme})`);
      if (editor === undefined || !watched(editor.document)) return;
      if (inlineEdits) {
        await trigger("next_edit");
        return;
      }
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
      log.info(`command rewrite: ${instruction === undefined ? "cancelled" : JSON.stringify(instruction)}`);
      if (instruction === undefined || instruction.trim() === "") return;
      const d = editor.document;
      const sel = editor.selection;
      const selection = sel.isEmpty ? undefined : { start: d.offsetAt(sel.start), end: d.offsetAt(sel.end) };
      const more = { instruction, ...(selection === undefined ? {} : { selection }) };
      if (inlineEdits) {
        await trigger("rewrite", more);
        return;
      }
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: "chattree: rewrite", cancellable: true },
        async (_p, token) => {
          const made = await ask(d, sel.active, "rewrite", token, more);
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
    vscode.workspace.onDidOpenTextDocument((d) => {
      remember(d);
      const path = watched(d) ? pathOf(d.uri) : undefined;
      if (path !== undefined && d.getText().length <= MAX_TRACKED_CHARS) registry?.opened(path, d.getText());
    }),
    // A file or folder moved in the editor keeps its session (a move outside the editor looks like one file gone and another made).
    vscode.workspace.onDidRenameFiles((e) => {
      for (const { oldUri, newUri } of e.files) {
        const from = oldUri.scheme === "file" ? rel(oldUri) : undefined;
        const to = newUri.scheme === "file" ? rel(newUri) : undefined;
        if (from === undefined || to === undefined) continue;
        void registry?.rename(from, to).then((moved) => {
          if (moved) log.info(`edit session: ${from} is now ${to}`);
        });
      }
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      texts.delete(d.uri.toString());
      const path = watched(d) ? pathOf(d.uri) : undefined;
      if (path === undefined) return;
      registry?.closed(path);
      if (d.uri.scheme === "untitled") untitled.delete(path);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (!watched(e.document) || e.contentChanges.length === 0) return;
      const key = e.document.uri.toString();
      const before = texts.get(key);
      const after = e.document.getText();
      texts.set(key, after);
      const path = pathOf(e.document.uri);
      if (before !== undefined && path !== undefined && after.length <= MAX_TRACKED_CHARS) {
        // A change to a file that is not unsaved, and that is not an undo or a redo, is the editor reading it again from disk: a thread, a
        // checkout, a tool. (The person's own typing leaves the file unsaved.)
        const reloaded = !e.document.isDirty && e.reason === undefined;
        const source = session?.edited(path, before, after, reloaded);
        if (source === "assistant") log.debug(`change in ${path} recorded as a suggestion taken`);
        else if (source === "external")
          log.debug(`change in ${path} recorded as from outside the editor (the file was read again from disk)`);
      }
      // The edit on show was for the text as it was.
      if (pending?.uri.toString() === key && pending.text !== after) clearPending();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => clearPending()),
  );
  return {
    shutdown: async () => {
      await registry?.flush(true);
      await registry?.shutdown();
    },
  };
}
