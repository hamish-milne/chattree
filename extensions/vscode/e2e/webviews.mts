import { $, browser } from "@wdio/globals";
import type { WebView, Workbench } from "wdio-vscode-service";

/**
 * Entering a webview by hand. The service's `WebView.open()` and `close()` call `browser.switchToFrame`, which WebdriverIO has
 * deprecated for `switchFrame` (and the service's latest release still does), so the specs switch frames here instead. A webview
 * is an iframe inside an iframe.
 */
export async function enter(view: WebView): Promise<void> {
  await browser.switchFrame(view.elem);
  await view.activeFrame.waitForExist();
  await browser.switchFrame(view.activeFrame);
}

/** Back to the editor, out of any webview. */
export async function leave(): Promise<void> {
  await browser.switchFrame(null);
}

/**
 * Enter the first webview whose page shows `text`, and wait for it as long as it takes: the first webview of a run can take longer
 * than the 5 seconds the service waits for one before it says there are none. There are three views, so the one wanted is found by
 * what it shows, not by its place in the list. The caller is inside the webview when this returns, and calls `leave()` after.
 */
export async function enterShowing(workbench: Workbench, text: string, timeout = 60_000): Promise<void> {
  await browser.waitUntil(
    async () => {
      for (const view of await workbench.getAllWebviews()) {
        try {
          await enter(view);
          if ((await $("body").getText()).includes(text)) return true;
        } catch {
          // Not made yet, or still loading.
        }
        await leave();
      }
      return false;
    },
    { timeout, interval: 500, timeoutMsg: `no webview showed “${text}”` },
  );
}
