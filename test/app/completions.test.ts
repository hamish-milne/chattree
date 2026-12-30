import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createCompletionService } from "../../app/completions.ts";
import { settingsSchema, type Settings } from "../../app/settings.ts";
import { advanceSuggestion } from "../../providers/completion/index.ts";
import { parse } from "../../src/validate.ts";

const settings = (completions: Record<string, unknown> | undefined, models: Record<string, unknown>): Settings =>
  parse(settingsSchema, {
    local_models: {
      models: Object.fromEntries(Object.entries(models).map(([k, v]) => [k, { url: "https://x.test/m.gguf", ...(v as object) }])),
    },
    ...(completions === undefined ? {} : { completions }),
  });

const io = (s: Settings) => ({ host: {} as never, env: {}, settings: s });

/** A llama-server that answers a completion with `reply` and a chat with `chat`; it keeps what it was asked and can hold answers back. */
function server(reply = "1", chat = "<insert>1</insert>") {
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  const fake: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    asked.push({ path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const body = path.includes("chat")
      ? { choices: [{ message: { content: chat }, finish_reason: "stop" }] }
      : { content: reply, stop_type: "eos", timings: {} };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch: fake, asked };
}

const models = {
  small: { completion: { format: "qwen2.5-coder" } },
  big: { completion: { format: { auto: "instruct", explicit: "instruct" } }, sampling_non_thinking: { temperature: 0.6, top_p: 0.9 } },
};
const rows = { mode: "auto" as const, path: "a.js", text: "x = f(|);", cursor: 6 };
const input = (over: Record<string, unknown> = {}) => ({ ...rows, text: "x = f();", ...over }) as never;

describe("which model and format a request goes to", () => {
  test("the pause goes to `auto`, what the person asked for to `explicit` (or `auto` when none), each in the format its entry says for that kind", () => {
    const both = createCompletionService(io(settings({ auto: "small", explicit: "big" }, models)));
    assert.deepEqual(both.route("auto"), { model: "small", format: "qwen2.5-coder" });
    assert.deepEqual(both.route("next_edit"), { model: "big", format: "instruct" });
    const one = createCompletionService(io(settings({ auto: "small" }, models)));
    assert.equal(one.route("complete").model, "small");
    assert.equal(one.configured, true);
  });

  test("says why there is none: no section, an unknown model, no format, or a completion that is to think", () => {
    assert.equal(createCompletionService(io(settings(undefined, models))).configured, false);
    assert.throws(() => createCompletionService(io(settings(undefined, models))).route("auto"), /no completions section/);
    assert.throws(() => createCompletionService(io(settings({ auto: "nope" }, models))).route("auto"), /not in local_models/);
    assert.throws(() => createCompletionService(io(settings({ auto: "bare" }, { bare: {} }))).route("auto"), /no completion format/);
    const thinks = { t: { completion: { format: "instruct", thinking: true } } };
    assert.throws(() => createCompletionService(io(settings({ auto: "t" }, thinks))).route("auto"), /thinks is not supported/);
  });
});

describe("the completions setting", () => {
  test("takes the model for the pause, the one for what is asked for, and the limits; nothing else", () => {
    const ok = parse(settingsSchema, {
      completions: { auto: "a", explicit: "b", max_tokens: 64, edit_tokens: 256, debounce_ms: 0, timeout_ms: 5000 },
    });
    assert.equal(ok.completions?.explicit, "b");
    assert.throws(() => parse(settingsSchema, { completions: { auto: "a", model: "b" } }));
    assert.throws(() => parse(settingsSchema, { completions: { explicit: "b" } }));
    assert.throws(() => parse(settingsSchema, { completions: { auto: "a", debounce_ms: -1 } }));
  });
});

describe("asking for a suggestion", () => {
  test("goes to the server the host gave, to the model by its name, with the tokens and sampling the settings say, greedy when they say none", async () => {
    const s = server("1");
    const svc = createCompletionService(io(settings({ auto: "small", max_tokens: 33, debounce_ms: 0 }, models)), {
      fetch: s.fetch,
      connect: async () => ({ baseUrl: "http://host:1" }),
    });
    const out = await svc.suggest(input());
    assert.deepEqual(out?.edits, [{ start: 6, end: 6, text: "1" }]);
    assert.equal(s.asked[0]?.path, "/completion");
    assert.equal(s.asked[0]?.body["n_predict"], 33);
    assert.equal(s.asked[0]?.body["temperature"], 0);
    assert.equal(s.asked[0]?.body["model"], "small");
  });

  test("an instruct model is asked not to think, and its sampling from the settings is used", async () => {
    const s = server();
    const svc = createCompletionService(io(settings({ auto: "big", debounce_ms: 0 }, models)), {
      fetch: s.fetch,
      connect: async () => ({ baseUrl: "http://h" }),
    });
    const out = await svc.suggest(input({ mode: "complete" }));
    assert.equal(s.asked[0]?.path, "/v1/chat/completions");
    assert.deepEqual(s.asked[0]?.body["chat_template_kwargs"], { enable_thinking: false });
    assert.equal(s.asked[0]?.body["temperature"], 0.6);
    assert.equal(s.asked[0]?.body["top_p"], 0.9);
    assert.equal(out?.edits[0]?.text, "1");
  });

  test("a pause is waited for, and one that a newer pause replaces never reaches the model", async () => {
    const s = server("1");
    const waits: number[] = [];
    let release: () => void = () => undefined;
    const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise((resolve) => {
        waits.push(ms);
        const done = (): void => resolve();
        if (waits.length === 1) {
          release = done;
          signal.addEventListener("abort", done, { once: true });
        } else resolve();
      });
    const svc = createCompletionService(io(settings({ auto: "small", debounce_ms: 200 }, models)), {
      fetch: s.fetch,
      connect: async () => ({ baseUrl: "http://h" }),
      sleep,
    });
    const first = svc.suggest(input());
    const second = svc.suggest(input({ text: "x = fo();" }));
    assert.equal(await first, undefined, "the first was replaced");
    assert.equal((await second)?.edits.length, 1);
    release();
    assert.deepEqual(waits, [200, 200]);
    assert.equal(s.asked.length, 1);
  });

  test("a request for something asked for does not stop a pause being answered, and the caller can stop either", async () => {
    const s = server("1");
    const svc = createCompletionService(io(settings({ auto: "small", explicit: "small", debounce_ms: 0 }, models)), {
      fetch: s.fetch,
      connect: async () => ({ baseUrl: "http://h" }),
    });
    const [a, b] = await Promise.all([svc.suggest(input()), svc.suggest(input({ mode: "complete" }))]);
    assert.ok(a !== undefined && b !== undefined);
    const stop = new AbortController();
    const p = svc.suggest(input({ signal: stop.signal }));
    stop.abort();
    assert.equal(await p, undefined);
  });

  test("a host that could not be reached is an error, and is tried again for the next request", async () => {
    const s = server("1");
    let tries = 0;
    const svc = createCompletionService(io(settings({ auto: "small", debounce_ms: 0 }, models)), {
      fetch: s.fetch,
      connect: async () => {
        tries++;
        if (tries === 1) throw new Error("the local model host is stopped");
        return { baseUrl: "http://h" };
      },
    });
    await assert.rejects(svc.suggest(input()), /host is stopped/);
    assert.equal((await svc.suggest(input()))?.edits.length, 1);
  });
});

describe("a shown suggestion while the person types on", () => {
  const was = { text: "x = f();", cursor: 6 };
  const shown = { edits: [{ start: 6, end: 6, text: "foo(1" }], problems: [], format: "f" };
  test("shrinks while what they type is its start, and is dropped when they type anything else or move", () => {
    assert.deepEqual(advanceSuggestion(shown, was, { text: "x = f(fo);", cursor: 8 })?.edits, [{ start: 8, end: 8, text: "o(1" }]);
    assert.equal(advanceSuggestion(shown, was, { text: "x = f(fx);", cursor: 8 }), undefined);
    assert.equal(advanceSuggestion(shown, was, { text: "x = f(foo(1);", cursor: 11 }), undefined, "all of it typed");
    assert.equal(advanceSuggestion(shown, was, { text: "y = f(fo);", cursor: 8 }), undefined, "the text before changed");
    assert.equal(advanceSuggestion(shown, was, { text: "x = f();", cursor: 3 }), undefined, "moved back");
  });
});

describe("whether an edit session may hold several files", () => {
  const multi = (completions: Record<string, unknown> | undefined, m: Record<string, unknown>) =>
    createCompletionService(io(settings(completions, m))).multiFile();
  const sweep = { completion: { format: "sweep-next-edit" } };
  const zeta = { completion: { format: "zeta-2.1" } };

  test("is allowed when every model that is shown changes can be given those of several files", () => {
    assert.deepEqual(multi({ auto: "big" }, models), { ok: true });
    assert.deepEqual(multi({ auto: "small", explicit: "big" }, models), { ok: true }, "a fill-in model is never shown changes");
    assert.deepEqual(multi({ auto: "s" }, { s: sweep }), { ok: true });
  });

  test("is not, with the model that stops it named, when one cannot", () => {
    const r = multi({ auto: "z" }, { z: zeta });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /z \(zeta-2\.1\) is shown only the changes to the file being edited/);
    assert.equal(multi({ auto: "big", explicit: "z" }, { ...models, z: zeta }).ok, false);
  });

  test("is not when no model is shown changes, or the settings do not say", () => {
    assert.match(String(Reflect.get(multi({ auto: "small" }, models), "reason")), /fill-in/);
    assert.match(String(Reflect.get(multi(undefined, models), "reason")), /no completions section/);
    assert.match(String(Reflect.get(multi({ auto: "nope" }, models), "reason")), /not in local_models/);
  });
});
