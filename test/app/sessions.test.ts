import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionRegistry } from "../../app/sessions.ts";
import { SessionStore } from "../../app/session-store.ts";
import { nodeHost } from "../../hosts/node.ts";
import { tempDir } from "../support/tmp.ts";

const host = nodeHost();
const paths = (r: SessionRegistry, p: string): string[] => (r.sessionOf(p)?.changes(0) ?? []).map((c) => c.path);

describe("SessionRegistry", () => {
  it("makes a session for a file at its first edit, and keeps the files' changes apart", () => {
    const r = new SessionRegistry({ now: () => 0 });
    assert.equal(r.sessionOf("a.ts"), undefined);
    assert.equal(r.edited("a.ts", "a", "ab"), true);
    r.edited("b.ts", "x", "xy");
    r.edited("a.ts", "ab", "abc", "assistant");
    assert.notEqual(r.sessionOf("a.ts"), r.sessionOf("b.ts"));
    assert.deepEqual(paths(r, "a.ts"), ["a.ts", "a.ts"]);
    assert.deepEqual(paths(r, "b.ts"), ["b.ts"]);
    assert.equal(r.sessions().length, 2);
  });

  it("pauses a session when its last open file closes, and takes it up when one opens or is edited", () => {
    const r = new SessionRegistry();
    r.opened("a.ts", "a");
    r.edited("a.ts", "a", "ab");
    const s = r.sessionOf("a.ts");
    assert.equal(s?.state, "active");
    r.closed("a.ts");
    assert.equal(s?.state, "paused");
    r.opened("a.ts", "ab");
    assert.equal(s?.state, "active");
    r.closed("a.ts");
    r.edited("a.ts", "ab", "abc");
    assert.equal(s?.state, "active");
  });

  it("keeps a session with several files active while one is open", async () => {
    const r = new SessionRegistry();
    r.opened("a.ts", "a");
    r.opened("b.ts", "b");
    r.edited("a.ts", "a", "a1");
    const { session } = await r.add("b.ts", r.sessionOf("a.ts"));
    r.closed("a.ts");
    assert.equal(session.state, "active");
    r.closed("b.ts");
    assert.equal(session.state, "paused");
  });

  it("records a file that changed while it was closed as an external change, once", () => {
    const r = new SessionRegistry({ now: () => 5 });
    r.edited("a.ts", "a", "ab");
    r.closed("a.ts");
    r.opened("a.ts", "ab");
    assert.equal(r.sessionOf("a.ts")?.ledger.length, 1, "as it was left: nothing happened");
    r.closed("a.ts");
    r.opened("a.ts", "AB");
    const last = r.sessionOf("a.ts")?.ledger.at(-1);
    assert.deepEqual([last?.before, last?.after, last?.source], ["ab", "AB", "external"]);
    r.opened("never.ts", "text");
    assert.equal(r.sessionOf("never.ts"), undefined, "a file with no session has nothing to compare with");
  });

  it("moves a file to another session, one session for a file, and closes the session that is left with none", async () => {
    const r = new SessionRegistry();
    r.edited("a.ts", "a", "ab");
    r.edited("b.ts", "x", "xy");
    const a = r.sessionOf("a.ts");
    const b = r.sessionOf("b.ts");
    const moved = await r.add("b.ts", a);
    assert.equal(moved.session, a);
    assert.equal(moved.closed, b, "its only file left");
    assert.equal(b?.state, "closed");
    assert.equal(r.sessionOf("b.ts"), a);
    assert.deepEqual([...(a?.files ?? [])].sort(), ["a.ts", "b.ts"]);
    r.edited("b.ts", "xy", "xyz");
    assert.deepEqual(paths(r, "a.ts").sort(), ["a.ts", "b.ts"], "the edit goes to the session it is in");
    assert.equal(r.sessions().length, 1);
  });

  it("makes a new session for a file when none is given, and tells of a session that is not there", async () => {
    const r = new SessionRegistry();
    r.edited("a.ts", "a", "ab");
    r.edited("b.ts", "x", "xy");
    const first = r.sessionOf("a.ts");
    const { session } = await r.add("b.ts");
    assert.notEqual(session, first);
    assert.deepEqual([...session.files], ["b.ts"]);
    assert.equal(r.sessions().length, 2, "the session b.ts had was closed");
    const dead = r.sessionOf("a.ts");
    assert.ok(dead);
    await r.close(dead);
    await assert.rejects(() => r.add("c.ts", dead), /closed/);
  });

  it("takes a file out of its session, which is closed when it was the last, and gives the file a new one at its next edit", async () => {
    const r = new SessionRegistry();
    r.edited("a.ts", "a", "ab");
    r.edited("b.ts", "x", "xy");
    await r.add("b.ts", r.sessionOf("a.ts"));
    const shared = r.sessionOf("a.ts");
    assert.equal(r.onlyFileOf("a.ts"), undefined);
    assert.deepEqual(await r.remove("b.ts"), { closed: undefined });
    assert.equal(r.sessionOf("b.ts"), undefined);
    assert.equal(r.onlyFileOf("a.ts"), shared);
    r.edited("b.ts", "xy", "xyz");
    assert.notEqual(r.sessionOf("b.ts"), shared);
    assert.deepEqual(await r.remove("a.ts"), { closed: shared });
    assert.equal(shared?.state, "closed");
    assert.deepEqual(await r.remove("a.ts"), { closed: undefined });
  });

  it("closes a session: the files have none, and nothing of it is left", async () => {
    const r = new SessionRegistry();
    r.edited("a.ts", "a", "ab");
    const s = r.sessionOf("a.ts");
    assert.ok(s);
    await r.close(s);
    assert.equal(r.sessionOf("a.ts"), undefined);
    assert.deepEqual(r.sessions(), []);
    r.edited("a.ts", "ab", "abc");
    assert.equal(r.sessionOf("a.ts")?.ledger.length, 1);
  });

  it("follows a moved file, or folder, with its history; and drops the session of a file the move replaced", async () => {
    const r = new SessionRegistry({ now: () => 0 });
    r.opened("src/a.ts", "a");
    r.edited("src/a.ts", "a", "ab");
    r.edited("src/b.ts", "1", "12");
    r.edited("lib/x.ts", "x", "xy");
    const s = r.sessionOf("src/a.ts");
    assert.equal(await r.rename("src", "app"), true);
    assert.equal(r.sessionOf("app/a.ts"), s);
    assert.equal(r.sessionOf("src/a.ts"), undefined);
    assert.deepEqual(paths(r, "app/a.ts"), ["app/a.ts"]);
    assert.equal(r.isOpen("app/a.ts"), true);
    assert.equal(r.isOpen("src/a.ts"), false);
    // A file renamed onto one that has a session replaces it.
    const x = r.sessionOf("lib/x.ts");
    assert.equal(await r.rename("app/b.ts", "lib/x.ts"), true);
    assert.notEqual(r.sessionOf("lib/x.ts"), x);
    assert.equal(r.sessions().length, 2);
    assert.equal(await r.rename("nothing", "else"), false);
  });

  it("tells a listener of every change in the registry", async () => {
    const r = new SessionRegistry();
    let n = 0;
    const stop = r.subscribe(() => n++);
    r.edited("a.ts", "a", "ab");
    const s = r.sessionOf("a.ts");
    assert.ok(n > 0);
    stop();
    n = 0;
    await r.close(s as NonNullable<typeof s>);
    assert.equal(n, 0);
  });
});

describe("SessionRegistry: on disk", () => {
  async function stored() {
    const dir = await tempDir();
    const clock = { t: 0 };
    const store = new SessionStore(host, dir, { now: () => clock.t, flushMs: 5 });
    return { dir, clock, store, opts: { store, now: () => clock.t, session: { mergeMs: 10 } } };
  }

  it("brings the sessions back as they were, paused until their files open", async () => {
    const { store, clock, opts } = await stored();
    const r = new SessionRegistry(opts);
    r.edited("a.ts", "a", "ab");
    r.edited("b.ts", "x", "xy");
    r.edited("c.ts", "1", "12");
    await r.add("c.ts", r.sessionOf("a.ts"));
    clock.t = 9000;
    await r.flush();
    await r.shutdown();

    const back = await SessionRegistry.restore({ ...opts, store });
    assert.equal(back.sessions().length, 2);
    assert.deepEqual([...(back.sessionOf("a.ts")?.files ?? [])].sort(), ["a.ts", "c.ts"]);
    assert.equal(back.sessionOf("a.ts"), back.sessionOf("c.ts"));
    assert.deepEqual([...(back.sessionOf("b.ts")?.files ?? [])], ["b.ts"]);
    assert.equal(back.sessionOf("a.ts")?.state, "paused");
    back.opened("a.ts", "ab");
    assert.equal(back.sessionOf("a.ts")?.state, "active");
    assert.equal(back.sessionOf("b.ts")?.state, "paused");
    await back.shutdown();
  });

  it("does not write a session for a file that is not kept, and deletes what a session left when it closes", async () => {
    const { store, clock, opts } = await stored();
    const r = new SessionRegistry({ ...opts, persist: (p) => !p.startsWith("untitled") });
    r.edited("untitled-1", "", "x");
    r.edited("a.ts", "a", "ab");
    clock.t = 9000;
    await r.flush();
    assert.equal((await store.list()).length, 1);
    const s = r.sessionOf("a.ts");
    assert.ok(s);
    await r.close(s);
    assert.deepEqual(await store.list(), []);
    await r.shutdown();
  });

  it("gives a file two sessions claim to the one written last, and deletes a session with nothing in it", async () => {
    const { dir, store, opts } = await stored();
    const lines = (id: string, files: string[]) =>
      [{ t: "session", v: 1, id, created: 1 }, ...files.map((path) => ({ t: "member", path, in: true }))]
        .map((l) => `${JSON.stringify(l)}\n`)
        .join("");
    const { writeFile, utimes } = await import("node:fs/promises");
    await writeFile(join(dir, "old.jsonl"), lines("old", ["a.ts", "b.ts"]));
    await writeFile(join(dir, "new.jsonl"), lines("new", ["a.ts"]));
    await writeFile(join(dir, "empty.jsonl"), lines("empty", []));
    await utimes(join(dir, "old.jsonl"), 1, 1);
    const back = await SessionRegistry.restore({ ...opts, store });
    assert.equal(back.sessionOf("a.ts")?.id, "new");
    assert.equal(back.sessionOf("b.ts")?.id, "old");
    assert.deepEqual((await store.list()).map((x) => x.id).sort(), ["new", "old"]);
    await back.shutdown();
  });

  it("keeps a rename on disk: edits before and after it, and a rewrite, all under the new name", async () => {
    const { store, clock, opts } = await stored();
    const r = new SessionRegistry(opts);
    r.edited("src/a.ts", "a", "ab");
    r.edited("src/b.ts", "1", "12");
    await r.add("src/b.ts", r.sessionOf("src/a.ts"));
    await r.rename("src", "app");
    clock.t += 100;
    r.edited("app/a.ts", "ab", "abc");
    clock.t = 9000;
    await r.flush();
    await r.shutdown();

    for (let again = 0; again < 2; again++) {
      const back = await SessionRegistry.restore({ ...opts, store });
      const s = back.sessionOf("app/a.ts");
      assert.deepEqual([...(s?.files ?? [])].sort(), ["app/a.ts", "app/b.ts"]);
      assert.deepEqual(
        s?.ledger.map((e) => `${e.path}:${e.before}>${e.after}`),
        ["app/a.ts:a>ab", "app/a.ts:ab>abc"],
      );
      assert.equal(back.sessionOf("src/a.ts"), undefined);
      await back.shutdown();
    }
  });
});
