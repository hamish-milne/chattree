import type { CallCodec, Read } from "./family.ts";
import { spacedJson } from "./scan.ts";

/**
 * The call format of the Liquid LFM2 models: Python call expressions in a list, `[get(id='12'), put(id='13', n=2)]`, all of a turn's calls
 * in one list. A string is in single quotes with `\`, `'`, newline and return escaped; a boolean is `True` or `False`, nothing is `None`, a
 * number is itself, and a list or a mapping is JSON. The reader takes Python's other spellings too (double quotes, `true`, `null`), since
 * a model drifts between them, and refuses what it cannot read without guessing.
 */

const quote = (s: string): string => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}'`;

function literal(v: unknown): string {
  if (typeof v === "string") return quote(v);
  if (typeof v === "boolean") return v ? "True" : "False";
  if (v === null || v === undefined) return "None";
  if (typeof v === "number") return String(v);
  return spacedJson(v);
}

class Reader {
  i = 0;
  readonly s: string;
  constructor(s: string) {
    this.s = s;
  }
  ws(): void {
    while (this.i < this.s.length && /\s/.test(this.s[this.i] ?? "")) this.i++;
  }
  eat(c: string): boolean {
    this.ws();
    if (this.s[this.i] !== c) return false;
    this.i++;
    return true;
  }
  need(c: string): void {
    if (!this.eat(c)) throw new Error(`expected ${c}`);
  }
  match(re: RegExp): string | undefined {
    this.ws();
    re.lastIndex = this.i;
    const m = re.exec(this.s);
    if (m === null) return undefined;
    this.i += m[0].length;
    return m[0];
  }
  string(q: string): string {
    let out = "";
    this.i++;
    for (;;) {
      const c = this.s[this.i++];
      if (c === undefined) throw new Error("unterminated string");
      if (c === q) return out;
      if (c !== "\\") {
        out += c;
        continue;
      }
      const e = this.s[this.i++];
      if (e === undefined) throw new Error("unterminated string");
      out += e === "n" ? "\n" : e === "r" ? "\r" : e === "t" ? "\t" : e;
    }
  }
  value(): unknown {
    this.ws();
    const c = this.s[this.i];
    if (c === "'" || c === '"') return this.string(c);
    if (c === "[") {
      this.i++;
      const items: unknown[] = [];
      if (this.eat("]")) return items;
      do items.push(this.value());
      while (this.eat(","));
      this.need("]");
      return items;
    }
    if (c === "{") {
      this.i++;
      const o: Record<string, unknown> = {};
      if (this.eat("}")) return o;
      do {
        this.ws();
        const q = this.s[this.i];
        if (q !== "'" && q !== '"') throw new Error("expected a key");
        const k = this.string(q);
        this.need(":");
        o[k] = this.value();
      } while (this.eat(","));
      this.need("}");
      return o;
    }
    const n = this.match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y);
    if (n !== undefined) return Number(n);
    const w = this.match(/[A-Za-z_]\w*/y);
    if (w === "True" || w === "true") return true;
    if (w === "False" || w === "false") return false;
    if (w === "None" || w === "null") return null;
    throw new Error("expected a value");
  }
  calls(): Read[] {
    const out: Read[] = [];
    const listed = this.eat("[");
    this.ws();
    if (listed && this.eat("]")) return out;
    do {
      const name = this.match(/[A-Za-z_][\w.:-]*/y);
      if (name === undefined) throw new Error("expected a name");
      this.need("(");
      const args: Record<string, unknown> = {};
      if (!this.eat(")")) {
        do {
          const key = this.match(/[A-Za-z_]\w*/y);
          if (key === undefined) throw new Error("expected an argument name");
          this.need("=");
          args[key] = this.value();
        } while (this.eat(","));
        this.need(")");
      }
      out.push({ name, args });
    } while (this.eat(","));
    if (listed) this.need("]");
    this.ws();
    if (this.i < this.s.length) throw new Error("text after the calls");
    return out;
  }
}

/** The codec for the family declaration: one call is `name(key=value, ...)`; `readAll` reads the whole list of a turn. */
export function pythonCall(): CallCodec {
  const readAll = (body: string): Read[] | undefined => {
    try {
      const r = new Reader(body).calls();
      return r.length === 0 ? undefined : r;
    } catch {
      return undefined;
    }
  };
  return {
    write: (c) =>
      c.raw !== undefined
        ? c.raw.trim().replace(/^\[/, "").replace(/\]$/, "").trim()
        : `${c.name}(${Object.entries(c.args)
            .map(([k, v]) => `${k}=${literal(v)}`)
            .join(", ")})`,
    peek: (partial) => /^\s*\[?\s*([A-Za-z_][\w.:-]*)\(/.exec(partial)?.[1],
    read: (body) => readAll(body)?.[0],
    readAll,
  };
}
