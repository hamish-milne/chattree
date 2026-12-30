import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  droppedUris,
  parseSessionIntent,
  SessionPanelModel,
  type PanelRow,
  type PanelState,
  type SessionIntent,
} from "../../ui/model/session-panel.ts";

const row = (o: Partial<PanelRow>): PanelRow => ({
  key: "e1",
  kind: "user",
  path: "a.ts",
  at: 1,
  added: 1,
  removed: 0,
  text: "x",
  line: 4,
  member: true,
  inWindow: false,
  point: 1,
  ...o,
});
const state = (o: Partial<PanelState>): PanelState => ({
  active: "a.ts",
  session: { id: "s", paused: false },
  files: [{ path: "a.ts", name: "a.ts", open: true }],
  rows: [],
  hidden: 0,
  addable: [{ path: "b.ts", name: "b.ts", open: true }],
  several: { ok: true },
  ...o,
});
const made = () => {
  const sent: SessionIntent[] = [];
  return { sent, m: new SessionPanelModel((i) => sent.push(i)) };
};

describe("SessionPanelModel", () => {
  it("boxes the first to the last row of the window", () => {
    const { m } = made();
    m.apply({
      type: "sessions.state",
      state: state({ rows: [row({}), row({ inWindow: true }), row({ kind: "join" }), row({ inWindow: true }), row({})] }),
    });
    assert.deepEqual(m.box.value, { from: 1, to: 3 });
    m.apply({ type: "sessions.state", state: state({ rows: [row({})] }) });
    assert.equal(m.box.value, undefined);
  });

  it("says why a file cannot be added, in the order that matters", () => {
    const { m } = made();
    m.apply({ type: "sessions.state", state: state({ session: undefined }) });
    assert.match(m.addReason.value ?? "", /Edit this file first/);
    m.apply({ type: "sessions.state", state: state({ several: { ok: false, reason: "no model" } }) });
    assert.match(m.addReason.value ?? "", /no model/);
    m.apply({ type: "sessions.state", state: state({ addable: [] }) });
    assert.match(m.addReason.value ?? "", /No other file/);
    m.apply({ type: "sessions.state", state: state({}) });
    assert.equal(m.addReason.value, undefined);
    assert.equal(m.canAdd.value, true);
  });

  it("sends what the person did, and nothing for a row that has no point", () => {
    const { m, sent } = made();
    m.revert(row({ point: undefined }));
    m.revert(row({ point: 3 }));
    m.reveal(row({}));
    m.reveal(row({ kind: "start", line: 0, path: "" }));
    m.toggleMenu();
    m.add("b.ts");
    m.drop([]);
    m.drop(["file:///x"]);
    assert.deepEqual(sent, [
      { type: "sessions.revert", point: 3 },
      { type: "sessions.reveal", path: "a.ts", line: 4 },
      { type: "sessions.add", path: "b.ts" },
      { type: "sessions.drop", uris: ["file:///x"] },
    ]);
    assert.equal(m.menuOpen.value, false, "choosing a file closes the list");
  });

  it("ignores events that are not its own", () => {
    const { m } = made();
    m.apply({ type: "graph.repos" });
    assert.equal(m.state.value, undefined);
  });
});

describe("parseSessionIntent", () => {
  it("takes the intents the view posts and nothing else", () => {
    assert.deepEqual(parseSessionIntent({ type: "sessions.revert", point: 0 }), { type: "sessions.revert", point: 0 });
    assert.deepEqual(parseSessionIntent({ type: "sessions.add", path: "a.ts" }), { type: "sessions.add", path: "a.ts" });
    assert.deepEqual(parseSessionIntent({ type: "sessions.drop", uris: ["file:///a"] }), { type: "sessions.drop", uris: ["file:///a"] });
    for (const bad of [
      null,
      "x",
      { type: "sessions.revert", point: -1 },
      { type: "sessions.revert", point: 1.5 },
      { type: "sessions.revert", point: "1" },
      { type: "sessions.add" },
      { type: "sessions.drop", uris: [1] },
      { type: "sessions.nope" },
      { type: "thread.new" },
    ])
      assert.equal(parseSessionIntent(bad), undefined, JSON.stringify(bad));
  });
});

describe("droppedUris", () => {
  const data = (m: Record<string, string>) => ({ getData: (k: string) => m[k] ?? "" });
  it("reads the explorer's list, then a URI list, then text", () => {
    assert.deepEqual(droppedUris(data({ resourceurls: '["file:///a","file:///b"]' })), ["file:///a", "file:///b"]);
    assert.deepEqual(droppedUris(data({ "text/uri-list": "file:///a\r\n# c\r\nhttps://x" })), ["file:///a"]);
    assert.deepEqual(droppedUris(data({ "text/plain": "file:///a\nnot a file" })), ["file:///a"]);
    assert.deepEqual(droppedUris(data({ resourceurls: "{" })), []);
  });
});
