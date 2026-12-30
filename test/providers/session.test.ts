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
    h.record("a.ts", "ab", "abc", 100, "assistant");
    assert.deepEqual(
      h.changes(200).map((c) => c.source),
      ["user", "assistant"],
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
  const typed = (h: EditSession, path: string, from: string, to: string, at: number, source?: "user" | "assistant") =>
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
    typed(h, "b.ts", "x", "xy", 100, "assistant");
    assert.deepEqual(
      h.ledger.map((e) => [e.path, e.source]),
      [
        ["a.ts", "user"],
        ["b.ts", "assistant"],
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
});

describe("EditSession: following and keeping", () => {
  it("tells a listener of every change, until it stops listening", () => {
    const h = new EditSession();
    let n = 0;
    const stop = h.subscribe(() => n++);
    h.record("a.ts", "a", "ab", 0);
    h.pause();
    h.resume();
    assert.equal(n, 3);
    stop();
    h.close();
    assert.equal(n, 3);
  });

  it("drains the changes that are settled, and not the latest while another edit may still join it", () => {
    const h = new EditSession({ mergeMs: 1000 });
    h.record("a.ts", "a", "ab", 0);
    h.record("b.ts", "x", "xy", 100);
    assert.deepEqual(
      h.drain(500).map((e) => e.path),
      ["a.ts"],
    );
    assert.deepEqual(h.drain(500), [], "given once");
    assert.deepEqual(
      h.drain(1100).map((e) => e.path),
      ["b.ts"],
      "settled once mergeMs has passed since its last edit",
    );
  });

  it("does not change a change that was drained, so what was written is what is kept", () => {
    const h = new EditSession({ mergeMs: 1000 });
    h.record("a.ts", "a", "ab", 0);
    assert.equal(h.drain(10, true).length, 1);
    h.record("a.ts", "ab", "abc", 20);
    assert.equal(h.ledger.length, 2, "typing on is a new change");
    assert.deepEqual(
      h.drain(2000).map((e) => [e.id, e.after]),
      [[2, "abc"]],
    );
  });

  it("is restored as it was kept, with its ids going on and nothing to drain", () => {
    const h = new EditSession({ id: "s", mergeMs: 1000 });
    h.record("a.ts", "a", "ab", 0);
    h.record("a.ts", "ab", "abc", 5000);
    const r = EditSession.restore({ id: "s", state: "paused", entries: h.ledger, files: h.files }, { mergeMs: 1000 });
    assert.equal(r.state, "paused");
    assert.deepEqual(r.ledger, h.ledger);
    assert.deepEqual(r.drain(9e9, true), []);
    r.resume();
    r.record("a.ts", "abc", "abcd", 20_000);
    assert.equal(r.ledger.at(-1)?.id, 3);
  });
});

describe("EditSession: files", () => {
  it("has the files that were added or edited, and nothing else", () => {
    const h = new EditSession();
    assert.deepEqual([...h.files], []);
    assert.equal(h.addFile("a.ts"), true);
    assert.equal(h.addFile("a.ts"), false);
    h.record("b.ts", "x", "xy", 0);
    assert.deepEqual([...h.files], ["a.ts", "b.ts"]);
  });

  it("keeps the changes of a file that left in the ledger, but not in the window", () => {
    const h = new EditSession();
    h.record("a.ts", "a", "ab", 0);
    h.record("b.ts", "x", "xy", 100);
    assert.equal(h.removeFile("a.ts"), true);
    assert.equal(h.removeFile("a.ts"), false);
    assert.equal(h.ledger.length, 2);
    assert.deepEqual(
      h.changes(200).map((c) => c.path),
      ["b.ts"],
    );
    assert.equal(h.before("a.ts"), undefined);
    assert.equal(h.before("b.ts"), "x");
  });

  it("fills the window from its own files only", () => {
    const h = new EditSession({ max: 2 });
    h.record("a.ts", "a", "ab", 0);
    h.record("b.ts", "1", "12", 10_000);
    h.record("b.ts", "12", "123", 20_000);
    h.record("b.ts", "123", "1234", 30_000);
    h.removeFile("b.ts");
    assert.deepEqual(
      h.changes(30_000).map((c) => c.path),
      ["a.ts"],
      "the changes of the file that left do not use up the window",
    );
  });

  it("tells a listener of a join and of a leave, and has none after close", () => {
    const h = new EditSession();
    let n = 0;
    h.subscribe(() => n++);
    h.addFile("a.ts");
    h.removeFile("a.ts");
    assert.equal(n, 2);
    h.addFile("a.ts");
    h.close();
    assert.deepEqual([...h.files], []);
    assert.equal(h.addFile("b.ts"), false);
  });

  it("records joins and leaves by being added and removed, where in the ledger they were, and not the file a session began with", () => {
    const h = new EditSession();
    h.adopt("a.ts");
    h.record("a.ts", "a", "ab", 10);
    h.addFile("b.ts", 20);
    h.record("b.ts", "1", "12", 30);
    h.removeFile("b.ts", 40);
    assert.deepEqual(h.events, [
      { path: "b.ts", in: true, at: 20, after: 1 },
      { path: "b.ts", in: false, at: 40, after: 2 },
    ]);
  });

  it("does not let an edit join a change that a file joined or left after", () => {
    const h = new EditSession({ mergeMs: 1000 });
    h.record("a.ts", "a", "ab", 0);
    h.addFile("b.ts", 1);
    h.record("a.ts", "ab", "abc", 2);
    assert.equal(h.ledger.length, 2);
  });

  it("says which changes the window holds", () => {
    const h = new EditSession({ max: 2, maxAgeMs: 1000 });
    h.record("a.ts", "a", "ab", 0);
    h.record("a.ts", "ab", "abc", 5000);
    h.record("a.ts", "abc", "abcd", 10_000);
    assert.deepEqual([...h.windowIds(10_500)], [3]);
    assert.deepEqual([...h.windowIds(12_000)], [], "a change that is too old is not in it");
  });

  it("plans going back to a point by undoing from the newest, and refuses a file that is not as the ledger left it", () => {
    const h = new EditSession({ mergeMs: 0 });
    h.record("a.ts", "a", "ab", 0);
    h.record("b.ts", "1", "12", 10);
    h.record("a.ts", "ab", "abc", 20);
    const now = new Map([
      ["a.ts", "abc"],
      ["b.ts", "12"],
    ]);
    assert.deepEqual(h.revertPlan(2, now), { ok: true, files: [{ path: "a.ts", from: "abc", to: "ab" }] });
    assert.deepEqual(h.revertPlan(0, now), {
      ok: true,
      files: [
        { path: "a.ts", from: "abc", to: "a" },
        { path: "b.ts", from: "12", to: "1" },
      ],
    });
    assert.deepEqual(h.revertPlan(3, now), { ok: true, files: [] });
    const drifted = h.revertPlan(0, new Map([...now, ["a.ts", "abcX"]]));
    assert.equal(drifted.ok, false);
    assert.equal(h.revertPlan(0, new Map([["b.ts", "12"]])).ok, false);
  });

  it("renames a file, and a folder of files, in its changes, files and joins; and says so before and after", () => {
    const h = new EditSession({ mergeMs: 0 });
    const heard: string[] = [];
    h.record("src/a.ts", "a", "ab", 1);
    h.addFile("src/b.ts", 2);
    h.record("lib/c.ts", "1", "12", 3);
    h.subscribe((what) => heard.push(what));
    assert.equal(h.rename("src", "app"), true);
    assert.deepEqual(
      h.ledger.map((e) => e.path),
      ["app/a.ts", "lib/c.ts"],
    );
    assert.deepEqual([...h.files].sort(), ["app/a.ts", "app/b.ts", "lib/c.ts"]);
    assert.deepEqual(
      h.events.map((e) => e.path),
      ["app/b.ts"],
    );
    assert.deepEqual(h.renames, [{ from: "src", to: "app" }]);
    assert.deepEqual(heard, ["renaming", "renamed"]);
    assert.equal(h.rename("nothing", "x"), false);
    assert.equal(h.rename("app/a.ts", "app/a.ts"), false);
    assert.equal(h.rename("srcs", "x"), false, "a name that only starts the same is not in the folder");
  });

  it("lets the oldest changes go when they hold too much text", () => {
    const h = new EditSession({ mergeMs: 0, keepChars: 30 });
    for (let i = 0; i < 5; i++) h.record("a.ts", "x".repeat(10 + i), "x".repeat(11 + i), i);
    assert.deepEqual(
      h.ledger.map((e) => e.id),
      [4, 5],
      "the text after the changes is 11 to 15 characters: the last two fit in 30",
    );
  });
});
