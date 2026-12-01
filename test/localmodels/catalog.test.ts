import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { catalog, resolveName, samplingSettings } from "../../localmodels/catalog.ts";
import { localModelsSchema, modeSampling } from "../../localmodels/config.ts";
import { parse } from "../../src/validate.ts";

const config = parse(localModelsSchema, {
  defaults: { ctx_size: 8192 },
  models: {
    qwen: {
      hf: "o/qwen:Q4_K_M",
      ctx_size: 32768,
      aliases: ["q", "default"],
      description: "General use",
      tool_convention: "flat",
      sampling: { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0 },
      sampling_thinking: { temperature: 1, presence_penalty: 1.5 },
      thinking: "optional",
      dialect: "qwen-xml",
    },
    small: { url: "https://x.test/small.gguf" },
  },
});

describe("the catalog", () => {
  test("has each model under its name and aliases, with what the settings say", () => {
    const c = catalog(config);
    assert.deepEqual(Object.keys(c).sort(), ["default", "q", "qwen", "small"]);
    assert.deepEqual(c["q"], { context_window: 32768, description: "General use", tool_convention: "flat", thinking: "optional" });
    assert.deepEqual(c["small"], { context_window: 8192 }); // the default context size
  });

  test("the completion settings are one format or one for each way a request comes, and whether a completion may think", () => {
    const entry = (completion: unknown) =>
      parse(localModelsSchema, { models: { m: { url: "https://x.test/m.gguf", completion } } }).models["m"]!;
    assert.deepEqual(entry({ format: "instruct", thinking: false }).completion, { format: "instruct", thinking: false });
    assert.deepEqual(entry({ format: { auto: "instruct", explicit: "instruct-tools" } }).completion?.format, {
      auto: "instruct",
      explicit: "instruct-tools",
    });
    assert.throws(() => entry({ format: { auto: "instruct", other: "x" } }));
    assert.throws(() => entry({ thinking: "never" }));
  });

  test("resolves an alias to the name, and leaves what it does not know", () => {
    assert.equal(resolveName(config, "default"), "qwen");
    assert.equal(resolveName(config, "small"), "small");
    assert.equal(resolveName(config, "nope"), "nope");
  });

  test("a mode's sampling is the model's, with what the mode's setting says over it", () => {
    const m = config.models["qwen"]!;
    assert.deepEqual(modeSampling(m, true), { temperature: 1, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 1.5 });
    assert.deepEqual(modeSampling(m, false), m.sampling, "no setting for the mode: the model's own");
    assert.deepEqual(modeSampling(config.models["small"]!, true), {});
  });

  test("pins sampling as the adapter's model settings", () => {
    assert.deepEqual(samplingSettings(config.models["qwen"]!.sampling), { temperature: 0.6, top_p: 0.95, extra: { top_k: 20, min_p: 0 } });
    assert.deepEqual(samplingSettings(undefined), {});
    assert.deepEqual(samplingSettings({ temperature: 0 }), { temperature: 0 });
  });
});
