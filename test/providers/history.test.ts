import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EditHistory, recentChangeOf } from "../../providers/completion/index.ts";

describe("EditHistory", () => {
  it("makes typing in one place one change", () => {
    const h = new EditHistory();
    h.record("a.ts", "x\ny\nz", "x\nyo\nz", 0);
    h.record("a.ts", "x\nyo\nz", "x\nyou\nz", 100);
    h.record("a.ts", "x\nyou\nz", "x\nyour\nz", 200);
    assert.deepEqual(h.changes(300), [{ path: "a.ts", start: 2, end: 2, original: "y", updated: "your", source: "user" }]);
  });

  it("starts a new change for an edit elsewhere, or after a pause", () => {
    const h = new EditHistory();
    h.record("a.ts", "1\n2\n3\n4\n5\n6", "1x\n2\n3\n4\n5\n6", 0);
    h.record("a.ts", "1x\n2\n3\n4\n5\n6", "1x\n2\n3\n4\n5\n6x", 100);
    h.record("a.ts", "1x\n2\n3\n4\n5\n6x", "1x\n2\n3\n4\n5\n6xy", 5000);
    assert.deepEqual(
      h.changes(5100).map((c) => c.start),
      [1, 6, 6],
    );
  });

  it("drops a change the next one undoes", () => {
    const h = new EditHistory();
    h.record("a.ts", "a", "ab", 0);
    h.record("a.ts", "ab", "a", 100);
    assert.deepEqual(h.changes(200), []);
  });

  it("keeps the changes of a suggestion apart from the person's, and says who made each", () => {
    const h = new EditHistory();
    h.record("a.ts", "a", "ab", 0);
    h.record("a.ts", "ab", "abc", 100, "suggestion");
    assert.deepEqual(
      h.changes(200).map((c) => c.source),
      ["user", "suggestion"],
    );
  });

  it("keeps only the latest few, and forgets the old", () => {
    const h = new EditHistory({ max: 2, maxAgeMs: 1000 });
    let t = "";
    for (let i = 0; i < 4; i++) {
      h.record("a.ts", t, `${t}${i}\n`, i * 5000);
      t = `${t}${i}\n`;
    }
    assert.equal(h.changes(15_500).length, 1);
    assert.equal(h.before("a.ts"), "0\n1\n2\n");
  });

  it("numbers the lines as the bench does", () => {
    assert.deepEqual(recentChangeOf("p", "a\nb\nc", "a\nB\nc"), { path: "p", start: 2, end: 2, original: "b", updated: "B" });
  });
});
