/**
 * "chattree: Enable inline edits": the editor's proposed inline-edit API is used only by an extension that is listed in `enable-proposed-api` in
 * the editor's runtime arguments (`argv.json`), whatever its own manifest says (see docs/completion-bench.md, "The VS Code probe"). This puts the extension there, after
 * showing exactly what will be written, and asks for a restart, which the editor needs to read the file again.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as vscode from "vscode";
import { enableProposedApi } from "chattree/app/argv-json";

/** The folder where each build of the editor keeps `argv.json`, by the name it gives itself. */
const DATA_FOLDERS: Record<string, string> = {
  "Visual Studio Code": ".vscode",
  "Visual Studio Code - Insiders": ".vscode-insiders",
  "Visual Studio Code - Exploration": ".vscode-exploration",
  VSCodium: ".vscode-oss",
  "VSCodium - Insiders": ".vscodium-insiders",
  "Code - OSS": ".vscode-oss",
  Cursor: ".cursor",
  Windsurf: ".windsurf",
};

/** Where this editor's `argv.json` is, or undefined for a build whose folder is not known. */
export function argvPath(): string | undefined {
  const portable = process.env["VSCODE_PORTABLE"];
  if (portable !== undefined && portable !== "") return join(portable, "argv.json");
  const folder = DATA_FOLDERS[vscode.env.appName];
  return folder === undefined ? undefined : join(homedir(), folder, "argv.json");
}

export function registerEnableInlineEdits(context: vscode.ExtensionContext, log: vscode.LogOutputChannel, isOn: () => boolean): void {
  const id = context.extension.id.toLowerCase();
  context.subscriptions.push(
    vscode.commands.registerCommand("chattree.enableInlineEdits", async () => {
      log.info("command enable inline edits");
      if (!__PROPOSED__) {
        void vscode.window.showInformationMessage(
          "chattree: this build was made without the proposed inline-edit API, so there is nothing to enable.",
        );
        return;
      }
      if (isOn()) {
        void vscode.window.showInformationMessage("chattree: inline edits are already on in this window.");
        return;
      }
      const path = argvPath();
      const fallback = (why: string): void => {
        log.warn(`enable inline edits: ${why}`);
        void vscode.window
          .showWarningMessage(
            `chattree: ${why} Add "enable-proposed-api": ["${id}"] to the runtime arguments yourself, then restart VS Code.`,
            "Open runtime arguments",
          )
          .then((pick) => (pick === undefined ? undefined : vscode.commands.executeCommand("workbench.action.configureRuntimeArguments")));
      };
      if (path === undefined) return fallback(`this editor (${vscode.env.appName}) keeps its runtime arguments somewhere I do not know.`);
      let text = "";
      let exists = true;
      try {
        text = await readFile(path, "utf8");
      } catch (e) {
        if (Reflect.get(Object(e), "code") !== "ENOENT") return fallback(`${path} could not be read (${String(e)}).`);
        exists = false;
      }
      const edit = enableProposedApi(text, id);
      if (edit === undefined) {
        if (text.includes(id)) {
          void vscode.window.showInformationMessage(
            `chattree: ${path} already lists ${id}. Quit VS Code completely and start it again (reloading the window is not enough).`,
          );
          return;
        }
        return fallback(`${path} is not a JSON object I can edit safely.`);
      }
      const detail = [
        `${exists ? "In" : "A new file,"} ${path}:`,
        "",
        edit.comma ? "  + a comma after the last entry" : undefined,
        `  + ${edit.added}`,
        "",
        "The rest of the file is left as it is. This lets chattree use VS Code's proposed inline-edit API, which shows a next edit or a rewrite as an edit " +
          "in place. A proposed API can change or go in any VS Code update, which would turn the inline edits off again; remove the line to undo this.",
      ]
        .filter((l) => l !== undefined)
        .join("\n");
      const pick = await vscode.window.showWarningMessage(
        "Let chattree use VS Code's proposed inline-edit API?",
        { modal: true, detail },
        "Make this change",
      );
      if (pick === undefined) {
        log.info("enable inline edits: declined");
        return;
      }
      try {
        await mkdir(join(path, ".."), { recursive: true });
        await writeFile(path, edit.text, "utf8");
      } catch (e) {
        return fallback(`${path} could not be written (${String(e)}).`);
      }
      log.info(`enable inline edits: wrote ${path}`);
      const next = await vscode.window.showInformationMessage(
        "chattree: done. VS Code reads the file at startup, so quit it completely and start it again.",
        "Quit VS Code",
      );
      if (next !== undefined) void vscode.commands.executeCommand("workbench.action.quit");
    }),
  );
}
