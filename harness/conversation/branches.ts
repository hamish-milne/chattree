/**
 * Reading and marking the branches of a conversation repository: the list of threads, which were merged into another, and
 * archiving. Each function takes what it needs of a conversation, so this file does not import the class.
 */

import { acquireLock, type Git, type Host, type Identity, type LockOptions } from "../../src/index.ts";
import { ConversationError } from "./conversation-errors.ts";
import type { BranchInfo } from "./conversation-types.ts";
import { CHAT_FILE } from "./entry-text.ts";
import { journalIsLive } from "./journal.ts";

const dec = new TextDecoder();

/** What archiving a thread needs of the conversation it is asked on. */
export interface ArchiveContext {
  readonly host: Host;
  readonly git: Git;
  readonly branch: string;
  readonly committer: Identity;
  readonly lock: LockOptions | undefined;
  readonly now: (() => number) | undefined;
  date(): { date?: string };
  /** Run as one transaction on this handle's own branch. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** The lock file of another branch. */
  lockPath(branch: string): Promise<string>;
  /** The branch the handle is on moved to this commit. */
  setHead(commit: string): void;
}

/**
 * All local branches with their tips, where each is checked out, whether it is archived, its last activity and whether
 * a request is running on it.
 */
export async function listBranches(c: {
  readonly host: Host;
  readonly git: Git;
  readonly journalStaleMs: number;
  readonly now: (() => number) | undefined;
}): Promise<BranchInfo[]> {
  const [refs, worktrees, common] = await Promise.all([
    c.git.run(
      [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)%00%(committerdate:iso-strict)%00%(contents:trailers:key=Chattree-Archived,valueonly)",
        "refs/heads",
      ],
      { readOnly: true },
    ),
    c.git.worktrees(),
    c.git.commonDir(),
  ]);
  const out: BranchInfo[] = [];
  for (const line of dec.decode(refs.stdout).split("\n")) {
    if (line === "") continue;
    const [ref = "", tip = "", date = "", archived = ""] = line.split("\u0000");
    const name = ref.slice("refs/heads/".length);
    const journal = c.host.path.join(common, "chattree", "journal", `${encodeURIComponent(name)}.jsonl`);
    out.push({
      name,
      tip,
      worktree: worktrees.find((w) => w.branch === ref)?.path,
      archived: archived.trim() === "true",
      lastActivity: date,
      running: await journalIsLive(c.host, journal, c.journalStaleMs, c.now),
    });
  }
  return out;
}

/**
 * Names of the threads that were merged into another thread: a thread whose tip is reachable from another thread's
 * history other than along that thread's own first-parent line. (A parent whose tip lies on a fork's first-parent line
 * is not counted as merged into that fork.) A fork nothing was merged from is not in the set.
 */
export async function mergedBranches(git: Git): Promise<Set<string>> {
  const branches = await git.branches();
  const firstParent = new Map<string, Set<string>>();
  const merged = new Set<string>();
  for (const p of branches) {
    const r = await git.run(["rev-list", "--first-parent", p.hash], { readOnly: true });
    firstParent.set(
      p.hash,
      new Set(
        dec
          .decode(r.stdout)
          .split("\n")
          .filter((x) => x !== ""),
      ),
    );
  }
  for (const b of branches) {
    for (const p of branches) {
      if (p.hash === b.hash) continue;
      if (firstParent.get(p.hash)?.has(b.hash) === true) continue;
      if (await git.isAncestor(b.hash, p.hash)) {
        merged.add(b.ref.slice("refs/heads/".length));
        break;
      }
    }
  }
  return merged;
}

export async function markArchived(c: ArchiveContext, name: string, archived: boolean): Promise<boolean> {
  if (name === c.branch) return c.transaction(() => markLocked(c, name, archived));
  const lock = await acquireLock(c.host.fs, await c.lockPath(name), {
    ...c.lock,
    ...(c.now === undefined ? {} : { now: c.now }),
  });
  try {
    return await markLocked(c, name, archived);
  } finally {
    await lock.release();
  }
}

async function markLocked(c: ArchiveContext, name: string, archived: boolean): Promise<boolean> {
  const ref = `refs/heads/${name}`;
  {
    const tip = await c.git.revParse(ref);
    if (tip === undefined) throw new ConversationError(`no such branch: ${name}`);
    const [last] = await c.git.log(tip, { maxCount: 1 });
    if ((last?.trailers["Chattree-Archived"]?.[0] === "true") === archived) return false;
    let offset = Number(last?.trailers["Chattree-Offset"]?.[0]);
    if (!Number.isSafeInteger(offset)) offset = (await c.git.readFileAt(tip, CHAT_FILE))?.length ?? 0;
    const committer = c.committer;
    const commit = await c.git.commitTree(await c.git.treeOf(tip), [tip], {
      message: archived ? "archive thread" : "unarchive thread",
      trailers: [
        ["Chattree-Offset", String(offset)],
        ["Chattree-Archived", String(archived)],
      ],
      author: committer,
      committer,
      ...c.date(),
    });
    await c.git.run(["update-ref", ref, commit, tip]);
    if (name === c.branch) c.setHead(commit);
    return true;
  }
}
