import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { effectiveDialect } from "../../app/providers.ts";
import { localModelsSchema, type ModelEntry } from "../../localmodels/config.ts";
import { parse } from "../../src/validate.ts";

const entry = (m: Record<string, unknown>): ModelEntry =>
  parse(localModelsSchema, { models: { m: { url: "https://x.test/m.gguf", ...m } } }).models["m"]!;

describe("the dialect a model is talked to with", () => {
  test("is found from its name when the settings do not say: the entry's, then the repository's, then the file's", () => {
    assert.equal(effectiveDialect("gemma-big", entry({})), "gemma");
    assert.equal(effectiveDialect("mine", entry({ url: undefined, hf: "unsloth/gemma-3-12b-it-GGUF:Q4_K_M" })), "gemma");
    assert.equal(effectiveDialect("mine", entry({ url: "https://x.test/qwen3.5-9b-q4.gguf" })), "qwen-xml");
    assert.equal(effectiveDialect("mine", entry({})), undefined, "nothing known: the server's template");
  });

  test("is what the settings say: a dialect's id, or the server's template for `jinja` and for a template file", () => {
    assert.equal(effectiveDialect("gemma-big", entry({ dialect: "harmony" })), "harmony");
    assert.equal(effectiveDialect("gemma-big", entry({ dialect: "jinja" })), undefined);
    assert.equal(effectiveDialect("gemma-big", entry({ dialect: { template: "t.jinja" } })), undefined);
  });
});
