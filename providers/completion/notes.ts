/** How project notes are put in front of a model that has no place for them (the fill-in and next-edit formats). */

/** The note as a comment on the line above the one being written, at its indentation: as close to the cursor as it can be put. */
export function noteNear(notes: string, prefix: string): string {
  const at = prefix.lastIndexOf("\n") + 1;
  const line = prefix.slice(at);
  const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
  return `${prefix.slice(0, at)}${notes
    .split("\n")
    .map((l) => `${indent}// ${l}`)
    .join("\n")}\n${line}`;
}
