import assert from "node:assert/strict";
import { posix, win32 } from "node:path";
import { describe, test } from "node:test";
import { localModelsSchema, modelSource } from "../../localmodels/config.ts";
import { commandLine, dataDir, downloadList, presetIni, routerArgs, sourceHash } from "../../localmodels/plan.ts";
import { parse as parseValue, safeParse } from "../../src/validate.ts";

const parse = (v: unknown) => parseValue(localModelsSchema, v);
const bad = (v: unknown) => {
  const r = safeParse(localModelsSchema, v);
  assert.equal(r.ok, false);
  return r.ok ? "" : r.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
};

describe("the local_models section", () => {
  test("has defaults", () => {
    const c = parse({});
    assert.equal(c.engine, "router");
    assert.deepEqual(c.server, { host: "127.0.0.1", port: "auto", models_max: 1, health_timeout: 60, webui: false, args: [] });
    assert.equal(c.llama_cpp.backend, "auto");
    assert.deepEqual(c.models, {});
  });

  test("a model has a url or hf, not both, not neither", () => {
    assert.match(bad({ models: { a: {} } }), /either url or hf/);
    assert.match(bad({ models: { a: { url: "https://x.test/a.gguf", hf: "o/r" } } }), /either url or hf/);
    assert.match(bad({ models: { a: { url: "https://x.test/a.gguf", file: "b.gguf" } } }), /file goes with hf/);
    assert.match(bad({ models: { a: { hf: "o/r", mmproj: { url: "https://x.test/p.gguf", file: "p.gguf" } } } }), /not both/);
    assert.match(bad({ models: { a: { url: "https://x.test/a.gguf", mmproj: { file: "p.gguf" } } } }), /belongs to a Hugging Face/);
  });

  test("tags, names and unknown keys are checked", () => {
    assert.match(bad({ llama_cpp: { tag: "latest" } }), /tag/);
    parse({ llama_cpp: { tag: "b12110" } });
    parse({ llama_cpp: { tag: "v0.9.0" } });
    assert.match(bad({ models: { "bad name": { hf: "o/r" } } }), /bad name/);
    assert.match(bad({ models: { a: { hf: "o/r", nope: 1 } } }), /nope|Unrecognized/);
    assert.match(bad({ models: { a: { hf: "o/r", aliases: ["b"] }, b: { hf: "o/s" } } }), /also used by/);
  });

  test("a source is a file, or a quantisation to look up", () => {
    assert.deepEqual(modelSource(parse({ models: { a: { url: "https://x.test/d/Model%20Q4.gguf?download=1" } } }).models["a"]!), {
      kind: "url",
      url: "https://x.test/d/Model%20Q4.gguf?download=1",
      file: "Model Q4.gguf",
    });
    assert.equal(modelSource(parse({ models: { a: { url: "https://x.test/d/model" } } }).models["a"]!), undefined);
    assert.deepEqual(modelSource(parse({ models: { a: { hf: "o/r:Q4_K_M" } } }).models["a"]!), {
      kind: "hf-quant",
      repo: "o/r",
      revision: "main",
      quant: "Q4_K_M",
    });
    assert.deepEqual(modelSource(parse({ models: { a: { hf: "o/r", file: "sub/m.gguf", revision: "v1" } } }).models["a"]!), {
      kind: "hf",
      repo: "o/r",
      revision: "v1",
      file: "sub/m.gguf",
    });
  });
});

describe("the data directory", () => {
  const posixHost = { platform: "posix" as const, path: posix };
  const windowsHost = { platform: "windows" as const, path: win32 };
  test("settings, CHATTREE_DATA, then the user's data directory", () => {
    assert.equal(dataDir(posixHost, { CHATTREE_DATA: "/e" }, "/s"), "/s");
    assert.equal(dataDir(posixHost, { CHATTREE_DATA: "/e" }, undefined), "/e");
    assert.equal(dataDir(posixHost, { XDG_DATA_HOME: "/x", HOME: "/h" }, undefined), "/x/chattree");
    assert.equal(dataDir(posixHost, { HOME: "/h" }, undefined), "/h/.local/share/chattree");
    assert.equal(dataDir(posixHost, {}, undefined), undefined);
    assert.equal(
      dataDir(windowsHost, { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, undefined),
      "C:\\Users\\a\\AppData\\Local\\chattree",
    );
  });
});

describe("the plan", () => {
  const config = parse({
    hf_token_env: "HF_TOKEN",
    defaults: { ctx_size: 8192, flash_attn: "on", options: { "rope-scale": 2 } },
    server: { port: 8089, models_max: 2 },
    models: {
      zeta: { hf: "o/z:Q4_K_M", sampling: { temperature: 0.6, top_k: 20 } },
      alpha: {
        url: "https://x.test/a/alpha-q8.gguf",
        sha256: "A".repeat(64),
        ctx_size: 32768,
        dialect: { template: "chat.jinja" },
        load_on_startup: true,
        mmproj: { url: "https://x.test/a/mm.gguf" },
      },
      vision: { hf: "o/v", file: "dir/v-q4.gguf", mmproj: { file: "dir/mm.gguf" }, embeddings: false },
      broken: { url: "https://x.test/a/noext" },
    },
  });

  test("lists the files to fetch in model order, with where they go", () => {
    const { downloads, issues } = downloadList(config, posix, "/data");
    assert.deepEqual(
      issues.map((i) => i.model),
      ["broken"],
    );
    assert.deepEqual(
      downloads.map((d) => [d.model, d.role, d.url, d.dest, d.sha256]),
      [
        [
          "alpha",
          "model",
          "https://x.test/a/alpha-q8.gguf",
          `/data/files/${sourceHash("https://x.test/a/alpha-q8.gguf")}/alpha-q8.gguf`,
          "a".repeat(64),
        ],
        ["alpha", "mmproj", "https://x.test/a/mm.gguf", `/data/files/${sourceHash("https://x.test/a/mm.gguf")}/mm.gguf`, undefined],
        [
          "vision",
          "model",
          "https://huggingface.co/o/v/resolve/main/dir/v-q4.gguf",
          `/data/files/${sourceHash("https://huggingface.co/o/v/resolve/main/dir/v-q4.gguf")}/v-q4.gguf`,
          undefined,
        ],
        [
          "vision",
          "mmproj",
          "https://huggingface.co/o/v/resolve/main/dir/mm.gguf",
          `/data/files/${sourceHash("https://huggingface.co/o/v/resolve/main/dir/mm.gguf")}/mm.gguf`,
          undefined,
        ],
        ["zeta", "model", undefined, undefined, undefined],
      ],
    );
    assert.deepEqual(downloads.at(-1)?.resolve, { repo: "o/z", revision: "main", quant: "Q4_K_M" });
  });

  test("a projector or draft model is auto, a url, a file of the model's repository, or another repository", () => {
    const c = parse({
      models: {
        a: { hf: "o/m:Q4_K_M", mmproj: "auto", speculative: { type: "draft-mtp", draft: "auto", draft_max: 4 } },
        b: { hf: "o/m:Q4_K_M", mmproj: { file: "mm/p.gguf" }, speculative: { type: "draft-simple", draft: { hf: "o/small:Q8_0" } } },
        c: {
          url: "https://x.test/c.gguf",
          mmproj: { url: "https://x.test/p.gguf" },
          speculative: { type: "draft-simple", draft: { hf: "o/small", file: "s.gguf", revision: "v1" } },
        },
      },
    });
    const d = downloadList(c, posix, "/data").downloads.map((x) => [x.model, x.role, x.url, x.resolve]);
    assert.deepEqual(d, [
      ["a", "model", undefined, { repo: "o/m", revision: "main", quant: "Q4_K_M" }],
      ["a", "mmproj", undefined, { repo: "o/m", revision: "main", quant: undefined, pick: "mmproj" }],
      ["a", "draft", undefined, { repo: "o/m", revision: "main", quant: undefined, pick: "draft" }],
      ["b", "model", undefined, { repo: "o/m", revision: "main", quant: "Q4_K_M" }],
      ["b", "mmproj", "https://huggingface.co/o/m/resolve/main/mm/p.gguf", undefined],
      ["b", "draft", undefined, { repo: "o/small", revision: "main", quant: "Q8_0", pick: "draft" }],
      ["c", "model", "https://x.test/c.gguf", undefined],
      ["c", "mmproj", "https://x.test/p.gguf", undefined],
      ["c", "draft", "https://huggingface.co/o/small/resolve/v1/s.gguf", undefined],
    ]);
  });

  test("what a projector or draft model needs is checked", () => {
    assert.match(
      bad({ models: { a: { url: "https://x.test/a.gguf", mmproj: "auto" } } }),
      /auto looks in the model's Hugging Face repository/,
    );
    assert.match(bad({ models: { a: { hf: "o/m", speculative: { type: "draft-mtp" } } } }), /needs a draft/);
    assert.match(bad({ models: { a: { hf: "o/m", speculative: { type: "ngram-mod", draft: "auto" } } } }), /has no draft model/);
    assert.match(bad({ models: { a: { hf: "o/m", speculative: { type: "draft-mtp", draft: "auto", ngram_n: 4 } } } }), /no n-gram options/);
    assert.match(bad({ models: { a: { hf: "o/m", mmproj: {} } } }), /give a url, a file, an hf repository, or auto/);
    assert.match(bad({ defaults: { speculative: { type: "draft-mtp", draft: "auto" } }, models: {} }), /belongs to one model/);
  });

  test("the draft model and its options are written to the preset", () => {
    const c = parse({ models: { a: { hf: "o/m:Q4_K_M", speculative: { type: "draft-mtp", draft: "auto", draft_max: 4, p_min: 0.5 } } } });
    const ini = presetIni(c, { a: { file: "/a.gguf", draft: "/mtp.gguf" } });
    assert.match(
      ini,
      /\[a\]\nmodel = \/a\.gguf\nmodel-draft = \/mtp\.gguf\nspec-type = draft-mtp\nspec-draft-n-max = 4\nspec-draft-p-min = 0\.5\n/,
    );
  });

  test("models with the same source keep one file", () => {
    const c = parse({
      models: {
        a: { url: "https://x.test/m/same.gguf" },
        b: { url: "https://x.test/m/same.gguf", speculative: "ngram-mod" },
        c: { url: "https://x.test/other/same.gguf" },
      },
    });
    const dests = downloadList(c, posix, "/data").downloads.map((d) => d.dest);
    assert.equal(dests[0], dests[1]);
    assert.notEqual(dests[0], dests[2]);
  });

  test("the dialect setting asks for the server's own engine only for `jinja` and for a template file", () => {
    const mk = (dialect: unknown): string =>
      presetIni(
        parseValue(localModelsSchema, { models: { m: { url: "https://x.test/m.gguf", ...(dialect === undefined ? {} : { dialect }) } } }),
        {
          m: { file: "/m.gguf" },
        },
      );
    assert.match(mk("jinja"), /^jinja = true$/m);
    assert.doesNotMatch(mk(undefined), /jinja/);
    assert.doesNotMatch(mk("gemma"), /jinja/, "a dialect of ours does not use the server's template");
    assert.match(mk({ template: "t.jinja" }), /^jinja = true$/m);
  });

  test("writes the same preset every time, in name order", () => {
    const files = {
      zeta: { file: "/data/models/zeta/z.gguf" },
      alpha: { file: "/data/models/alpha/alpha-q8.gguf", mmproj: "/data/models/alpha/mm.gguf", template: "/t/chat.jinja" },
      vision: { file: "/data/models/vision/v-q4.gguf" },
    };
    const a = presetIni(config, files);
    assert.equal(a, presetIni(config, { ...files }));
    assert.equal(
      a,
      `version = 1

[*]
ctx-size = 8192
flash-attn = on
rope-scale = 2

[alpha]
model = /data/models/alpha/alpha-q8.gguf
mmproj = /data/models/alpha/mm.gguf
chat-template-file = /t/chat.jinja
jinja = true
ctx-size = 32768
load-on-startup = true

[vision]
model = /data/models/vision/v-q4.gguf

[zeta]
model = /data/models/zeta/z.gguf
temp = 0.6
top-k = 20
`,
    );
  });

  test("a model whose file is not there yet is left out of the preset", () => {
    assert.doesNotMatch(presetIni(config, { alpha: { file: "/a.gguf" } }), /\[zeta\]|\[vision\]/);
  });

  test("starts the router with the settled port", () => {
    assert.deepEqual(routerArgs(config, "/data/preset.ini", 8089), [
      "--models-preset",
      "/data/preset.ini",
      "--host",
      "127.0.0.1",
      "--port",
      "8089",
      "--models-max",
      "2",
      "--no-webui",
    ]);
    assert.ok(!routerArgs(parse({ server: { webui: true } }), "/p.ini", 1).includes("--no-webui"));
  });

  test("extra arguments for the server come last, as given, and are a list of strings", () => {
    const c = parse({ server: { args: ["--cache-reuse", "64", "--slot-save-path", "/tmp/my slots"] } });
    assert.deepEqual(routerArgs(c, "/p.ini", 1).slice(-4), ["--cache-reuse", "64", "--slot-save-path", "/tmp/my slots"]);
    assert.deepEqual(parse({}).server.args, []);
    assert.match(bad({ server: { args: "--cache-reuse 64" } }), /args/);
  });

  test("a command line is written so that a shell reads it back to the same arguments", () => {
    assert.equal(commandLine("/opt/llama-server", ["--port", "8080"]), "/opt/llama-server --port 8080");
    assert.equal(commandLine("/a b/llama-server", ["--x", "it's", ""]), "'/a b/llama-server' --x 'it'\\''s' ''");
  });

  test("speculative decoding is written as the server's own options", () => {
    const c = parse({
      defaults: { speculative: "ngram-mod" },
      models: {
        a: {
          url: "https://x.test/a.gguf",
          speculative: { type: "ngram-map-k", ngram_n: 8, ngram_m: 16, min_hits: 2, draft_max: 64, draft_min: 4 },
        },
        b: { url: "https://x.test/b.gguf" },
      },
    });
    const ini = presetIni(c, { a: { file: "/a.gguf" }, b: { file: "/b.gguf" } });
    assert.match(ini, /\[\*\]\nspec-type = ngram-mod\n/);
    assert.match(
      ini,
      /\[a\]\nmodel = \/a\.gguf\nspec-type = ngram-map-k\nspec-draft-n-max = 64\nspec-draft-n-min = 4\nspec-ngram-map-k-size-n = 8\nspec-ngram-map-k-size-m = 16\nspec-ngram-map-k-min-hits = 2\n/,
    );
    assert.match(bad({ models: { a: { url: "https://x.test/a.gguf", speculative: "ngram-fast" } } }), /speculative/);
    const mod = parse({
      models: { a: { url: "https://x.test/a.gguf", speculative: { type: "ngram-mod", ngram_n: 24, draft_min: 48, draft_max: 64 } } },
    });
    assert.match(
      presetIni(mod, { a: { file: "/a.gguf" } }),
      /spec-type = ngram-mod\nspec-ngram-mod-n-match = 24\nspec-ngram-mod-n-min = 48\nspec-ngram-mod-n-max = 64\n/,
    );
    assert.match(
      bad({ models: { a: { url: "https://x.test/a.gguf", speculative: { type: "ngram-mod", min_hits: 2 } } } }),
      /ngram-mod has no/,
    );
  });
});
