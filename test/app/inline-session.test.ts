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
      s.session.changes(0).map((c) => [c.path, c.source]),
      [
        ["a.ts", "suggestion"],
        ["b.ts", "user"],
      ],
    );
  });

  it("does not answer a request the person asked for from a pause's suggestion", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo" }]);
    const s = new InlineSession(f.service);
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    await s.suggest({ path: "a.ts", text: "f(o", cursor: 3 }, "complete");
    assert.equal(f.seen.length, 2);
  });

  it("begins again on reset: a new session, no recent changes, nothing on show", async () => {
    const f = fake([{ start: 2, end: 2, text: "oo" }]);
    const s = new InlineSession(f.service, { now: () => 0 });
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    s.edited("a.ts", "f(", "f(x");
    const old = s.session;
    s.reset();
    assert.equal(old.state, "closed");
    assert.notEqual(s.session.id, old.id);
    assert.deepEqual(s.session.changes(0), []);
    await s.suggest({ path: "a.ts", text: "f(", cursor: 2 }, "auto");
    assert.equal(f.seen.length, 2, "what was on show is not used to answer");
    assert.deepEqual(f.seen[1]?.changes, []);
  });
});
