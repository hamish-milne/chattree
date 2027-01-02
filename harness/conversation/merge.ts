/**
 * Merging a branch back into the one a handle is on: a subagent's work (`subagent_result`) or a fork (`fork_merge`). The
 * trunk wins, the transcript keeps the receiving branch's entries, and the merge commit is also the entry's commit. What
 * it needs of a conversation is `MergeContext`, so this file does not import the class.
 */

import type { Git, Host } from "../../src/index.ts";
import type { ChatEntry } from "../../transcript/index.ts";
import type { Spend } from "../cost/index.ts";
import { BLOBS_DIR, blobEdits } from "./blob-store.ts";
import { applyCode, planCode, type CodeMergeContext } from "./code-merge.ts";
import { ConversationError } from "./conversation-errors.ts";
import type { Appended, CodeResult, ConversationEvent, EntryRef, MergeConflict, MergeOutcome, NewEntry } from "./conversation-types.ts";
import { CHAT_FILE, summarizeMerge } from "./entry-text.ts";

/** The branch being merged in, given as a handle or by name. */
export interface MergeChild {
  readonly branch: string;
  snapshot(): Promise<string | undefined>;
}

/** What the entry of a merge is built from. */
export interface MergeFacts {
  branch: string;
  tip: string;
  files: { changed: string[]; added: string[]; discarded: string[] };
  merge: { policy: "trunk"; base: string; conflicts: MergeConflict[] };
  code?: CodeResult[];
  spend?: Spend;
}

/** What a merge needs of the conversation that receives it. */
export interface MergeContext {
  readonly host: Host;
  readonly git: Git;
  readonly branch: string;
  /** Run as one transaction: serialized, with the branch's lock held. */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /** Check the transcript is as this handle left it; resolves to its size. */
  assertIntact(): Promise<number>;
  snapshotLocked(): Promise<string | undefined>;
  /** Run a code-merge step, with the attached-code errors turned into conversation errors. */
  code<T>(run: (ctx: CodeMergeContext) => Promise<T>): Promise<T>;
  spendSince(base: string, tip: string): Promise<Spend | undefined>;
  /** Encode an entry without writing it. */
  prepare(entry: NewEntry): Promise<{ id: string; tag: string; value: ChatEntry; bytes: Uint8Array; blobs: Map<string, Uint8Array> }>;
  /** The commit (message, trailers, author) for an entry. */
  commitFor(entry: ChatEntry, id: string, offset: number): Parameters<Git["commitTree"]>[2];
  /** Approve the merged `harness.yml` when it is the file either side was approved with (a merge takes a file from one side whole). */
  approveMerged(child: string): Promise<void>;
  /** The transcript file's size on disk. */
  fileSize(): Promise<number>;
  setSize(size: number): void;
  /** Record a new commit on this branch. */
  advance(commit: string, ref: EntryRef): void;
  emitEntry(branch: string, entry: Appended, value: ChatEntry): void;
  emit(event: ConversationEvent): void;
  removeWorktree(branch: string): Promise<string | undefined>;
}

/**
 * Whether `child` could be merged into this branch now, without changing anything: the same refusals `mergeFork` makes
 * before it writes (a branch into itself, a missing branch, one that is already merged, one with no common history). A
 * host calls it first so that work done in preparation (writing a summary) is not wasted on a merge that cannot happen.
 */
export async function assertMergeable(c: { readonly git: Git; readonly branch: string }, child: string): Promise<void> {
  if (child === c.branch) throw new ConversationError("a branch cannot be merged into itself");
  const [head, tip] = [await c.git.head(), await c.git.revParse(`refs/heads/${child}`)];
  if (head === undefined) throw new ConversationError("the conversation has no commits");
  if (tip === undefined) throw new ConversationError(`no such branch: ${child}`);
  if (await c.git.isAncestor(tip, head)) throw new ConversationError(`branch ${child} is already merged into ${c.branch}`);
  if ((await c.git.mergeBase(head, tip)) === undefined)
    throw new ConversationError(`branches ${c.branch} and ${child} have no common history`);
}

/**
 * Merge `child` into this branch and record the result as the entry `build` makes. The merge is computed in memory and
 * committed as a merge commit that is also the entry's commit (this branch's first parent, the child's tip second), then
 * this branch is fast-forwarded onto it. Pending workspace changes here are snapshotted first, so the working tree is clean
 * for the move.
 */
export async function mergeBranch(
  c: MergeContext,
  child: MergeChild | string,
  removeWorktree: boolean,
  build: (m: MergeFacts) => NewEntry,
): Promise<MergeOutcome> {
  const childBranch = typeof child === "string" ? child : child.branch;
  if (childBranch === c.branch) throw new ConversationError("a branch cannot be merged into itself");
  if (typeof child !== "string") await child.snapshot();

  const outcome = await c.transaction(async () => {
    const size = await c.assertIntact();
    await c.snapshotLocked();
    const head = await c.git.head();
    const tip = await c.git.revParse(`refs/heads/${childBranch}`);
    if (head === undefined) throw new ConversationError("the conversation has no commits");
    if (tip === undefined) throw new ConversationError(`no such branch: ${childBranch}`);
    if (await c.git.isAncestor(tip, head)) throw new ConversationError(`branch ${childBranch} is already merged into ${c.branch}`);
    const base = await c.git.mergeBase(head, tip);
    if (base === undefined) throw new ConversationError(`branches ${c.branch} and ${childBranch} have no common history`);

    const plan = await c.code((ctx) => planCode(ctx, childBranch, head, tip, base));
    const merged = await c.git.mergeTree(head, tip);
    const childChanges = await c.git.diff(base, tip, [".", `:(exclude)${CHAT_FILE}`, `:(exclude)${BLOBS_DIR}`]);
    const summary = summarizeMerge(childChanges, merged);

    const spend = await c.spendSince(base, tip);
    const prepared = await c.prepare(
      build({
        branch: childBranch,
        tip,
        files: { changed: summary.changed, added: summary.added, discarded: summary.discarded },
        merge: { policy: "trunk", base, conflicts: summary.conflicts },
        ...(plan === undefined || plan.results.length === 0 ? {} : { code: plan.results }),
        ...(spend === undefined ? {} : { spend }),
      }),
    );
    const transcript = await c.git.readFileAt(head, CHAT_FILE);
    if (transcript === undefined || transcript.length !== size)
      throw new ConversationError(`${CHAT_FILE} at HEAD does not match the working tree; reopen the conversation`);
    const data = new Uint8Array(transcript.length + prepared.bytes.length);
    data.set(transcript);
    data.set(prepared.bytes, transcript.length);

    const tree = await c.git.rewriteTree(merged.tree, [
      ...merged.conflictedPaths.filter((p) => p !== CHAT_FILE).map((path) => ({ path, from: head })),
      ...(plan?.edits ?? []),
      { path: CHAT_FILE, data },
      ...blobEdits(prepared.blobs),
    ]);
    const commit = await c.git.commitTree(tree, [head, tip], c.commitFor(prepared.value, prepared.id, data.length));
    await c.git.fastForward(commit);
    const attached = plan === undefined ? [] : await c.code((ctx) => applyCode(ctx, plan));
    await c.approveMerged(childBranch);
    const after = await c.fileSize();
    if (after !== data.length) throw new ConversationError(`${CHAT_FILE} is ${after} bytes after the merge, expected ${data.length}`);
    c.setSize(after);
    c.advance(commit, { id: prepared.id, tag: prepared.tag, commit, offset: after });
    const entry = { id: prepared.id, tag: prepared.tag, commit, offset: after };
    const report = { ...summary, base };
    c.emitEntry(c.branch, entry, prepared.value);
    c.emit({
      type: "merge",
      branch: c.branch,
      child: childBranch,
      kind: prepared.value.$tag === "fork_merge" ? "fork" : "subagent",
      entry,
      report,
    });
    return { entry, report, childTip: tip, code: plan?.results ?? [], attached };
  });
  if (removeWorktree) await c.removeWorktree(childBranch);
  return outcome;
}
