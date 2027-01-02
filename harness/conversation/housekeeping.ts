/**
 * The housekeeping of a repository that holds conversations: removing the worktrees of merged branches and collecting blobs
 * nothing refers to. Each function takes what it needs of a conversation (`WorktreeContext`, `BlobGcContext`), so this file
 * does not import the class.
 */

import { GitError, type DecodeResult, type Git, type Host, type Identity } from "../../src/index.ts";
import type { ChatEntry } from "../../transcript/index.ts";
import { removeCodeWorktrees } from "./attached.ts";
import { BLOBS_DIR, HostBlobStore, blobRefs, setupBlobs } from "./blob-store.ts";
import { ConversationError } from "./conversation-errors.ts";
import type { BlobGcOptions, BlobGcReport, WorktreeCleanup } from "./conversation-types.ts";

/** The handle a worktree operation runs for: the repository, and which thread and folder must not be removed. */
export interface WorktreeContext {
  readonly host: Host;
  readonly git: Git;
  readonly branch: string;
  readonly dir: string;
}

/** What blob collection needs of a conversation: its repository, the write lock and the bookkeeping of a commit. */
export interface BlobGcContext {
  readonly host: Host;
  readonly git: Git;
  readonly dir: string;
  readonly committer: Identity;
  /** The transcript's entry count, for the `Chattree-Offset` trailer. */
  size(): number;
  /** The commit date option when dates are fixed. */
  date(): { date?: string };
  /** Run as one transaction: serialized, with the branch's lock held. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  assertIntact(): Promise<number>;
  readEntries(): Promise<DecodeResult<ChatEntry>[]>;
  /** Record the commit as the new head. */
  advance(commit: string): void;
}

/**
 * Remove the worktree of a branch that is merged into this one (its branch and history stay). Refuses if the
 * branch is not merged or its worktree has uncommitted changes, unless `force`. Resolves to the removed
 * path, or undefined if the branch had no worktree.
 */
export async function removeWorktree(c: WorktreeContext, branch: string, opts: { force?: boolean } = {}): Promise<string | undefined> {
  if (branch === c.branch) throw new ConversationError("cannot remove the worktree this handle is using");
  const wt = (await c.git.worktrees()).find((w) => w.branch === `refs/heads/${branch}`);
  if (wt === undefined) return undefined;
  if (wt.path === c.dir) throw new ConversationError("cannot remove the worktree this handle is using");
  if (opts.force !== true) {
    const [tip, head] = [await c.git.revParse(`refs/heads/${branch}`), await c.git.head()];
    if (tip === undefined || head === undefined || !(await c.git.isAncestor(tip, head)))
      throw new ConversationError(`branch ${branch} is not merged into ${c.branch}; keep its worktree or pass force`);
  }
  try {
    const project = (await c.git.worktrees())[0]?.path;
    if (project !== undefined && project !== wt.path) await removeCodeWorktrees(c.host, c.git, project, wt.path, opts.force === true);
    await c.git.removeWorktree(wt.path, opts.force === true ? { force: true } : {});
  } catch (e) {
    if (e instanceof GitError && opts.force !== true)
      throw new ConversationError(
        `the worktree of ${branch} has uncommitted or untracked changes; commit them, or pass force: ${e.message}`,
      );
    throw e;
  }
  await c.git.pruneWorktrees();
  return wt.path;
}

/**
 * Remove the worktrees of every branch merged into this one that has nothing uncommitted in it; report what was kept
 * and why.
 */
export async function pruneWorktrees(c: WorktreeContext): Promise<WorktreeCleanup> {
  const report: WorktreeCleanup = { removed: [], kept: [] };
  for (const wt of await c.git.worktrees()) {
    const branch = wt.branch?.startsWith("refs/heads/") === true ? wt.branch.slice("refs/heads/".length) : undefined;
    if (branch === undefined || branch === c.branch || wt.path === c.dir) continue;
    try {
      if ((await removeWorktree(c, branch)) !== undefined) report.removed.push({ branch, path: wt.path });
    } catch (e) {
      if (e instanceof ConversationError) report.kept.push({ branch, path: wt.path, reason: e.message });
      else throw e;
    }
  }
  await c.git.pruneWorktrees();
  return report;
}

/**
 * Remove blob files the transcript does not refer to. They come from appends that failed after their large
 * values were written: such files are either still untracked or, if a later commit swept them up, tracked
 * but unreferenced. Referenced blobs are never touched; history is not rewritten (older commits keep
 * whatever they had). Refuses if any entry no longer validates, since it could hide a reference.
 */
export function gcBlobs(c: BlobGcContext, opts: BlobGcOptions = {}): Promise<BlobGcReport> {
  return c.transaction(async () => {
    await c.assertIntact();
    const wanted = new Set<string>();
    for (const [i, e] of (await c.readEntries()).entries()) {
      if (!e.ok)
        throw new ConversationError(`entry ${i + 1} no longer validates, so its blob references are unknown; refusing to collect blobs`);
      for (const hash of blobRefs(e.value).keys()) wanted.add(HostBlobStore.relativePath(hash));
      if (e.value.$tag === "agent_setup") for (const hash of setupBlobs(e.value)) wanted.add(HostBlobStore.relativePath(hash));
    }
    const sizeOf = async (path: string): Promise<number> => (await c.host.fs.stat(c.host.path.join(c.dir, ...path.split("/"))))?.size ?? 0;
    const orphans = async (which: "tracked" | "untracked") => {
      const out: { path: string; bytes: number }[] = [];
      for (const path of (await c.git.listFiles([BLOBS_DIR], which)).filter((p) => !wanted.has(p)).sort())
        out.push({ path, bytes: await sizeOf(path) });
      return out;
    };
    const report: BlobGcReport = { untracked: await orphans("untracked"), tracked: await orphans("tracked"), commit: undefined };
    if (opts.dryRun === true) return report;
    for (const o of [...report.untracked, ...report.tracked]) await c.host.fs.remove(c.host.path.join(c.dir, ...o.path.split("/")));
    if (report.tracked.length > 0) {
      const paths = report.tracked.map((o) => o.path);
      await c.git.add(paths);
      const committer = c.committer;
      report.commit = await c.git.commit({
        message: "remove unreferenced blobs",
        trailers: [
          ["Chattree-Offset", String(c.size())],
          ["Chattree-Gc", "true"],
        ],
        author: committer,
        committer,
        paths,
        ...c.date(),
      });
      c.advance(report.commit);
    }
    return report;
  });
}
