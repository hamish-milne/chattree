/**
 * The workspace boundary for the file and command tools: every path a tool is given is resolved against the thread's
 * worktree, symbolic links included, and refused if it lands outside it or on something that is the conversation itself.
 * The refusal text goes back to the model as the tool's error. The file tools, and `run` for its input and output files,
 * call `resolveInWorkspace`; run-keys.ts applies it to the arguments of a `run` call before it can be approved.
 */
import type { Host } from "../../src/index.ts";

export class PathRefused extends Error {
  override name = "PathRefused";
}

export type PathMode = "read" | "write";

/**
 * Written by the harness, never by the model: the transcript, the configuration, git's own files and local state. Checked
 * against the first path segment only, so these names are refused at the top of the worktree.
 */
const NO_WRITE = ["chat.yml", "harness.yml", ".git", ".chattree", "blobs"];
/** Not even readable: git's internals and the harness's local state directory. */
const NO_READ = [".git", ".chattree"];

/**
 * Why a workspace-relative path cannot be read, or undefined when it can. This is the part of `resolveInWorkspace` that needs
 * no file system, for a place that reads a file straight from git history.
 */
export function unreadableRelative(requested: string): string | undefined {
  if (requested.trim() === "") return "the path is empty";
  if (requested.includes("\0")) return "the path contains a NUL character";
  const parts = requested.replaceAll("\\", "/").split("/");
  if (requested.startsWith("/") || /^[a-z]:/i.test(requested) || parts.includes("..")) return `${requested} is outside the workspace`;
  const first = (parts.find((c) => c !== "" && c !== ".") ?? "").toLowerCase();
  return NO_READ.includes(first) ? `${requested} cannot be read` : undefined;
}

const within = (rel: string): boolean => rel === "" || (rel !== ".." && !rel.startsWith("../"));

/**
 * The absolute path for `requested` (relative to the workspace, or absolute inside it). Throws `PathRefused`.
 * A path that does not exist yet is checked through its nearest existing parent, so a new file cannot be created
 * through a link that leads out.
 */
export async function resolveInWorkspace(host: Host, workspace: string, requested: string, mode: PathMode): Promise<string> {
  if (requested.trim() === "") throw new PathRefused("the path is empty");
  if (requested.includes("\0")) throw new PathRefused("the path contains a NUL character");
  const root = (await host.fs.realpath(workspace)) ?? host.path.resolve(workspace);
  const abs = host.path.resolve(root, requested);
  // Resolve links in the part that exists; what does not exist yet cannot be a link.
  let existing = abs;
  const rest: string[] = [];
  for (;;) {
    const real = await host.fs.realpath(existing);
    if (real !== undefined) {
      existing = real;
      break;
    }
    const parent = host.path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(existing.slice(parent.length).replace(/^[\\/]+/, ""));
    existing = parent;
  }
  const real = host.path.resolve(existing, ...rest);
  const rel = host.path.relative(root, real).replaceAll("\\", "/");
  if (!within(rel) || host.path.isAbsolute(rel)) throw new PathRefused(`${requested} is outside the workspace`);
  const first = (rel.split("/")[0] ?? "").toLowerCase();
  const blocked = mode === "write" ? NO_WRITE : NO_READ;
  if (rel !== "" && blocked.includes(first)) {
    throw new PathRefused(
      mode === "write"
        ? `${requested} is part of the conversation or its configuration and cannot be written`
        : `${requested} cannot be read`,
    );
  }
  if (mode === "write") {
    // A name Windows cannot keep (it drops a trailing dot or space, and refuses these characters) would be written under another name, or
    // leave git looking for a file that is not there; refuse it on every platform, so a repository stays usable on all of them.
    const bad = rel.split("/").find((c) => c !== "" && c !== "." && c !== ".." && (/[. ]$/.test(c) || /[<>:"|?*\x00-\x1f]/.test(c)));
    if (bad !== undefined)
      throw new PathRefused(`${JSON.stringify(bad)} is not a usable file name (it ends in a dot or a space, or has one of < > : " | ? *)`);
  }
  return real;
}

/** The path as shown to the model: relative to the workspace when it is inside it. */
export function display(host: Host, workspace: string, abs: string): string {
  const rel = host.path.relative(workspace, abs).replaceAll("\\", "/");
  return rel === "" ? "." : rel.startsWith("..") ? abs : rel;
}
