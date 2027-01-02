/**
 * A thread's `harness.yml`: reading it, whether the user approved it (ADR 19), the grants kept in it, and changing it.
 * It needs only what `ConfigContext` lists of the conversation it belongs to, so this file does not import the class.
 */

import { parseConfig, type ConfigResult, type Git, type Host, type Identity } from "../../src/index.ts";
import type { AdapterRegistry } from "../../providers/index.ts";
import {
  ConfigNotTrusted,
  NO_CONFIG,
  TrustStore,
  configHash,
  harnessConfig,
  judge,
  type ConfigTrust,
  type HarnessConfig,
} from "../config/index.ts";
import { addGrants, revokeGrants, untilMs, type GrantStore } from "../tools/index.ts";
import { validateProviders } from "../../providers/index.ts";
import { ConversationError } from "./conversation-errors.ts";
import { CONFIG_FILE } from "./entry-text.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** What a thread's configuration needs of its conversation. */
export interface ConfigContext {
  readonly host: Host;
  readonly git: Git;
  readonly dir: string;
  readonly branch: string;
  /** `ignore` for hosts that decide for themselves; the default enforces approval. */
  readonly configTrust: "enforce" | "ignore" | undefined;
  /** The adapters a provider in the file is validated against (none: the file is parsed but its providers are not checked). */
  readonly providerRegistry: AdapterRegistry | undefined;
  readonly committer: Identity;
  now(): number;
  /** The commit date option when dates are fixed. */
  date(): { date?: string };
  /** Run as one transaction: serialized, with the branch's lock held. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  assertIntact(): Promise<number>;
  /** Record a new commit on this branch. */
  advance(commit: string): void;
}

export class ThreadConfig {
  #trustStore: TrustStore | undefined;
  readonly c: ConfigContext;
  constructor(c: ConfigContext) {
    this.c = c;
  }

  async trusts(): Promise<TrustStore> {
    return (this.#trustStore ??= new TrustStore(this.c.host, await this.c.git.commonDir()));
  }

  async configBytes(): Promise<Uint8Array | undefined> {
    const path = this.c.host.path.join(this.c.dir, CONFIG_FILE);
    return (await this.c.host.fs.stat(path)) === undefined ? undefined : this.c.host.fs.read(path);
  }

  async trustOf(bytes: Uint8Array | undefined): Promise<ConfigTrust> {
    const hash = configHash(bytes);
    if (this.c.configTrust === "ignore") return { state: "trusted", hash };
    return judge(await (await this.trusts()).get(this.c.branch), hash);
  }

  /** Whether `harness.yml` is the file the user approved for this thread. */
  async trust(): Promise<ConfigTrust> {
    return this.trustOf(await this.configBytes());
  }

  /**
   * Approve the `harness.yml` the thread has now. The caller shows the user what it is first; a thread opened without it
   * needs opening again to use providers.
   */
  async approve(): Promise<ConfigTrust> {
    const hash = configHash(await this.configBytes());
    await (await this.trusts()).set(this.c.branch, hash);
    return judge(hash, hash);
  }

  /** Throws `ConfigNotTrusted` unless `harness.yml` is the approved file. The loop and every request check this. */
  async assertTrusted(): Promise<void> {
    const t = await this.trust();
    if (t.state !== "trusted") throw new ConfigNotTrusted(this.c.branch, t);
  }

  /**
   * Something the harness does for the user changed `harness.yml`: a file that was approved stays approved, one that was
   * not does not become so.
   */
  async keepTrust<T>(change: () => Promise<T>): Promise<T> {
    const before = await this.trust();
    const out = await change();
    if (before.state === "trusted") await (await this.trusts()).set(this.c.branch, configHash(await this.configBytes()));
    return out;
  }

  /**
   * A new branch starts from this thread's files: it is approved when this thread is and the file it starts with is the
   * one approved.
   */
  async inheritTrust(branch: string, from: string): Promise<void> {
    const mine = await this.trust();
    const store = await this.trusts();
    if (mine.state === "trusted" && mine.hash !== NO_CONFIG && configHash(await this.c.git.readFileAt(from, CONFIG_FILE)) === mine.hash)
      await store.set(branch, mine.hash);
    else await store.forget(branch);
  }

  /**
   * Read and validate `harness.yml`, the outside-world configuration (providers, limits, host wiring). It is
   * an ordinary file in the repository: edits are committed with the workspace and their history is git's.
   * Undefined if there is no such file.
   */
  async read(): Promise<ConfigResult<HarnessConfig> | undefined> {
    const path = this.c.host.path.join(this.c.dir, CONFIG_FILE);
    if ((await this.c.host.fs.stat(path)) === undefined) return undefined;
    const bytes = await this.c.host.fs.read(path);
    // A file the user has not approved is not used: it reads as one that does not validate, with the reason.
    const trust = await this.trustOf(bytes);
    if (trust.state !== "trusted")
      return { ok: false, issues: [{ path: "", message: new ConfigNotTrusted(this.c.branch, trust).message }] };
    const r = await parseConfig(dec.decode(bytes), harnessConfig);
    if (!r.ok || this.c.providerRegistry === undefined) return r;
    const { issues } = await validateProviders(r.value.providers, this.c.providerRegistry);
    return issues.length > 0 ? { ok: false, issues } : r;
  }

  /**
   * Where the loop reads and writes the user's grants: the `tools.<name>.allow` maps of `harness.yml`. A grant is a change
   * to that file; by default it is committed with whatever commit comes next, and `commit: true` makes it a commit of its
   * own (only the file), so a long-lived grant has a place in history.
   */
  grantStore(): GrantStore {
    const path = this.c.host.path.join(this.c.dir, CONFIG_FILE);
    return {
      allow: async (tool) => {
        if ((await this.c.host.fs.stat(path)) === undefined) return undefined;
        const bytes = await this.c.host.fs.read(path);
        if ((await this.trustOf(bytes)).state !== "trusted") return undefined; // a file the user has not approved grants nothing
        const r = await parseConfig(dec.decode(bytes), harnessConfig);
        if (!r.ok) return undefined; // a file that does not parse grants nothing
        // An MCP server's own `allow` map covers all of its tools, besides what each tool's entry grants.
        const server = /^mcp__([a-z0-9]+(?:-[a-z0-9]+)*)__/.exec(tool)?.[1];
        const own = r.value.tools[tool]?.allow;
        const wide = server === undefined ? undefined : r.value.mcp[server]?.allow;
        if (wide === undefined || Object.keys(wide).length === 0) return own;
        const merged: Record<string, string> = { ...wide };
        for (const [k, until] of Object.entries(own ?? {}))
          if (merged[k] === undefined || (untilMs(until) ?? 0) > (untilMs(merged[k]) ?? 0)) merged[k] = until;
        return merged;
      },
      grant: async (tool, keys, until, opts) => {
        await this.assertTrusted();
        await this.changeGrants(
          (text, now) => addGrants(text, tool, keys, until, now),
          `allow ${tool}: ${keys.join(", ")} until ${until}`,
          opts.commit,
        );
      },
    };
  }

  /** Remove one key of a tool, or all of them (`key` undefined). For `/tools revoke`. */
  revokeGrant(tool: string, key: string | undefined, opts: { commit?: boolean } = {}): Promise<void> {
    return this.changeGrants(
      (text, now) => revokeGrants(text, tool, key, now),
      `revoke ${tool}${key === undefined ? "" : `: ${key}`}`,
      opts.commit ?? false,
    );
  }

  changeGrants(
    edit: (text: string, nowMs: number) => Promise<{ ok: true; text: string } | { ok: false; message: string }>,
    what: string,
    commit: boolean,
  ): Promise<void> {
    return this.changeFile(edit, `approvals: ${what}`, commit);
  }

  /**
   * Replace `harness.yml` with what `edit` makes of it and commit that file alone (`harness.yml: <message>`). A file that was
   * approved stays approved: the person who saves it has just read it.
   */
  save(
    edit: (text: string, nowMs: number) => Promise<{ ok: true; text: string } | { ok: false; message: string }>,
    message: string,
  ): Promise<void> {
    return this.changeFile(edit, `harness.yml: ${message === "" ? "update settings" : message}`, true);
  }

  changeFile(
    edit: (text: string, nowMs: number) => Promise<{ ok: true; text: string } | { ok: false; message: string }>,
    subject: string,
    commit: boolean,
  ): Promise<void> {
    return this.c.transaction(async () => {
      const path = this.c.host.path.join(this.c.dir, CONFIG_FILE);
      const exists = (await this.c.host.fs.stat(path)) !== undefined;
      if (!exists && !commit) throw new ConversationError(`there is no ${CONFIG_FILE} to hold the approval`);
      const r = await edit(exists ? dec.decode(await this.c.host.fs.read(path)) : "", this.c.now());
      if (!r.ok) throw new ConversationError(`${CONFIG_FILE}: ${r.message}`);
      await this.keepTrust(() => this.c.host.fs.writeAtomic(path, enc.encode(r.text)));
      if (!commit) return;
      const size = await this.c.assertIntact();
      await this.c.git.add([CONFIG_FILE]);
      const committer = this.c.committer;
      const hash = await this.c.git.commit({
        message: subject,
        trailers: [
          ["Chattree-Offset", String(size)],
          ["Chattree-Config", "true"],
        ],
        author: committer,
        committer,
        paths: [CONFIG_FILE],
        ...this.c.date(),
      });
      this.c.advance(hash);
    });
  }
}
