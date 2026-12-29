import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { enableProposedApi } from "../../app/argv-json.ts";

const ID = "chattree.chattree-vscode";

describe("enable-proposed-api in argv.json", () => {
  test("adds the key to an object that has other keys, with the comma, leaving comments alone", () => {
    const text = `{
    // Enables the crash reporter
    "enable-crash-reporter": true,

    // Unique id used for correlating crash reports
    "crash-reporter-id": "abc-123"
    // trailing note
}
`;
    const e = enableProposedApi(text, ID);
    assert.ok(e);
    assert.equal(e.comma, true);
    assert.equal(e.added, `"enable-proposed-api": ["${ID}"]`);
    assert.equal(
      e.text,
      `{
    // Enables the crash reporter
    "enable-crash-reporter": true,

    // Unique id used for correlating crash reports
    "crash-reporter-id": "abc-123",
    "enable-proposed-api": ["${ID}"]
    // trailing note
}
`,
    );
  });

  test("needs no comma after a trailing comma, or in an empty object, and uses the file's indent", () => {
    assert.equal(enableProposedApi('{\n\t"a": 1,\n}\n', ID)?.text, `{\n\t"a": 1,\n\t"enable-proposed-api": ["${ID}"]\n}\n`);
    assert.equal(enableProposedApi("{}", ID)?.text, `{\n    "enable-proposed-api": ["${ID}"]}`);
  });

  test("adds to a list that is there, whatever is in it", () => {
    assert.equal(
      enableProposedApi('{\n  "enable-proposed-api": ["a.b"],\n  "x": 1\n}', ID)?.text,
      `{\n  "enable-proposed-api": ["a.b", "${ID}"],\n  "x": 1\n}`,
    );
    assert.equal(enableProposedApi('{ "enable-proposed-api": [] }', ID)?.text, `{ "enable-proposed-api": ["${ID}"] }`);
    assert.equal(enableProposedApi('{ "enable-proposed-api": ["a.b",] }', ID)?.text, `{ "enable-proposed-api": ["a.b", "${ID}"] }`);
  });

  test("does nothing when the extension is listed, and ignores a key that is in a comment or a string", () => {
    assert.equal(enableProposedApi(`{ "enable-proposed-api": ["${ID.toUpperCase()}"] }`, ID), undefined);
    const e = enableProposedApi('{\n  // "enable-proposed-api": ["x"]\n  "s": "enable-proposed-api"\n}', ID);
    assert.ok(e?.comma);
    assert.match(e.text, /"s": "enable-proposed-api",\n {2}"enable-proposed-api": \["chattree/);
  });

  test("makes a file of its own from nothing, and refuses what is not an object", () => {
    assert.equal(enableProposedApi("", ID)?.text, `{\n    "enable-proposed-api": ["${ID}"]\n}\n`);
    assert.equal(enableProposedApi("[1]", ID), undefined);
    assert.equal(enableProposedApi("{", ID), undefined);
  });
});
