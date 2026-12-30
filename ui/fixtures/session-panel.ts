/** A session as the edit-session panel is told of it, for the preview and for looking at the view's states. */
import type { PanelRow, PanelState } from "../model/session-panel.ts";

const row = (key: string, kind: PanelRow["kind"], path: string, agoS: number, o: Partial<PanelRow> = {}): PanelRow => ({
  key,
  kind,
  path,
  at: Date.now() - agoS * 1000,
  added: 1,
  removed: 0,
  text: "",
  line: 1,
  member: true,
  inWindow: false,
  point: 1,
  ...o,
});

export const SESSION_PANEL: PanelState = {
  active: "src/app.ts",
  session: { id: "s", paused: false },
  files: [
    { path: "src/app.ts", name: "app.ts", open: true },
    { path: "src/util.ts", name: "util.ts", open: true },
    { path: "test/app.test.ts", name: "app.test.ts", open: false },
  ],
  rows: [
    row("e9", "user", "src/app.ts", 4, {
      added: 1,
      removed: 1,
      text: "const total = sum(items, tax)",
      line: 12,
      inWindow: true,
      point: undefined,
    }),
    row("e8", "assistant", "src/app.ts", 20, { added: 3, text: "function sum(a, b) {", line: 8, inWindow: true }),
    row("m1", "join", "src/util.ts", 45, { added: 0, line: 0, inWindow: true, point: undefined }),
    row("e7", "user", "src/util.ts", 70, { added: 2, removed: 1, text: "export const tax = 0.2", line: 3, inWindow: true }),
    row("e6", "revert", "src/app.ts", 200, { added: 5, removed: 5, text: "import { sum } from './util'" }),
    row("e5", "external", "src/app.ts", 900, { added: 12, removed: 4, text: "// regenerated" }),
    row("m0", "leave", "test/old.ts", 1500, { added: 0, line: 0, point: undefined }),
    row("e4", "user", "test/old.ts", 2000, { text: "it('works')", line: 30, member: false, point: undefined }),
    row("e1", "user", "src/app.ts", 4000, { text: "export {}" }),
    row("start", "start", "", 0, { added: 0, line: 0, at: 0, point: 0 }),
  ],
  hidden: 0,
  addable: [{ path: "src/other.ts", name: "other.ts", open: true }],
  several: { ok: true },
};
