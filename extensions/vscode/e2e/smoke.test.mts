import { browser, expect } from "@wdio/globals";
import { enterShowing, leave } from "./webviews.mts";

describe("chattree in VS Code", () => {
  it("shows the thread graph in the side bar", async () => {
    const workbench = await browser.getWorkbench();
    const bar = await workbench.getActivityBar();
    const control = await bar.getViewControl("chattree");
    await control?.openView();

    // The trunk of the conversation `init` made.
    await enterShowing(workbench, "main");
    await expect($("body")).toHaveText(expect.stringContaining("main"));
    await leave();
  });

  it("shows the chat in the panel, asking for a provider", async () => {
    const workbench = await browser.getWorkbench();
    await workbench.executeCommand("chattree: Show chat");
    await enterShowing(workbench, "No provider yet");
    await expect($("body")).toHaveText(expect.stringContaining("No provider yet"));
    await leave();
  });
});
