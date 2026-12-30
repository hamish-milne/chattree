import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EditSession } from "../../providers/completion/index.ts";

describe("EditSession", () => {
  it("makes typing in one place one change", () => {
    const h = new EditSession();
    h.record("a.ts", "x\ny\nz", "x\nyo\nz", 0);
    h.record("a.ts", "x\nyo\nz", "x\nyou\nz", 100);
    h.record("a.ts", "x\nyou\nz", "x\nyour\nz", 200);
    assert.deepEqual(h.changes(300), [{ path: "a.ts", start: 2, end: 2, original: "y", updated: "your", source: "user" }]);
  });

  it("starts a new change for an edit elsewhere, or after a pause", () => {
    const h = new EditSession();
    h.record("a.ts", "1\n2\n3\n4\n5\n6", "1x\n2\n3\n4\n5\n6", 0);
    h.record("a.ts", "1x\n2\n3\n4\n5\n6", "1x\n2\n3\n4\n5\n6x", 100);
    h.record("a.ts", "1x\n2\n3\n4\n5\n6x", "1x\n2\n3\n4\n5\n6xy", 5000);
    assert.deepEqual(
      h.changes(5100).map((c) => c.start),
      [1, 6, 6],
    );
  });

  it("drops a change the next one undoes", () => {
    const h = new EditSession();
    h.record("a.ts", "a", "ab", 0);
    h.record("a.ts", "ab", "a", 100);
    assert.deepEqual(h.changes(200), []);
  });

  it("keeps the changes of a suggestion apart from the person's, and says who made each", () => {
    const h = new EditSession();
    h.record("a.ts", "a", "ab", 0);
    h.record("a.ts", "ab", "abc", 100, "suggestion");
    assert.deepEqual(
      h.changes(200).map((c) => c.source),
      ["user", "suggestion"],
    );
  });

  it("keeps only the latest few, and forgets the old", () => {
    const h = new EditSession({ max: 2, maxAgeMs: 1000 });
    let t = "";
    for (let i = 0; i < 4; i++) {
      h.record("a.ts", t, `${t}${i}\n`, i * 5000);
      t = `${t}${i}\n`;
    }
    assert.equal(h.changes(15_500).length, 1);
    assert.equal(h.before("a.ts"), "0\n1\n2\n");
  });
});

describe("EditSession: the ledger", () => {
  const typed = (h: EditSession, path: string, from: string, to: string, at: number, source?: "user" | "suggestion") =>
    h.record(path, from, to, at, source);

  it("keeps every change in order, with ids that are not reused, beyond what the window shows", () => {
    const h = new EditSession({ max: 2, keep: 3 });
    let t = "";
    for (let i = 0; i < 5; i++) {
      typed(h, "a.ts", t, `${t}${i}\n`, i * 5000);
      t = `${t}${i}\n`;
    }
    assert.deepEqual(
      h.ledger.map((e) => e.id),
      [3, 4, 5],
      "the oldest go when the ledger is full",
    );
    assert.equal(h.changes(25_000).length, 2);
    assert.equal(h.ledger[0]?.before, "0\n1\n");
  });

  it("holds the changes to several files, as they happened", () => {
    const h = new EditSession();
    typed(h, "a.ts", "a", "ab", 0);
    typed(h, "b.ts", "x", "xy", 100, "suggestion");
    assert.deepEqual(
      h.ledger.map((e) => [e.path, e.source]),
      [
        ["a.ts", "user"],
        ["b.ts", "suggestion"],
      ],
    );
  });

  it("says whether it took an edit", () => {
    const h = new EditSession();
    assert.equal(typed(h, "a.ts", "a", "a", 0), false, "nothing changed");
    assert.equal(typed(h, "a.ts", "a", "b", 0), true);
  });
});

describe("EditSession: pausing and closing", () => {
  it("has an id of its own unless given one", () => {
    assert.notEqual(new EditSession().id, new EditSession().id);
    assert.equal(new EditSession({ id: "s1" }).id, "s1");
  });

  it("takes no edits while paused, keeps what it has, and takes them again once resumed", () => {
    const h = new EditSession();
    h.record("a.ts", "a", "ab", 0);
    h.pause();
    assert.equal(h.state, "paused");
    assert.equal(h.record("a.ts", "ab", "abc", 100), false);
    assert.equal(h.changes(200).length, 1);
    h.resume();
    assert.equal(h.state, "active");
    assert.equal(h.record("a.ts", "abc", "abcd", 10_000), true);
    assert.equal(h.ledger.length, 2);
  });

  it("is empty and stays closed once closed: closing is deleting", () => {
    const h = new EditSession();
    h.record("a.ts", "a", "ab", 0);
    h.close();
    assert.equal(h.state, "closed");
    assert.deepEqual(h.ledger, []);
    assert.deepEqual(h.changes(0), []);
    assert.equal(h.record("a.ts", "a", "ab", 0), false);
    h.resume();
    assert.equal(h.state, "closed");
    h.pause();
    assert.equal(h.state, "closed");
  });

  it("forgets everything but stays active on clear", () => {
    const h = new EditSession();
    h.record("a.ts", "a", "ab", 0);
    h.clear();
    assert.equal(h.state, "active");
    assert.deepEqual(h.changes(0), []);
  });
});
