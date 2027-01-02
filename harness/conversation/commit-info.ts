/** How a conversation's commits are made: the committer, the commit date, and the message, trailers and author of an entry's commit. */

import type { Identity } from "../../src/index.ts";
import type { ChatEntry } from "../../transcript/index.ts";
import type { ConversationOptions } from "./conversation-types.ts";
import { describeEntry, slug } from "./entry-text.ts";

export const DEFAULT_COMMITTER: Identity = { name: "chattree", email: "chattree@localhost.invalid" };

export function dateOpt(opts: ConversationOptions): { date?: string } {
  return opts.fixedDates === true && opts.now !== undefined ? { date: new Date(opts.now()).toISOString() } : {};
}

/**
 * The commit message and trailers for an entry. The trailers (`Chattree-Kind`, `-Entry`, `-Offset`) let the commit
 * graph and recovery find entries without parsing the file. An assistant entry is authored by its model, a user entry
 * by the user, and everything else by the committer.
 */
export function commitFor(
  entry: ChatEntry,
  id: string,
  offset: number,
  opts: ConversationOptions,
  recovered = false,
  extra: readonly [string, string][] = [],
) {
  const committer = opts.committer ?? DEFAULT_COMMITTER;
  let author: Identity = committer;
  if (entry.$tag === "user") author = opts.user ?? committer;
  else if (entry.$tag === "assistant") author = { name: entry.model, email: `${slug(entry.provider)}@models.chattree.invalid` };
  const trailers: [string, string][] = [["Chattree-Kind", entry.$tag]];
  if (id !== "") trailers.push(["Chattree-Entry", id]);
  trailers.push(["Chattree-Offset", String(offset)]);
  if (recovered) trailers.push(["Chattree-Recovered", "true"]);
  trailers.push(...extra);
  return {
    message: describeEntry(entry),
    trailers,
    author,
    committer,
    ...dateOpt(opts),
  };
}
