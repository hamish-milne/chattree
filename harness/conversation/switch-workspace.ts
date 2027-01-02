/**
 * `switchWorkspace`: the project folder and a thread's worktree trade branches. It needs only what `SwitchWorkspaceDeps` lists
 * of a conversation, so this file does not import the class.
 */

import { acquireLock, type ConfigResult, type Git, type Host, type Identity, type LockOptions } from "../../src/index.ts";
import type { HarnessConfig } from "../config/index.ts";
import type { LeaseState } from "../lease/index.ts";
import { ATTACHED_FILE, mayHaveAttached, tradeCode, type RestoreResult } from "./attached.ts";
import { ConversationError, WorkspaceDirty } from "./conversation-errors.ts";
import type { SwitchWorkspaceOptions, SwitchWorkspaceResult } from "./conversation-types.ts";
import { journalIsLive } from "./journal.ts";
import { swapIgnored } from "./workspace-swap.ts";

/** What `switchWorkspace` needs of the conversation it runs for (any thread of the repository will do). */
export interface SwitchWorkspaceDeps {
  readonly host: Host;
  readonly git: Git;
  readonly journalStaleMs: number;
  readonly now: (() => number) | undefined;
  readonly lock: LockOptions | undefined;
  readonly committer: Identity;
  leaseState(branch: string): Promise<LeaseState>;
  readConfig(): Promise<ConfigResult<HarnessConfig> | undefined>;
  /** The branch's lock file. */
  lockPath(branch: string): Promise<string>;
  /** A handle on a thread checked out at this folder, for taking its snapshot. */
  open(dir: string): Promise<{ snapshot(): Promise<string | undefined>; close(): Promise<void> }>;
}

/**
 * Move the workspace (the project folder, which holds `.git`) to another thread, so the person's editor shows its files.
 * The project folder and the thread's worktree trade branches (a branch can be checked out in one place only): the
 * thread that was in the project folder moves to the target's worktree, so nothing is lost. Git-ignored top-level
 * entries trade places too, unless `ignored: "leave"`, so installs and build output follow the thread. A target without
 * a worktree is simply checked out in the project folder, and the thread that was there has none until it needs one.
 * Refused while a request is running or a lease is live on either thread, and (without `uncommitted: "snapshot"`)
 * while either folder has unsaved changes, which is reported as `WorkspaceDirty`. Handles opened on either folder
 * must be reopened afterwards.
 */
export async function switchWorkspace(
  d: SwitchWorkspaceDeps,
  target: string,
  opts: SwitchWorkspaceOptions = {},
): Promise<SwitchWorkspaceResult> {
  const worktrees = await d.git.worktrees();
  const main = worktrees[0];
  if (main === undefined) throw new ConversationError("the repository has no project folder");
  const projectGit = d.git.withCwd(main.path);
  const from = await projectGit.currentBranch();
  if (from === undefined) throw new ConversationError("the project folder has no thread checked out (HEAD is detached)");
  if (target === from) throw new ConversationError(`${target} is already checked out in the project folder`);
  if ((await d.git.revParse(`refs/heads/${target}`)) === undefined) throw new ConversationError(`no such thread: ${target}`);
  const there = worktrees.find((w) => w.branch === `refs/heads/${target}`);
  const otherPath = there?.path;
  const otherGit = otherPath === undefined ? undefined : d.git.withCwd(otherPath);

  for (const b of [from, target]) {
    const journal = d.host.path.join(await d.git.commonDir(), "chattree", "journal", `${encodeURIComponent(b)}.jsonl`);
    if (await journalIsLive(d.host, journal, d.journalStaleMs, d.now))
      throw new ConversationError(`a request is running on ${b}; wait for it or abort it first`);
    const lease = await d.leaseState(b);
    if (lease.state === "live") throw new ConversationError(`${b} is held by another window or process`);
  }

  const sides = [
    { branch: from, path: main.path, git: projectGit },
    ...(otherGit === undefined || otherPath === undefined ? [] : [{ branch: target, path: otherPath, git: otherGit }]),
  ];
  const dirty: { branch: string; paths: string[] }[] = [];
  for (const side of sides) {
    const paths = (await side.git.status()).map((e) => e.path);
    if (paths.length > 0) dirty.push({ branch: side.branch, paths });
  }
  const snapshots: SwitchWorkspaceResult["snapshots"] = [];
  if (dirty.length > 0) {
    if (opts.uncommitted !== "snapshot") throw new WorkspaceDirty(dirty);
    for (const dd of dirty) {
      const side = sides.find((x) => x.branch === dd.branch);
      if (side === undefined) continue;
      const handle = await d.open(side.path);
      try {
        const commit = await handle.snapshot();
        if (commit !== undefined) snapshots.push({ branch: dd.branch, commit });
      } finally {
        await handle.close();
      }
    }
  }

  // The code in an attached repository is not "unsaved" (a snapshot keeps it) but it must be recorded before the folders change hands.
  for (const side of sides) {
    if (snapshots.some((x) => x.branch === side.branch)) continue;
    if (!(await mayHaveAttached(d.host, side.path))) continue;
    const handle = await d.open(side.path);
    try {
      const commit = await handle.snapshot();
      if (commit !== undefined) snapshots.push({ branch: side.branch, commit });
    } finally {
      await handle.close();
    }
  }

  const cfg = await d.readConfig();
  const mode = opts.ignored ?? (cfg?.ok === true ? cfg.value.workspace.switch.ignored : "move");

  // Both threads' locks, in a fixed order, so nothing appends to either while the folders change hands.
  const locks = [];
  for (const b of [from, target].sort()) {
    locks.push(
      await acquireLock(d.host.fs, await d.lockPath(b), {
        ...d.lock,
        ...(d.now === undefined ? {} : { now: d.now }),
      }),
    );
  }
  try {
    let swap: { moved: string[]; left: { name: string; reason: string }[]; undo(): Promise<void> } = {
      moved: [],
      left: [],
      undo: async () => undefined,
    };
    if (otherGit !== undefined && otherPath !== undefined && mode === "move") {
      swap = await swapIgnored(
        { fs: d.host.fs, path: d.host.path },
        {
          a: { dir: main.path, ignored: await projectGit.ignoredTopLevel() },
          b: { dir: otherPath, ignored: await otherGit.ignoredTopLevel() },
        },
      );
    }
    let stage = 0;
    try {
      if (otherGit !== undefined) await otherGit.detach();
      stage = 1;
      await projectGit.switchBranch(target);
      stage = 2;
      if (otherGit !== undefined) await otherGit.switchBranch(from);
    } catch (e) {
      const undone: string[] = [];
      try {
        if (stage === 2 && otherGit !== undefined) {
          await projectGit.switchBranch(from);
          await otherGit.switchBranch(target);
        } else if (stage === 1 && otherGit !== undefined) {
          await otherGit.switchBranch(target);
        }
        await swap.undo();
      } catch (e2) {
        undone.push(` (and putting things back failed too: ${e2 instanceof Error ? e2.message : String(e2)})`);
      }
      throw new ConversationError(`could not switch to ${target}: ${e instanceof Error ? e.message : String(e)}${undone.join("")}`);
    }
    // The folders have traded threads; the code in them trades too. A failure here leaves the threads switched and says so.
    let attached: RestoreResult[] = [];
    if ((await d.host.fs.stat(d.host.path.join(main.path, ATTACHED_FILE))) !== undefined || otherPath !== undefined) {
      try {
        attached = await tradeCode(
          d.host,
          d.git,
          [...(otherPath === undefined ? [] : [{ dir: otherPath, thread: from }]), { dir: main.path, thread: target }],
          d.committer,
        );
      } catch (e) {
        attached = [
          { path: ".", restored: "none", warnings: [`the code was not switched: ${e instanceof Error ? e.message : String(e)}`] },
        ];
      }
    }
    return { from, to: target, project: main.path, fromWorktree: otherPath, snapshots, moved: swap.moved, left: swap.left, attached };
  } finally {
    for (const l of locks.reverse()) await l.release();
  }
}
