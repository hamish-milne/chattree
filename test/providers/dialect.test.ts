import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { emptySetup, type AgentSetup } from "../../transcript/setup.ts";
import { collectStream } from "../../providers/conformance.ts";
import { Assembler, type Dialect, type Emit } from "../../providers/dialect.ts";
import { userContent } from "../../providers/dialects/media.ts";
import { AdapterRegistry } from "../../providers/index.ts";
import { localModelsDefinition, type LocalModelsRuntime } from "../../providers/local-models.ts";
import type { ProviderError } from "../../providers/types.ts";
import { FakeServer } from "../support/fake-server.ts";

/** A toy format: `<r>…</r>` reasoning, `[[name {json}]]` a call, anything else text. Reads text that may arrive in any pieces. */
const toy: Dialect = {
  id: "toy",
  render: ({ context, options, date, effort }) => ({
    prompt: `${date}|${effort ?? "-"}|${String(options["tag"] ?? "")}|${context.system}|${context.turns.length}|${context.tools.map((t) => t.name).join(",")}`,
    stop: ["<STOP>"],
  }),
  parser: () => {
    let buf = "";
    let inCall = false;
    return {
      push(text): Emit[] {
        buf += text;
        const out: Emit[] = [];
        for (;;) {
          if (inCall) {
            const i = buf.indexOf("]]");
            if (i < 0) return out;
            const body = buf.slice(0, i);
            buf = buf.slice(i + 2);
            inCall = false;
            out.push({ kind: "call.end", raw: body });
          } else {
            const i = buf.indexOf("[[");
            if (i < 0) {
              if (buf.endsWith("[")) {
                out.push({ kind: "text", text: buf.slice(0, -1) });
                buf = "[";
              } else {
                out.push({ kind: "text", text: buf });
                buf = "";
              }
              return out;
            }
            if (i > 0) out.push({ kind: "text", text: buf.slice(0, i) });
            const sp = buf.indexOf(" ", i);
            if (sp < 0) {
              buf = buf.slice(i);
              return out;
            }
            out.push({ kind: "call.start", name: buf.slice(i + 2, sp) });
            buf = buf.slice(sp + 1);
            inCall = true;
          }
        }
      },
      end: () => (inCall ? [{ kind: "call.end", raw: buf }] : buf === "" ? [] : [{ kind: "text", text: buf }]),
    };
  },
};

/** A thinking format: the prompt ends inside `<t>` (or, with `opens: false`, before it, as for a model that opens its thinking itself); `</t>` ends the thinking. */
const thinker: Dialect = {
  id: "thinker",
  reasoning: { open: "<t>", close: "</t>", closing: "</t>\n" },
  render: ({ options }) => ({ prompt: `P${options["opens"] === false ? "" : "<t>"}`, stop: [] }),
  parser: (options) => {
    let inside = options["opens"] !== false;
    let buf = "";
    return {
      push(text): Emit[] {
        buf += text;
        const out: Emit[] = [];
        for (;;) {
          const tag = inside ? "</t>" : "<t>";
          const i = buf.indexOf(tag);
          if (i < 0) {
            out.push({ kind: inside ? "reasoning" : "text", text: buf });
            buf = "";
            return out;
          }
          out.push({ kind: inside ? "reasoning" : "text", text: buf.slice(0, i) });
          buf = buf.slice(i + tag.length).replace(/^\n/, "");
          inside = !inside;
        }
      },
      end: () => [],
    };
  },
};

const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
const last = (extra: object = {}) =>
  chunk({
    content: "",
    stop: true,
    stop_type: "eos",
    tokens_evaluated: 50,
    tokens_cached: 57,
    tokens_predicted: 7,
    timings: { cache_n: 30, prompt_n: 20 },
    ...extra,
  });

const rt = (server: FakeServer): LocalModelsRuntime => ({
  connect: async () => ({ baseUrl: server.url, ids: { qwen: "qwen@1a2b3c4d" } }),
  catalog: () => ({ qwen: { context_window: 16384 } }),
  resolve: (id) => id,
});
const setup = (settings: object): AgentSetup => ({
  ...emptySetup(),
  model: { provider: "local-models", id: "qwen", settings: { max_output_tokens: 99, ...settings } },
});
const context = {
  system: "SYS",
  instructions: undefined,
  turns: [{ role: "user" as const, parts: [{ type: "text" as const, text: "hi" }] }],
  tools: [{ name: "read", description: "d", input_schema: { type: "object" } }],
  cacheHints: [],
};

async function run(acts: string[] | ((n: number) => string[]), settings: object = { dialect: "toy" }, status = 200) {
  const server = await FakeServer.start(
    typeof acts === "function"
      ? (n) => ({ status, headers: { "content-type": "text/event-stream" }, acts: acts(n) })
      : [{ status, headers: { "content-type": "text/event-stream" }, acts }],
  );
  try {
    const def = new AdapterRegistry()
      .register(localModelsDefinition(rt(server), { dialects: [toy, thinker], today: () => "2026-11-11" }))
      .get("local-models")!;
    const adapter = def.create({ $tag: "local-models" }, { get: () => undefined });
    const result = await collectStream(adapter.stream({ context, setup: setup(settings), signal: new AbortController().signal }));
    return { result, server };
  } finally {
    await server.close();
  }
}

describe("a model with a dialect", () => {
  test("is sent the rendered prompt to /completion, with the sampling, the stop strings and special tokens on", async () => {
    const { result, server } = await run([chunk({ content: "ok", stop: false }), last()], {
      dialect: "toy",
      dialect_options: { tag: "T" },
      reasoning_effort: "high",
      temperature: 0.5,
      stop: ["X"],
      extra: { top_k: 20, prompt: "no", cache_prompt: false },
    });
    assert.equal(result.error, undefined);
    assert.equal(server.seen[0]!.url, "/completion");
    const body = JSON.parse(server.seen[0]!.body) as Record<string, unknown>;
    assert.equal(body["prompt"], "2026-11-11|high|T|SYS|1|read");
    assert.deepEqual(body["stop"], ["X", "<STOP>"]);
    assert.equal(body["n_predict"], 99);
    assert.equal(body["temperature"], 0.5);
    assert.equal(body["top_k"], 20);
    assert.equal(body["cache_prompt"], false);
    assert.equal(body["special"], true);
    assert.equal(body["stream"], true);
    assert.equal(body["model"], "qwen");
  });

  test("text and calls are read out of the raw stream, whatever the pieces", async () => {
    const pieces = ["Let me ", "look. [", '[read {"pa', 'th": "a.txt"}]', "]", " done"];
    const { result } = await run([...pieces.map((c) => chunk({ content: c, stop: false })), last()]);
    assert.equal(result.error, undefined);
    const c = result.completed!;
    assert.equal(c.stop_reason, "tool_use");
    assert.deepEqual(
      c.blocks.map((b) => b.type),
      ["text", "tool_call", "text"],
    );
    const call = c.blocks[1] as { name: string; args: unknown; call_id: string };
    assert.equal(call.name, "read");
    assert.deepEqual(call.args, { path: "a.txt" });
    assert.match(call.call_id, /^call_/);
    assert.deepEqual(result.events.filter((e) => e.type === "tool_call.start").length, 1);
  });

  test("a malformed call is a block with args_raw, not an error", async () => {
    const { result } = await run([chunk({ content: "[[read {not json}]]", stop: false }), last()]);
    assert.equal(result.error, undefined);
    const call = result.completed!.blocks[0] as { args: unknown; args_raw?: string };
    assert.deepEqual(call.args, {});
    assert.equal(call.args_raw, "{not json}");
  });

  test("a call cut off by the stream ending is closed as raw text", async () => {
    const { result } = await run([chunk({ content: '[[read {"a":', stop: false }), last()]);
    const call = result.completed!.blocks[0] as { args_raw?: string };
    assert.equal(call.args_raw, '{"a":');
  });

  test("usage comes from the final chunk, with cached tokens counted apart from the input", async () => {
    const { result } = await run([chunk({ content: "x", stop: false }), last()]);
    const u = result.completed!.usage;
    assert.equal(u.input_tokens, 20);
    assert.equal(u.cache_read_tokens, 30);
    assert.equal(u.output_tokens, 7);
    assert.equal(result.completed!.observed.model, "qwen@1a2b3c4d");
  });

  test("hitting the token limit is max_tokens", async () => {
    const { result } = await run([chunk({ content: "x", stop: false }), last({ stop_type: "limit" })]);
    assert.equal(result.completed!.stop_reason, "max_tokens");
  });

  test("a server error says what it said", async () => {
    const { result } = await run(
      [JSON.stringify({ error: { type: "exceed_context_size_error", message: "too long" } })],
      { dialect: "toy" },
      400,
    );
    const e = result.error as ProviderError;
    assert.equal(e.kind, "invalid_request");
    assert.match(e.message, /too long/);
  });

  test("an unknown dialect names the ones there are", async () => {
    const { result } = await run([last()], { dialect: "nope" });
    assert.match((result.error as ProviderError).message, /unknown dialect "nope"; known: thinker, toy/);
  });

  test("a dialect that does not write pictures is not given them to drop", async () => {
    const server = await FakeServer.start((_n, req) =>
      req.url.startsWith("/props")
        ? { status: 200, headers: { "content-type": "application/json" }, acts: [JSON.stringify({ modalities: { vision: true } })] }
        : { acts: [last()] },
    );
    try {
      const def = new AdapterRegistry().register(localModelsDefinition(rt(server), { dialects: [toy] })).get("local-models")!;
      const adapter = def.create({ $tag: "local-models" }, { get: () => undefined });
      const ctx = {
        ...context,
        turns: [
          {
            role: "user" as const,
            parts: [
              {
                type: "attachment" as const,
                kind: "image" as const,
                name: "a.png",
                mime: "image/png",
                sha256: "x",
                bytes: new Uint8Array(1),
              },
            ],
          },
        ],
      };
      const r = await collectStream(
        adapter.stream({ context: ctx, setup: setup({ dialect: "toy" }), signal: new AbortController().signal }),
      );
      assert.match((r.error as ProviderError).message, /does not write pictures into its prompt \(1 sent, 0 written\)/);
      assert.equal(server.seen.filter((x) => x.url === "/completion").length, 0);
    } finally {
      await server.close();
    }
  });

  test("the model's entry in the settings can name the dialect and its options; the thread need not", async () => {
    const acts = [chunk({ content: "ok", stop: false }), last()];
    const asked = async (thread: object, entry: { dialect: string; options?: Record<string, unknown> } | undefined) => {
      const server = await FakeServer.start([{ status: 200, headers: { "content-type": "text/event-stream" }, acts }]);
      try {
        const def = new AdapterRegistry()
          .register(localModelsDefinition({ ...rt(server), dialectOf: () => entry }, { dialects: [toy], today: () => "2026-11-11" }))
          .get("local-models")!;
        const adapter = def.create({ $tag: "local-models" }, { get: () => undefined });
        await collectStream(adapter.stream({ context, setup: setup(thread), signal: new AbortController().signal }));
        return server.seen[0]!;
      } finally {
        await server.close();
      }
    };
    const fromEntry = await asked({}, { dialect: "toy", options: { tag: "E" } });
    assert.equal(fromEntry.url, "/completion");
    assert.equal((JSON.parse(fromEntry.body) as Record<string, unknown>)["prompt"], "2026-11-11|-|E|SYS|1|read");
    const overridden = await asked({ dialect: "toy", dialect_options: { tag: "T" } }, { dialect: "toy", options: { tag: "E" } });
    assert.match(
      String((JSON.parse(overridden.body) as Record<string, unknown>)["prompt"]),
      /\|T\|/,
      "the thread's own setting comes first",
    );
    assert.equal((await asked({}, undefined)).url, "/v1/chat/completions", "no entry, no dialect");
  });

  test("without a dialect the chat endpoint is used as before", async () => {
    const server = await FakeServer.start([
      {
        acts: [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "a" }, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ],
      },
    ]);
    try {
      const def = new AdapterRegistry().register(localModelsDefinition(rt(server), { dialects: [toy] })).get("local-models")!;
      const adapter = def.create({ $tag: "local-models" }, { get: () => undefined });
      await collectStream(adapter.stream({ context, setup: setup({}), signal: new AbortController().signal }));
      assert.equal(server.seen[0]!.url, "/v1/chat/completions");
    } finally {
      await server.close();
    }
  });

  test("changing the dialect or its options is a cache break", () => {
    const def = localModelsDefinition(rt(undefined as never), { dialects: [toy] });
    const adapter = def.create({ $tag: "local-models" } as never, { get: () => undefined });
    assert.equal(
      adapter.classify!(setup({ dialect: "toy" }), setup({ dialect: "toy", dialect_options: { a: 1 } }), { midLoop: false }).length,
      1,
    );
    assert.equal(adapter.classify!(setup({ dialect: "toy" }), setup({ dialect: "toy" }), { midLoop: false }).length, 0);
  });
});

describe("pictures to the server", () => {
  const picture = {
    type: "attachment" as const,
    kind: "image" as "image" | "audio",
    name: "a.png",
    mime: "image/png",
    sha256: "0".repeat(64),
    bytes: Uint8Array.from([1, 2, 3]),
  };
  const ctx = { ...context, turns: [{ role: "user" as const, parts: [picture, { type: "text" as const, text: "what?" }] }], tools: [] };
  // A dialect that writes a user turn's text and pictures as the server's marker, the way the families do.
  const seeing: Dialect = {
    ...toy,
    id: "seeing",
    render: (i) => {
      const media: (typeof picture)[] = [];
      return {
        prompt: userContent((i.context.turns[0] as unknown as { parts: never[] }).parts, i.marker, media),
        stop: [],
        ...(media.length === 0 ? {} : { media }),
      };
    },
  };
  const sse = (acts: string[]) => ({ status: 200, headers: { "content-type": "text/event-stream" }, acts });
  const adapterFor = (server: FakeServer) =>
    new AdapterRegistry()
      .register(localModelsDefinition(rt(server), { dialects: [seeing], today: () => "2026-11-11" }))
      .get("local-models")!
      .create({ $tag: "local-models" }, { get: () => undefined });
  const ask = (server: FakeServer, c = ctx) =>
    collectStream(adapterFor(server).stream({ context: c, setup: setup({ dialect: "seeing" }), signal: new AbortController().signal }));

  test("the prompt goes with the pictures as base64, in the server's own marker", async () => {
    const server = await FakeServer.start((_n, req) =>
      req.url.startsWith("/props")
        ? {
            status: 200,
            headers: { "content-type": "application/json" },
            acts: [JSON.stringify({ modalities: { vision: true }, media_marker: "<__media_x__>" })],
          }
        : sse([chunk({ content: "a cat", stop: false }), last()]),
    );
    try {
      const result = await ask(server);
      assert.equal(result.error, undefined);
      const body = JSON.parse(server.seen.find((r) => r.url === "/completion")!.body) as {
        prompt: { prompt_string: string; multimodal_data: string[] };
      };
      assert.deepEqual(body.prompt, {
        prompt_string: "<__media_x__>\nwhat?",
        multimodal_data: [Buffer.from([1, 2, 3]).toString("base64")],
      });
      assert.match(server.seen.find((r) => r.url.startsWith("/props"))!.url, /^\/props\?model=/);
    } finally {
      await server.close();
    }
  });
  test("a server without a projector is told so, and nothing is sent to /completion", async () => {
    const server = await FakeServer.start((_n, req) =>
      req.url.startsWith("/props")
        ? { status: 200, headers: { "content-type": "application/json" }, acts: [JSON.stringify({ modalities: { vision: false } })] }
        : sse([last()]),
    );
    try {
      const result = await ask(server);
      assert.match((result.error as ProviderError).message, /no multimodal projector/);
      assert.equal(server.seen.filter((r) => r.url === "/completion").length, 0);
    } finally {
      await server.close();
    }
  });
  test("sound goes only to a server whose projector can hear, in the same way as a picture", async () => {
    const sound = { ...picture, kind: "audio" as const, name: "a.wav", mime: "audio/wav" };
    const hearing = { ...ctx, turns: [{ role: "user" as const, parts: [sound, { type: "text" as const, text: "what?" }] }] };
    const mute = await FakeServer.start((_n, req) =>
      req.url.startsWith("/props")
        ? {
            status: 200,
            headers: { "content-type": "application/json" },
            acts: [JSON.stringify({ modalities: { vision: true, audio: false } })],
          }
        : sse([last()]),
    );
    try {
      assert.match(((await ask(mute, hearing)).error as ProviderError).message, /cannot take sound/);
      assert.equal(mute.seen.filter((r) => r.url === "/completion").length, 0);
    } finally {
      await mute.close();
    }
    const ear = await FakeServer.start((_n, req) =>
      req.url.startsWith("/props")
        ? {
            status: 200,
            headers: { "content-type": "application/json" },
            acts: [JSON.stringify({ modalities: { vision: false, audio: true } })],
          }
        : sse([chunk({ content: "a beep", stop: false }), last()]),
    );
    try {
      const result = await ask(ear, hearing);
      assert.equal(result.error, undefined);
      const body = JSON.parse(ear.seen.find((r) => r.url === "/completion")!.body) as { prompt: { multimodal_data: string[] } };
      assert.deepEqual(body.prompt.multimodal_data, [Buffer.from([1, 2, 3]).toString("base64")]);
    } finally {
      await ear.close();
    }
  });
  test("a build that does not say its marker gets the default one, and text-only requests do not ask", async () => {
    const server = await FakeServer.start((_n, req) =>
      req.url.startsWith("/props") ? { status: 404, acts: [] } : sse([chunk({ content: "ok", stop: false }), last()]),
    );
    try {
      await ask(server);
      assert.equal(
        (JSON.parse(server.seen.find((r) => r.url === "/completion")!.body) as { prompt: { prompt_string: string } }).prompt.prompt_string,
        "<__media__>\nwhat?",
      );
      const before = server.seen.length;
      await ask(server, { ...context, tools: [] });
      assert.equal(server.seen.slice(before).filter((r) => r.url.startsWith("/props")).length, 0);
    } finally {
      await server.close();
    }
  });
  test("text that holds the marker is refused, since it would be taken for a picture", async () => {
    const server = await FakeServer.start((_n, req) =>
      req.url.startsWith("/props")
        ? {
            status: 200,
            headers: { "content-type": "application/json" },
            acts: [JSON.stringify({ modalities: { vision: true }, media_marker: "<__m__>" })],
          }
        : sse([last()]),
    );
    try {
      const result = await ask(server, { ...ctx, turns: [{ role: "user", parts: [picture, { type: "text", text: "say <__m__>" }] }] });
      assert.match((result.error as ProviderError).message, /contains the server's picture marker/);
    } finally {
      await server.close();
    }
  });
});

describe("the assembler", () => {
  test("reasoning, text and calls become separate blocks in order, and open ones are closed at the end", () => {
    const a = new Assembler("p", () => "c1");
    a.feed([
      { kind: "reasoning", text: "think" },
      { kind: "text", text: "say" },
      { kind: "call.start", name: "x" },
      { kind: "call.args", delta: '{"a"' },
      { kind: "call.args", delta: ":1}" },
    ]);
    a.end();
    assert.deepEqual(a.blocks, [
      { type: "reasoning", provider: "p", visible: "think" },
      { type: "text", text: "say" },
      { type: "tool_call", call_id: "c1", name: "x", args: { a: 1 } },
    ]);
  });
  test("a call the dialect could not read keeps what the model wrote and carries the error to say, which the registry answers with", async () => {
    const a = new Assembler("p", () => "c1");
    a.feed([
      { kind: "call.start", name: "x" },
      { kind: "call.end", raw: '{"cmd": {}}', error: "say this" },
    ]);
    a.end();
    assert.deepEqual(a.blocks, [
      { type: "tool_call", call_id: "c1", name: "x", args: {}, args_raw: '{"cmd": {}}', ext: { call_error: "say this" } },
    ]);
    const { ToolRegistry } = await import("../../harness/tools/registry.ts");
    const reg = new ToolRegistry([
      {
        definition: { name: "x", description: "d", input_schema: { type: "object", properties: {} } },
        execute: () => Promise.resolve({ content: "" }),
      },
    ]);
    assert.deepEqual(reg.check(a.blocks[0] as never), { error: "say this" });
  });
});

describe("a special token the server gives no text", () => {
  // llama-server sends a token its vocabulary marks unused as an empty piece even with `special` on (the Mistral GGUFs do it for [TOOL_CALLS] and [ARGS]),
  // but the chunk still names the token, so the transport finds the id with /tokenize and puts the text back.
  const marked: Dialect = { ...toy, id: "marked", markers: ["[[", "]]"] };
  const sse = (acts: string[]) => ({ status: 200, headers: { "content-type": "text/event-stream" }, acts });
  test("the text of a marker comes back from its id", async () => {
    const server = await FakeServer.start((_n, req) => {
      if (req.url === "/tokenize")
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          acts: [JSON.stringify({ tokens: [(JSON.parse(req.body) as { content: string }).content === "[[" ? 9 : 32] })],
        };
      return sse([
        chunk({ content: "", tokens: [9], stop: false }),
        chunk({ content: "read ", tokens: [5], stop: false }),
        chunk({ content: '{"path": "a"}', tokens: [6], stop: false }),
        chunk({ content: "", tokens: [32], stop: false }),
        last(),
      ]);
    });
    try {
      const def = new AdapterRegistry()
        .register(localModelsDefinition(rt(server), { dialects: [marked], today: () => "2026-11-11" }))
        .get("local-models")!;
      const adapter = def.create({ $tag: "local-models" }, { get: () => undefined });
      const result = await collectStream(
        adapter.stream({ context, setup: setup({ dialect: "marked" }), signal: new AbortController().signal }),
      );
      assert.equal(result.error, undefined);
      assert.equal(server.seen.filter((r) => r.url === "/tokenize").length, 2);
      assert.equal(server.seen.at(-1)!.url, "/completion");
      assert.equal((JSON.parse(server.seen.at(-1)!.body) as Record<string, unknown>)["return_tokens"], true);
      const call = result.completed!.blocks[0] as { name: string; args: unknown };
      assert.equal(call.name, "read");
      assert.deepEqual(call.args, { path: "a" });
    } finally {
      await server.close();
    }
  });
  test("a lookup that failed (the model was still loading) is made again by the next request", async () => {
    let tokenizeCalls = 0;
    const server = await FakeServer.start((_n, req) => {
      if (req.url === "/tokenize") {
        tokenizeCalls++;
        if (tokenizeCalls <= 2) return { status: 503, acts: ["loading"] };
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          acts: [JSON.stringify({ tokens: [(JSON.parse(req.body) as { content: string }).content === "[[" ? 9 : 32] })],
        };
      }
      return sse([
        chunk({ content: "", tokens: [9], stop: false }),
        chunk({ content: "read ", tokens: [5], stop: false }),
        chunk({ content: '{"path": "a"}', tokens: [6], stop: false }),
        chunk({ content: "", tokens: [32], stop: false }),
        last(),
      ]);
    });
    try {
      const def = new AdapterRegistry()
        .register(localModelsDefinition(rt(server), { dialects: [marked], today: () => "2026-11-11" }))
        .get("local-models")!;
      const adapter = def.create({ $tag: "local-models" }, { get: () => undefined });
      const ask = () =>
        collectStream(adapter.stream({ context, setup: setup({ dialect: "marked" }), signal: new AbortController().signal }));
      const first = await ask();
      assert.deepEqual(
        first.completed!.blocks.map((b) => b.type),
        ["text"],
      ); // no markers yet: the call is plain text
      const second = await ask();
      assert.deepEqual(
        second.completed!.blocks.map((b) => b.type),
        ["tool_call"],
      );
      await ask();
      assert.equal(tokenizeCalls, 4); // answered once, and then remembered
    } finally {
      await server.close();
    }
  });
  test("a server that cannot tokenize leaves the stream as it is", async () => {
    const server = await FakeServer.start((_n, req) =>
      req.url === "/tokenize" ? { status: 404, acts: ["no"] } : sse([chunk({ content: "plain", tokens: [5], stop: false }), last()]),
    );
    try {
      const def = new AdapterRegistry()
        .register(localModelsDefinition(rt(server), { dialects: [marked], today: () => "2026-11-11" }))
        .get("local-models")!;
      const adapter = def.create({ $tag: "local-models" }, { get: () => undefined });
      const result = await collectStream(
        adapter.stream({ context, setup: setup({ dialect: "marked" }), signal: new AbortController().signal }),
      );
      assert.equal(result.error, undefined);
      assert.deepEqual(result.completed!.blocks, [{ type: "text", text: "plain" }]);
    } finally {
      await server.close();
    }
  });
});

describe("a thinking budget, for a dialect", () => {
  const limit = (text: string, n: number) => [
    chunk({ content: text, stop: false }),
    last({ stop_type: "limit", tokens_predicted: n, timings: { cache_n: 3 } }),
  ];
  const bodyOf = (server: FakeServer, i: number) => JSON.parse(server.seen[i]!.body) as Record<string, unknown>;

  test("a model still thinking at the budget has its thinking ended for it and goes on from there, as one answer", async () => {
    const { result, server } = await run(
      (n) => (n === 0 ? limit("hmm, let me", 4) : [chunk({ content: "the answer", stop: false }), last({ tokens_predicted: 3 })]),
      {
        dialect: "thinker",
        reasoning_budget: 4,
        max_output_tokens: 20,
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(server.seen.length, 2);
    const [a, b] = [bodyOf(server, 0), bodyOf(server, 1)];
    assert.equal(a["n_predict"], 4);
    assert.equal(a["reasoning_budget_tokens"], undefined, "the server cannot count what the prompt wrote");
    assert.equal(a["prompt"], "P<t>");
    assert.equal(b["prompt"], "P<t>hmm, let me</t>\n");
    assert.equal(b["n_predict"], 16);
    const c = result.completed!;
    assert.deepEqual(
      c.blocks.map((x) => [x.type, x.type === "text" ? x.text : x.type === "reasoning" ? x.visible : ""]),
      [
        ["reasoning", "hmm, let me"],
        ["text", "the answer"],
      ],
    );
    assert.equal(c.stop_reason, "end_turn");
    // The prompt and what was reused of it are the first request's; the tokens are both requests'.
    assert.equal(c.usage.input_tokens, 47);
    assert.equal(c.usage.cache_read_tokens, 3);
    assert.equal(c.usage.output_tokens, 7);
    assert.equal(result.events.filter((e) => e.type === "started").length, 1);
  });

  test("a model that is done thinking in time is asked once", async () => {
    const { result, server } = await run([chunk({ content: "short</t>\nok", stop: false }), last()], {
      dialect: "thinker",
      reasoning_budget: 4,
      max_output_tokens: 20,
    });
    assert.equal(server.seen.length, 1);
    assert.equal(bodyOf(server, 0)["n_predict"], 4, "the first request is cut at the budget, whatever comes");
    assert.deepEqual(
      result.completed!.blocks.map((b) => b.type),
      ["reasoning", "text"],
    );
  });

  test("a model that is answering when the budget runs out goes on with nothing written for it", async () => {
    const { result, server } = await run(
      (n) => (n === 0 ? limit("r</t>\nthe ans", 4) : [chunk({ content: "wer", stop: false }), last({ tokens_predicted: 1 })]),
      {
        dialect: "thinker",
        reasoning_budget: 4,
        max_output_tokens: 20,
      },
    );
    assert.equal(bodyOf(server, 1)["prompt"], "P<t>r</t>\nthe ans");
    const text = result.completed!.blocks.find((b) => b.type === "text");
    assert.equal(text?.type === "text" ? text.text : "", "the answer");
  });

  test("a budget that is not smaller than the reply limit changes nothing", async () => {
    const { server } = await run([chunk({ content: "x", stop: false }), last()], {
      dialect: "thinker",
      reasoning_budget: 20,
      max_output_tokens: 20,
    });
    assert.equal(server.seen.length, 1);
    assert.equal(bodyOf(server, 0)["n_predict"], 20);
  });

  test("a model that opens its thinking itself is counted by the server, through the dialect's tags", async () => {
    const { server } = await run([chunk({ content: "x", stop: false }), last()], {
      dialect: "thinker",
      dialect_options: { opens: false },
      reasoning_budget: 4,
      max_output_tokens: 20,
    });
    const a = bodyOf(server, 0);
    assert.equal(a["n_predict"], 20);
    assert.equal(a["reasoning_budget_tokens"], 4);
    assert.equal(a["reasoning_budget_start_tag"], "<t>");
    assert.deepEqual(a["reasoning_budget_end_tags"], ["</t>"]);
  });

  test("a dialect with no thinking, or no budget, is sent as it was", async () => {
    const a = await run([chunk({ content: "x", stop: false }), last()], { dialect: "toy", reasoning_budget: 4 });
    assert.equal(bodyOf(a.server, 0)["n_predict"], 99);
    const b = await run([chunk({ content: "x", stop: false }), last()], { dialect: "thinker" });
    assert.equal(bodyOf(b.server, 0)["n_predict"], 99);
    assert.equal(bodyOf(b.server, 0)["reasoning_budget_tokens"], undefined);
  });
});

describe("the gemma dialect's thinking tags", () => {
  test("are the ones its prompts and parser use, so that a budget can be kept", async () => {
    const { gemma } = await import("../../providers/dialects/gemma.ts");
    const tags = gemma.reasoning;
    assert.ok(tags !== undefined);
    const ask = (tail: object[]) =>
      gemma.render({
        context: { ...context, tools: [], turns: [{ role: "user", parts: [{ type: "text", text: "hi" }] }, ...(tail as never[])] },
        options: {},
        effort: undefined,
        date: "2026-11-11",
        provider: "local-models",
        model: "gemma",
      }).prompt;
    // On a fresh turn the model opens the channel itself.
    assert.ok(!ask([]).trimEnd().endsWith(tags.open));
    // What the template writes to end a thought, and what the parser reads as its end.
    assert.ok(tags.closing.endsWith(tags.close));
    const p = gemma.parser({}, [], "<|channel>thought\n");
    const out = [...p.push(`pondering${tags.closing}answer`), ...p.end("stop")];
    assert.deepEqual(
      out.map((e) => [e.kind, "text" in e ? e.text : ""]).filter(([, t]) => t !== ""),
      [
        ["reasoning", "pondering"],
        ["text", "answer"],
      ],
    );
  });
});
