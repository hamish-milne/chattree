import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEdits, EditHistory, recentChangeOf, withoutReverts, type RecentChange } from "../../providers/completion/index.ts";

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

describe("withoutReverts", () => {
  /** The file after the person renamed foo to bar in the definition, and the change that made. */
  const text = "function bar(x) {\n  return x;\n}\nfoo(1);\nfoo(2);\n";
  const renamed = (start = 1): RecentChange => ({
    path: "a.ts",
    start,
    end: start,
    original: "function foo(x) {",
    updated: "function bar(x) {",
  });
  /** The edit that sets line `n` (from 1) to `to`. */
  const line = (n: number, to: string) => {
    const lines = text.split("\n");
    const start = lines.slice(0, n - 1).reduce((a, l) => a + l.length + 1, 0);
    return { start, end: start + (lines[n - 1] ?? "").length, text: to };
  };

  it("takes out the edit that puts the old name back, and keeps the call sites", () => {
    const r = withoutReverts(text, [line(1, "function foo(x) {"), line(4, "bar(1);"), line(5, "bar(2);")], [renamed()]);
    assert.deepEqual(r.reverted, [line(1, "function foo(x) {")]);
    assert.equal(applyEdits(text, r.edits), "function bar(x) {\n  return x;\n}\nbar(1);\nbar(2);\n");
  });

  it("goes by the text of the lines, not their numbers", () => {
    const r = withoutReverts(text, [line(1, "function foo(x) {")], [renamed(40)]);
    assert.equal(r.reverted.length, 1);
    assert.deepEqual(r.edits, []);
  });

  it("keeps an edit that makes something new of the line, or has nothing to do with the change", () => {
    const edits = [line(1, "function baz(x) {"), line(2, "  return x + 1;")];
    assert.deepEqual(withoutReverts(text, edits, [renamed()]), {
      edits,
      reverted: [],
    });
    assert.deepEqual(withoutReverts(text, edits, []), { edits, reverted: [] });
  });

  it("splits an edit of several lines, and takes out only the lines that undo the change", () => {
    const whole = {
      start: 0,
      end: text.length - 1,
      text: "function foo(x) {\n  return x;\n}\nbar(1);\nbar(2);",
    };
    const r = withoutReverts(text, [whole], [renamed()]);
    assert.equal(r.reverted.length, 1);
    assert.equal(applyEdits(text, r.reverted), "function foo(x) {\n  return x;\n}\nfoo(1);\nfoo(2);\n");
    assert.equal(applyEdits(text, r.edits), "function bar(x) {\n  return x;\n}\nbar(1);\nbar(2);\n");
  });

  it("takes out an edit of several lines that undoes a change of several lines", () => {
    const two: RecentChange = {
      path: "a.ts",
      start: 1,
      end: 2,
      original: "function foo(x) {\n  return x;",
      updated: "function bar(x) {\n  return x + 1;",
    };
    const r = withoutReverts(
      text.replace("return x;", "return x + 1;"),
      [{ start: 0, end: 33, text: "function foo(x) {\n  return x;" }],
      [two],
    );
    assert.equal(r.reverted.length, 1);
    assert.deepEqual(r.edits, []);
  });

  it("takes out the insertion of lines the person just deleted, and the deletion of lines they just added", () => {
    const gone: RecentChange = {
      path: "a.ts",
      start: 2,
      end: 2,
      original: "  debug(x);",
      updated: "",
    };
    const after = "function f(x) {\n  return x;\n}\n";
    const again = { start: 16, end: 16, text: "  debug(x);\n" };
    assert.equal(withoutReverts(after, [again], [gone]).reverted.length, 1);
    const added: RecentChange = {
      path: "a.ts",
      start: 2,
      end: 2,
      original: "",
      updated: "  return x;",
    };
    assert.equal(withoutReverts(after, [{ start: 16, end: 28, text: "" }], [added]).reverted.length, 1);
    assert.equal(
      withoutReverts(after, [{ start: 16, end: 16, text: "  other();\n" }], [gone]).reverted.length,
      0,
      "other lines are not the deleted ones",
    );
  });

  it("leaves text added at the cursor as it is", () => {
    const e = { start: 17, end: 17, text: " + 1" };
    assert.deepEqual(withoutReverts(text, [e], [renamed()]).edits, [e]);
  });
});
