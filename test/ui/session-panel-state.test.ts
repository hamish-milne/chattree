import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { minimalChange, panelState, MAX_ROWS } from "../../ui/controller/session-panel.ts";
import { EditSession } from "../../providers/completion/index.ts";

const ok = { ok: true } as const;
const input = (session: EditSession | undefined, now = 1000) => ({
  active: "a.ts",
  session,
  open: ["a.ts", "b.ts", "c.ts"],
  name: (p: string) => p,
  several: ok,
  now,
});

describe("panelState", () => {
  it("has no rows and no session for a file without one, and offers the open files", () => {
    const s = panelState(input(undefined));
    assert.equal(s.session, undefined);
    assert.deepEqual(s.rows, []);
    assert.equal(s.addable.length, 3);
  });

  it("lists changes newest first, ending with the start, and joins and leaves between the changes they came between", () => {
    const h = new EditSession({ mergeMs: 0 });
    h.adopt("a.ts");
    h.record("a.ts", "a", "ab", 10);
    h.addFile("b.ts", 20);
    h.record("b.ts", "1", "12", 30, "assistant");
    h.removeFile("b.ts", 40);
    const s = panelState(input(h));
    assert.deepEqual(
      s.rows.map((r) => r.kind),
      ["leave", "assistant", "join", "user", "start"],
    );
    assert.deepEqual(
      s.files.map((f) => f.path),
      ["a.ts"],
    );
    assert.deepEqual(
      s.addable.map((f) => f.path),
      ["b.ts", "c.ts"],
    );
  });

  it("says what a change was, which are in the window, and where going back leads", () => {
    const h = new EditSession({ mergeMs: 0, max: 2 });
    h.record("a.ts", "x\ny", "x\nyo\nz", 1);
    h.record("a.ts", "x\nyo\nz", "x\nyo\nz\nw", 2);
    h.record("a.ts", "x\nyo\nz\nw", "x\nyo\nz\nw2", 3);
    const s = panelState(input(h));
    const [top, mid, old, start] = s.rows;
    assert.equal(top?.inWindow, true);
    assert.equal(mid?.inWindow, true);
    assert.equal(old?.inWindow, false);
    assert.equal(top?.point, undefined, "going back to the newest does nothing");
    assert.equal(mid?.point, 2);
    assert.equal(old?.point, 1);
    assert.equal(start?.point, 0);
    assert.deepEqual(
      { added: old?.added, removed: old?.removed, text: old?.text, line: old?.line },
      { added: 2, removed: 1, text: "yo", line: 2 },
    );
  });

  it("does not offer going back to a change of a file that left", () => {
    const h = new EditSession({ mergeMs: 0 });
    h.record("a.ts", "a", "ab", 1);
    h.record("b.ts", "1", "12", 2);
    h.record("a.ts", "ab", "abc", 3);
    h.removeFile("b.ts", 4);
    const b = panelState(input(h)).rows.find((r) => r.path === "b.ts" && r.kind === "user");
    assert.equal(b?.member, false);
    assert.equal(b?.point, undefined);
  });

  it("sends the newest rows only, and says how many it left out", () => {
    const h = new EditSession({ mergeMs: 0 });
    for (let i = 0; i < MAX_ROWS + 5; i++) h.record("a.ts", `t${i}`, `t${i + 1}`, i);
    const s = panelState(input(h));
    assert.equal(s.rows.length, MAX_ROWS + 1);
    assert.equal(s.hidden, 5);
    assert.equal(s.rows.at(-1)?.point, undefined, "the start is not a point it can go back to when older rows are cut");
  });

  it("gives the reason when several files cannot be added", () => {
    const s = panelState({ ...input(undefined), several: { ok: false, reason: "no model" } });
    assert.deepEqual(s.several, { ok: false, reason: "no model" });
  });
});

describe("minimalChange", () => {
  it("is the middle that differs", () => {
    assert.deepEqual(minimalChange("abcXYdef", "abcZdef"), { start: 3, end: 5, text: "Z" });
    assert.deepEqual(minimalChange("abc", "abcd"), { start: 3, end: 3, text: "d" });
    assert.deepEqual(minimalChange("abcd", "abc"), { start: 3, end: 4, text: "" });
    assert.deepEqual(minimalChange("aa", "aaa"), { start: 2, end: 2, text: "a" });
  });
});
