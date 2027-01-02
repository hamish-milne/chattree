import assert from "node:assert/strict";
import { test } from "node:test";
import { configJsonSchema } from "../../harness/config/config-schema.ts";
import { harnessSchema } from "../../ui/fixtures/harness-schema.ts";
import { schemaRegistry } from "../../app/providers.ts";

test("the schema the mock editor uses is the harness's own (regenerate with tools/gen-ui-schema.ts)", () => {
  assert.deepEqual(harnessSchema, JSON.parse(JSON.stringify(configJsonSchema(schemaRegistry()))));
});
