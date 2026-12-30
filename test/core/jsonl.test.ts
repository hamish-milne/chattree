import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { nodeHost } from "../../hosts/node.ts";
import { JsonlWriter, readJsonl } from "../../src/jsonl.ts";
import { tempDir } from "../support/tmp.ts";

const host = nodeHost();
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

describe("JsonlWriter", () => {
  it("writes queued lines together, in order, creating the directory", async () => {
    const path = join(await tempDir(), "sub", "a.jsonl");
    const w = new JsonlWriter(host, path, { flushMs: 10_000 });
    w.write(1);
    w.write({ a: "x\ny" });
    assert.equal(await host.fs.stat(path), undefined, "nothing is written until the flush");
    await w.flush();
    assert.equal(await readFile(path, "utf8"), '1\n{"a":"x\\ny"}\n');
    await w.stop();
  });

  it("writes by itself after flushMs, and at once when the queue is long", async () => {
    const dir = await tempDir();
    const a = new JsonlWriter(host, join(dir, "a"), { flushMs: 10 });
    a.write(1);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await readFile(join(dir, "a"), "utf8"), "1\n");
    const b = new JsonlWriter(host, join(dir, "b"), { flushMs: 10_000, maxBuffer: 5 });
    b.write("0123456789");
    await b.flush();
    assert.equal(await readFile(join(dir, "b"), "utf8"), '"0123456789"\n');
  });

  it("takes nothing after stop, and stops for good when the file is not its own", async () => {
    const dir = await tempDir();
    const w = new JsonlWriter(host, join(dir, "a"));
    w.write(1);
    await w.stop();
    w.write(2);
    await w.flush();
    assert.equal(await readFile(join(dir, "a"), "utf8"), "1\n");
    const lost = new JsonlWriter(host, join(dir, "b"), { owned: () => Promise.resolve(false) });
    lost.write(1);
    await lost.flush();
    assert.equal(lost.failed, true);
    assert.equal(await host.fs.stat(join(dir, "b")), undefined);
  });

  it("says when a write fails, and stops", async () => {
    const dir = await tempDir();
    const seen: unknown[] = [];
    const w = new JsonlWriter(host, join(dir, "a"), { onError: (e) => seen.push(e) });
    await writeFile(join(dir, "blocked"), "file");
    const bad = new JsonlWriter(host, join(dir, "blocked", "x"), { onError: (e) => seen.push(e) });
    bad.write(1);
    await bad.flush();
    assert.equal(seen.length, 1);
    assert.equal(bad.failed, true);
    assert.equal(w.failed, false);
  });
});

describe("readJsonl", () => {
  it("reads what is accepted, and nothing if there is no file", async () => {
    const dir = await tempDir();
    assert.equal(await readJsonl(host, join(dir, "none"), num), undefined);
    await writeFile(join(dir, "a"), "1\n2\n");
    assert.deepEqual(await readJsonl(host, join(dir, "a"), num), { records: [1, 2], torn: false });
  });

  it("ignores a torn last line, and trusts nothing after a bad one", async () => {
    const dir = await tempDir();
    const path = join(dir, "a");
    await writeFile(path, "1\n2\n");
    await appendFile(path, '{"cut');
    assert.deepEqual(await readJsonl(host, path, num), { records: [1, 2], torn: true });
    await writeFile(path, '1\n"two"\n3\n');
    assert.deepEqual(await readJsonl(host, path, num), { records: [1], torn: true });
  });
});
