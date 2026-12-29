/**
 * The part of VS Code's proposed `inlineCompletionsAdditions` API that the extension uses (src/vscode-dts/vscode.proposed.inlineCompletionsAdditions.d.ts
 * in the editor's repository): an item that is an edit of the file, anywhere, and not only text at the cursor. It works only where the extension
 * is allowed the proposal (`enabledApiProposals` in package.json, and a development host or `--enable-proposed-api`), which is why the bundle
 * is built with `CHATTREE_PROPOSED_API=0` to do without it.
 */
export {};

declare module "vscode" {
  interface InlineCompletionItem {
    isInlineEdit?: boolean;
    showRange?: Range;
  }
}

declare global {
  /** Replaced when the extension is bundled (`tools/build-extension.mts`). */
  const __PROPOSED__: boolean;
}
