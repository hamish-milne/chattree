import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SuggestInput, Suggestion } from "../../providers/completion/index.ts";
import { InlineSession } from "../../app/inline-session.ts";

const fake = (edits: Suggestion["edits"]) => {
  const seen: SuggestInput[] = [];
  return {
    seen,
    service: {
      suggest: async (i: SuggestInput): Promise<Suggestion | undefined> => {
        seen.push(i);
        return { edits, problems: [], format: "fake" };
      },
    },
  };
};

describe("InlineSession", () => {
  it("passes the file, the cursor and the person's changes to the service", async () => {
    const f = fake([{ start: 3, end: 3, text: "abc" }]);
    const s = new InlineSession(f.service, { now: () => 1000, repo: "r" });
    s.edited("a.ts", "x", "xy");
    const r = await s.suggest({ path: "a.ts", text: "xy;", cursor: 2 }, "next_edit");
    assert.equal(r?.format, "fake");
    assert.equal(f.seen[0]?.mode, "next_edit");
    assert.equal(f.seen[0]?.repo, "r");
    assert.deepEqual(f.seen[0]?.changes, [{ path: "a.ts", start: 1, end: 1, original: "x", updated: "xy", source: "user" }]);
    assert.equal(f.seen[0]?.before, "x");
  });

  it("answers from the last suggestion while the person types it out", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo(1)" }]);
    const s = new InlineSession(f.service);
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    const kept = await s.suggest({ path: "a.ts", text: "f(o", cursor: 3 }, "auto");
    assert.deepEqual(kept?.edits, [{ start: 3, end: 3, text: "o(1)" }]);
    assert.equal(f.seen.length, 1);
    // Typing something else asks again.
    await s.suggest({ path: "a.ts", text: "f(x", cursor: 3 }, "auto");
    assert.equal(f.seen.length, 2);
  });

  it("asks again after a dismiss, and records a suggestion taken as the suggestion's own change", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo" }]);
    const s = new InlineSession(f.service, { now: () => 0 });
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    s.dismissed();
    await s.suggest({ path: "a.ts", text: "f(o", cursor: 3 }, "auto");
    assert.equal(f.seen.length, 2);
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    s.edited("a.ts", "f(", "f(oo");
    s.edited("b.ts", "1", "12");
    assert.deepEqual(
      s.sessions
        .sessionOf("a.ts")
        ?.changes(0)
        .map((c) => [c.path, c.source]),
      [["a.ts", "assistant"]],
    );
    assert.deepEqual(
      s.sessions
        .sessionOf("b.ts")
        ?.changes(0)
        .map((c) => [c.path, c.source]),
      [["b.ts", "user"]],
    );
  });

  it("records a change the editor read from disk as from outside, but not a suggestion taken on a file that was not unsaved", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo" }]);
    const s = new InlineSession(f.service, { now: () => 0 });
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    // A suggestion taken: the editor may say the file is not unsaved, and it is still the suggestion's.
    assert.equal(s.edited("a.ts", "f(", "f(oo", true), "assistant");
    // Read again from disk: from outside.
    assert.equal(s.edited("a.ts", "f(oo", "f(oo)\nmore", true), "external");
    // Typing is the person's.
    assert.equal(s.edited("a.ts", "f(oo)\nmore", "f(oo)\nmore!", false), "user");
  });

  it("records a part of a suggestion taken as the suggestion's, typing a character as the person's, and keeps the rest on show", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo bar baz" }]);
    const s = new InlineSession(f.service, { now: () => 0 });
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    // One character typed along: the person's.
    assert.equal(s.edited("a.ts", "f(", "f(o"), "user");
    // A word taken (the editor takes a word at a time): the suggestion's.
    assert.equal(s.edited("a.ts", "f(o", "f(oo bar"), "assistant");
    // What is left is still the suggestion on show, so the rest is the suggestion's too.
    assert.equal(s.edited("a.ts", "f(oo bar", "f(oo bar baz"), "assistant");
    // Nothing is left on show.
    assert.equal(s.edited("a.ts", "f(oo bar baz", "f(oo bar baz!"), "user");
    // Something that is not the suggestion's start is the person's.
    await s.suggest({ path: "a.ts", text: "g(", cursor: 2 }, "auto");
    assert.equal(s.edited("a.ts", "g(", "g(zzz"), "user");
  });

  it("does not answer a request the person asked for from a pause's suggestion", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo" }]);
    const s = new InlineSession(f.service);
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    await s.suggest({ path: "a.ts", text: "f(o", cursor: 3 }, "complete");
    assert.equal(f.seen.length, 2);
  });

  it("begins again on reset: the file's session is gone, no recent changes, nothing on show", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo" }]);
    const s = new InlineSession(f.service, { now: () => 0 });
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    s.edited("a.ts", "f(", "f(x");
    s.edited("b.ts", "1", "12");
    const old = s.sessions.sessionOf("a.ts");
    await s.reset("a.ts");
    assert.equal(old?.state, "closed");
    assert.equal(s.sessions.sessionOf("a.ts"), undefined);
    assert.equal(s.sessions.sessionOf("b.ts")?.ledger.length, 1, "another file's session is not touched");
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    assert.equal(f.seen.length, 2, "what was on show is not used to answer");
    assert.deepEqual(f.seen[1]?.changes, []);
  });

  it("is given only the changes to the file in the request, unless the model can be given several", async () => {
    const make = (multi: boolean) => {
      const f = fake([]);
      const s = new InlineSession(
        { ...f.service, multiFile: () => (multi ? { ok: true as const } : { ok: false as const, reason: "no" }) },
        { now: () => 0 },
      );
      s.edited("a.ts", "a", "ab");
      s.edited("b.ts", "x", "xy");
      return { f, s };
    };
    const single = make(false);
    await single.s.sessions.add("b.ts", single.s.sessions.sessionOf("a.ts"));
    single.s.edited("b.ts", "xy", "xyz");
    await single.s.suggest({ path: "a.ts", text: "ab", cursor: 2 }, "next_edit");
    assert.deepEqual(
      single.f.seen[0]?.changes?.map((c) => c.path),
      ["a.ts"],
    );
    const several = make(true);
    await several.s.sessions.add("b.ts", several.s.sessions.sessionOf("a.ts"));
    several.s.edited("b.ts", "xy", "xyz");
    await several.s.suggest({ path: "a.ts", text: "ab", cursor: 2 }, "next_edit");
    assert.deepEqual(
      several.f.seen[0]?.changes?.map((c) => c.path),
      ["a.ts", "b.ts"],
    );
  });

  it("gives the text of the session's other files to a model that can be given several, with the file lists it already had", async () => {
    const f = fake([]);
    const asked: [string, readonly string[]][] = [];
    const s = new InlineSession(
      { ...f.service, multiFile: () => ({ ok: true }) },
      {
        now: () => 0,
        files: () => [{ path: "x.ts", text: "x" }],
        members: async (path, others) => (asked.push([path, others]), others.map((p) => ({ path: p, text: `text of ${p}` }))),
      },
    );
    s.edited("a.ts", "a", "ab");
    s.edited("b.ts", "x", "xy");
    await s.suggest({ path: "a.ts", text: "ab", cursor: 2 }, "next_edit");
    assert.deepEqual(f.seen[0]?.files, [{ path: "x.ts", text: "x" }], "a file alone has no others");
    await s.sessions.add("b.ts", s.sessions.sessionOf("a.ts"));
    await s.suggest({ path: "a.ts", text: "ab", cursor: 2 }, "next_edit");
    assert.deepEqual(asked, [["a.ts", ["b.ts"]]]);
    assert.deepEqual(f.seen[1]?.files, [
      { path: "x.ts", text: "x" },
      { path: "b.ts", text: "text of b.ts" },
    ]);
  });
});
