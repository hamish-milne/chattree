import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionStore } from "../../app/session-store.ts";
import { EditSession } from "../../providers/completion/index.ts";
import { nodeHost } from "../../hosts/node.ts";
import { tempDir } from "../support/tmp.ts";

const host = nodeHost();

/** A store in a fresh directory with a clock the test moves. */
async function fresh() {
  const dir = await tempDir();
  const clock = { t: 0 };
  const store = new SessionStore(host, dir, { now: () => clock.t, flushMs: 5 });
  const lines = async (id: string) =>
    (await readFile(join(dir, `${id}.jsonl`), "utf8"))
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  return { dir, clock, store, lines };
}

describe("SessionStore", () => {
  it("writes a session's changes as lines, a file's text once, and merged typing as one change", async () => {
    const { store, lines, clock } = await fresh();
    const s = new EditSession({ id: "s1", mergeMs: 1000 });
    const f = store.attach(s);
    s.record("/a.ts", "x\ny", "x\nyo", 0);
    s.record("/a.ts", "x\nyo", "x\nyou", 100);
    s.record("/b.ts", "1", "12", 200, "assistant");
    clock.t = 5000;
    await f.flush();
    const got = await lines("s1");
    assert.deepEqual(
      got.map((l) => l["t"]),
      ["session", "file", "change", "file", "change"],
    );
    assert.deepEqual(got[1], { t: "file", path: "/a.ts", text: "x\ny" });
    assert.deepEqual(got[2], { t: "change", id: 1, path: "/a.ts", at: 100, source: "user", line: 1, del: ["y"], ins: ["you"] });
    assert.equal(got[4]?.["source"], "assistant");
    await f.stop();
  });

  it("holds back a change that may still be joined, and writes it when forced or settled", async () => {
    const { store, lines, clock } = await fresh();
    const s = new EditSession({ id: "s2", mergeMs: 1000 });
    const f = store.attach(s);
    s.record("/a.ts", "a", "ab", 0);
    clock.t = 10;
    await f.flush();
    assert.deepEqual(
      (await lines("s2")).map((l) => l["t"]),
      ["session"],
    );
    clock.t = 1500;
    await f.flush();
    assert.equal((await lines("s2")).length, 3);
    await f.stop();
  });

  it("restores the ledger as it was, ids going on, and keeps writing to the same file", async () => {
    const { store, clock } = await fresh();
    const s = new EditSession({ id: "s3", mergeMs: 100 });
    const f = store.attach(s);
    s.record("/a.ts", "a\nb", "a\nB", 0);
    s.record("/b.ts", "", "new\n", 1000, "assistant");
    s.record("/a.ts", "a\nB", "A\nB", 2000);
    clock.t = 9000;
    await f.flush();
    await f.stop();

    const back = await store.restore("s3", { mergeMs: 100 });
    assert.ok(back);
    assert.deepEqual(back.session.ledger, s.ledger);
    back.session.record("/a.ts", "A\nB", "A\nBB", 9000);
    assert.equal(back.session.ledger.at(-1)?.id, 4);
    clock.t = 20_000;
    await back.follow.flush();
    await back.follow.stop();

    const again = await store.restore("s3", { mergeMs: 100 });
    assert.deepEqual(
      again?.session.ledger.map((e) => [e.id, e.path, e.after]),
      [
        [1, "/a.ts", "a\nB"],
        [2, "/b.ts", "new\n"],
        [3, "/a.ts", "A\nB"],
        [4, "/a.ts", "A\nBB"],
      ],
    );
    await again?.follow.stop();
  });

  it("writes the file's text again when a change does not follow from the last, so the lines still apply", async () => {
    const { store, lines, clock } = await fresh();
    const s = new EditSession({ id: "s4", mergeMs: 100 });
    const f = store.attach(s);
    s.record("/a.ts", "one", "two", 0);
    s.record("/a.ts", "elsewhere", "elsewhere!", 1000);
    clock.t = 9000;
    await f.flush();
    await f.stop();
    assert.deepEqual(
      (await lines("s4")).map((l) => l["t"]),
      ["session", "file", "change", "file", "change"],
    );
    const back = await store.restore("s4");
    assert.deepEqual(
      back?.session.ledger.map((e) => [e.before, e.after]),
      [
        ["one", "two"],
        ["elsewhere", "elsewhere!"],
      ],
    );
    await back?.follow.stop();
  });

  it("keeps a pause, and a restored paused session takes no edits until resumed", async () => {
    const { store, clock } = await fresh();
    const s = new EditSession({ id: "s5", mergeMs: 100 });
    const f = store.attach(s);
    s.record("/a.ts", "a", "b", 0);
    s.pause();
    clock.t = 9000;
    await f.flush();
    await f.stop();
    const back = await store.restore("s5");
    assert.equal(back?.session.state, "paused");
    assert.equal(back?.session.record("/a.ts", "b", "c", 10_000), false);
    assert.equal(back?.session.ledger.length, 1);
    await back?.follow.stop();
  });

  it("deletes the file when the session is closed", async () => {
    const { store, dir, clock } = await fresh();
    const s = new EditSession({ id: "s6", mergeMs: 100 });
    const f = store.attach(s);
    s.record("/a.ts", "a", "b", 0);
    clock.t = 9000;
    await f.flush();
    assert.deepEqual(
      (await store.list()).map((x) => x.id),
      ["s6"],
    );
    s.close();
    await f.stop();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await store.list(), []);
    assert.equal(await host.fs.stat(join(dir, "s6.jsonl")), undefined);
    assert.equal(await store.restore("s6"), undefined);
  });

  it("lists the most recently written first", async () => {
    const { store } = await fresh();
    for (const id of ["old", "new"]) {
      const f = store.attach(new EditSession({ id }));
      await f.flush();
      await f.stop();
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(
      (await store.list()).map((x) => x.id),
      ["new", "old"],
    );
  });

  it("restores what came before a torn last line, and rewrites the file so it can be written on", async () => {
    const { store, dir, clock, lines } = await fresh();
    const s = new EditSession({ id: "s7", mergeMs: 100 });
    const f = store.attach(s);
    s.record("/a.ts", "a", "b", 0);
    clock.t = 9000;
    await f.flush();
    await f.stop();
    await appendFile(join(dir, "s7.jsonl"), '{"t":"change","id":2,"path":"/a.ts","at":5,"sou');
    const back = await store.restore("s7", { mergeMs: 100 });
    assert.equal(back?.session.ledger.length, 1);
    back?.session.record("/a.ts", "b", "c", 5000);
    clock.t = 20_000;
    await back?.follow.flush();
    await back?.follow.stop();
    assert.equal((await lines("s7")).length, 5, "the header, a file, two changes and who the member is: every line whole");
  });

  it("keeps what came before a change that does not apply, and takes the session no further", async () => {
    const { store, dir } = await fresh();
    const good = [
      { t: "session", v: 1, id: "s8", created: 1 },
      { t: "file", path: "/a.ts", text: "a\nb" },
      { t: "change", id: 1, path: "/a.ts", at: 1, source: "user", line: 1, del: ["b"], ins: ["B"] },
      { t: "change", id: 2, path: "/a.ts", at: 2, source: "user", line: 0, del: ["zzz"], ins: ["y"] },
      { t: "change", id: 3, path: "/a.ts", at: 3, source: "user", line: 0, del: ["a"], ins: ["A"] },
    ];
    await writeFile(join(dir, "s8.jsonl"), good.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const back = await store.restore("s8");
    assert.deepEqual(
      back?.session.ledger.map((e) => e.id),
      [1],
    );
    await back?.follow.stop();
  });

  it("restores nothing from a file that is not a session, or a session by another name", async () => {
    const { store, dir } = await fresh();
    await writeFile(join(dir, "x.jsonl"), '{"t":"file","path":"/a","text":""}\n');
    await writeFile(join(dir, "y.jsonl"), '{"t":"session","v":1,"id":"other","created":1}\n');
    assert.equal(await store.restore("x"), undefined);
    assert.equal(await store.restore("y"), undefined);
    assert.equal(await store.restore("missing"), undefined);
  });

  it("keeps only what the session keeps when it is restored", async () => {
    const { store, clock, lines } = await fresh();
    const s = new EditSession({ id: "s9", mergeMs: 10 });
    const f = store.attach(s);
    let t = "";
    for (let i = 0; i < 5; i++) {
      s.record("/a.ts", t, `${t}${i}`, i * 1000);
      t = `${t}${i}`;
    }
    clock.t = 99_000;
    await f.flush();
    await f.stop();
    const back = await store.restore("s9", { keep: 2, mergeMs: 10 });
    assert.deepEqual(
      back?.session.ledger.map((e) => e.id),
      [4, 5],
    );
    await back?.follow.stop();
    const got = await lines("s9");
    assert.deepEqual(got[1], { t: "file", path: "/a.ts", text: "012" }, "the base is what the oldest change kept was made from");
  });

  it("keeps who the files are: a file added with no changes, and one that left after making some", async () => {
    const { store, clock, lines } = await fresh();
    const s = new EditSession({ id: "m1", mergeMs: 1000 });
    const f = store.attach(s);
    s.addFile("/idle.ts");
    s.record("/a.ts", "a", "ab", 0);
    s.record("/b.ts", "x", "xy", 100);
    s.removeFile("/a.ts");
    clock.t = 9000;
    await f.flush();
    await f.stop();
    const types = (await lines("m1")).map((l) => `${String(l["t"])}${l["t"] === "member" ? (l["in"] === true ? "+" : "-") : ""}`);
    assert.ok(types.lastIndexOf("change") < types.lastIndexOf("member-"), "the leave comes after the file's changes");
    const back = await store.restore("m1");
    assert.deepEqual([...(back?.session.files ?? [])].sort(), ["/b.ts", "/idle.ts"]);
    assert.equal(back?.session.ledger.length, 2, "the changes of the file that left are kept");
    await back?.follow.stop();
    const again = await store.restore("m1");
    assert.deepEqual([...(again?.session.files ?? [])].sort(), ["/b.ts", "/idle.ts"], "and so is it after the file was rewritten");
    await again?.follow.stop();
  });

  it("keeps when files were added and removed, through a restore and a rewrite", async () => {
    const { store, clock } = await fresh();
    const s = new EditSession({ id: "m3", mergeMs: 1000 });
    const f = store.attach(s);
    s.record("/a.ts", "a", "ab", 0);
    s.addFile("/b.ts", 50);
    s.record("/b.ts", "1", "12", 100);
    s.removeFile("/b.ts", 200);
    clock.t = 9000;
    await f.flush();
    await f.stop();
    const back = await store.restore("m3");
    const want = [
      { path: "/b.ts", in: true, at: 50, after: 1 },
      { path: "/b.ts", in: false, at: 200, after: 2 },
    ];
    assert.deepEqual(back?.session.events, want);
    assert.deepEqual([...(back?.session.files ?? [])], ["/a.ts"]);
    await back?.follow.stop();
    const again = await store.restore("m3");
    assert.deepEqual(again?.session.events, want);
    assert.deepEqual([...(again?.session.files ?? [])], ["/a.ts"]);
    await again?.follow.stop();
  });

  it("writes a leave that happens before the file's last change settled after that change", async () => {
    const { store, clock } = await fresh();
    const s = new EditSession({ id: "m2", mergeMs: 1000 });
    const f = store.attach(s);
    s.record("/a.ts", "a", "ab", 0);
    s.removeFile("/a.ts");
    clock.t = 9000;
    await f.flush();
    await f.stop();
    const back = await store.restore("m2");
    assert.deepEqual([...(back?.session.files ?? [])], []);
    await back?.follow.stop();
  });
});
