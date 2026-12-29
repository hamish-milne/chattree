/**
 * Adding an extension to `enable-proposed-api` in VS Code's `argv.json` (its runtime arguments), as one small text edit that leaves the rest of the
 * file, comments included, as it was. The file is JSON with comments and trailing commas, so it is scanned for the one key and not parsed.
 */

export interface ArgvEdit {
  /** The file as it is to be after the change. */
  text: string;
  /** What the change adds, as the person is shown it before it is made. */
  added: string;
  /** Whether the change also puts a comma after the entry before it. */
  comma: boolean;
}

interface Found {
  /** The end of the last thing in the file that is not a space or a comment, before the final `}`. */
  lastSignificant: number;
  indent: string;
  list?: { open: number; close: number; items: string[]; lastSignificant: number } | undefined;
}

/** Where the `enable-proposed-api` list is, and what comes last in the object. Undefined when the text is not an object. */
function scan(text: string): Found | undefined {
  const found: Found = { lastSignificant: -1, indent: "", list: undefined };
  const depth: string[] = [];
  let sawRoot = false;
  let i = 0;
  let listOpen = -1;
  let listLast = -1;
  let listItems: string[] = [];
  let key: string | undefined;
  let afterKey = false;
  let rootClosed = false;
  const skipTrivia = (from: number): number => {
    let k = from;
    for (;;) {
      if (/\s/.test(text[k] ?? "x")) k++;
      else if (text.startsWith("//", k)) k = text.indexOf("\n", k) < 0 ? text.length : text.indexOf("\n", k) + 1;
      else if (text.startsWith("/*", k)) k = text.indexOf("*/", k) < 0 ? text.length : text.indexOf("*/", k) + 2;
      else return k;
    }
  };
  while (i < text.length) {
    i = skipTrivia(i);
    const c = text[i];
    if (c === undefined) break;
    if (rootClosed) return undefined;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const value = text.slice(i + 1, j);
      const next = skipTrivia(j + 1);
      if (depth.length === 1 && text[next] === ":") {
        key = value;
        afterKey = false;
        if (found.indent === "") {
          const lineStart = text.lastIndexOf("\n", i) + 1;
          found.indent = text.slice(lineStart, i);
        }
      } else if (depth.length === 2 && depth[1] === "[" && key === "enable-proposed-api") listItems.push(value);
      if (depth.length >= 1) found.lastSignificant = j;
      if (depth.length === 2 && depth[1] === "[" && key === "enable-proposed-api") listLast = j;
      i = j + 1;
      continue;
    }
    if (c === "{" || c === "[") {
      if (c === "{" && depth.length === 0) sawRoot = true;
      else if (!sawRoot) return undefined;
      depth.push(c);
      if (c === "[" && depth.length === 2 && key === "enable-proposed-api") {
        listOpen = i;
        listLast = i;
        listItems = [];
        afterKey = true;
      }
      found.lastSignificant = i;
    } else if (c === "}" || c === "]") {
      if (depth.length === 0) return undefined;
      const top = depth.pop();
      if ((c === "}") !== (top === "{")) return undefined;
      if (c === "]" && depth.length === 1 && afterKey && listOpen >= 0) {
        found.list = { open: listOpen, close: i, items: listItems, lastSignificant: listLast };
        afterKey = false;
      }
      if (depth.length === 0) rootClosed = true;
      else found.lastSignificant = i;
    } else if (depth.length >= 1) {
      found.lastSignificant = i;
      if (depth.length === 2 && depth[1] === "[" && key === "enable-proposed-api") listLast = i;
    }
    i++;
  }
  return sawRoot && rootClosed ? found : undefined;
}

/** The change that lets `id` use proposed APIs, or undefined when the file already lists it, or is not an object. */
export function enableProposedApi(text: string, id: string): ArgvEdit | undefined {
  if (text.trim() === "") {
    const added = `"enable-proposed-api": ["${id}"]`;
    return { text: `{\n    ${added}\n}\n`, added, comma: false };
  }
  const f = scan(text);
  if (f === undefined) return undefined;
  const quoted = `"${id}"`;
  if (f.list !== undefined) {
    if (f.list.items.some((x) => x.toLowerCase() === id.toLowerCase())) return undefined;
    const at = f.list.lastSignificant;
    const empty = f.list.items.length === 0;
    const sep = empty ? "" : text[at] === "," ? " " : ", ";
    const added = `${sep}${quoted}`;
    return { text: text.slice(0, at + 1) + added + text.slice(at + 1), added: quoted, comma: false };
  }
  const indent = f.indent === "" ? "    " : f.indent;
  const at = f.lastSignificant;
  const empty = text[at] === "{";
  const comma = !empty && text[at] !== ",";
  const line = `"enable-proposed-api": [${quoted}]`;
  const added = `${comma ? "," : ""}\n${indent}${line}`;
  return { text: text.slice(0, at + 1) + added + text.slice(at + 1), added: line, comma };
}
