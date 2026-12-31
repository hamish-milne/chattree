import { realpathSync } from "node:fs";
import { join } from "node:path";
import { browser, expect, $ } from "@wdio/globals";
import { attachSetting } from "./attach-setting.mts";
import { enterShowing, leave } from "./webviews.mts";

describe("the repository, moved and renamed since its quick start", () => {
  it("finds its conversation through the setting that moved with it, and links the code again", async () => {
    const scratch = process.env["CHATTREE_E2E_SCRATCH"] ?? "";
    const moved = join(scratch, "moved", "renamed-repo");
    const workbench = await browser.getWorkbench();
    const bar = await workbench.getActivityBar();
    await (await bar.getViewControl("chattree"))?.openView();
    await enterShowing(workbench, "main", 30_000);
    await expect($("body")).not.toHaveText(expect.stringContaining("Initialize in"));
    await leave();

    // The conversation's link to the code now points at the new place.
    const project = attachSetting(join(moved, ".vscode", "settings.json"))["."] ?? "";
    await browser.waitUntil(
      async () => {
        try {
          return realpathSync(join(project, "code")) === realpathSync(moved);
        } catch {
          return false;
        }
      },
      { timeout: 15_000, timeoutMsg: "the link was not made again at the new path" },
    );
  });
});
