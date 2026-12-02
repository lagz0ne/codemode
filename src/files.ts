// edit / write / file: exact-string edits and simple file IO.
// `edit` never uses String.prototype.replace with a string replacement:
// that expands $&, $1, $$ and corrupts code with dollar signs.
import fs from "node:fs";
import path from "node:path";
import { INSPECT } from "./format.ts";

export interface FileHost {
  cwd: string;
  /** Returns a reason when writing this absolute path is denied. */
  checkWrite(abs: string): string | null;
  checkRead(abs: string): string | null;
}

export interface EditResult {
  ok: boolean;
  replacements: number;
  error?: string;
}

function count(hay: string, needle: string) {
  if (needle === "") return 0;
  let n = 0;
  let i = hay.indexOf(needle);
  while (i !== -1) {
    n++;
    i = hay.indexOf(needle, i + needle.length);
  }
  return n;
}

function replaceExact(hay: string, old: string, next: string, all: boolean) {
  if (all) return hay.split(old).join(next);
  const i = hay.indexOf(old);
  return hay.slice(0, i) + next + hay.slice(i + old.length);
}

export function makeFileApi(host: FileHost) {
  const abs = (p: string) => path.resolve(host.cwd, String(p));
  const read = (p: string) => {
    const a = abs(p);
    const why = host.checkRead(a);
    if (why) throw new Error(`denied: ${why}`);
    return { a, text: fs.readFileSync(a, "utf8") };
  };

  async function edit(
    p: string,
    oldOrPairs: string | [string, string][],
    nextOrOpts?: string | { all?: boolean; soft?: boolean },
    maybeOpts?: { all?: boolean; soft?: boolean },
  ): Promise<EditResult> {
    const batch = Array.isArray(oldOrPairs);
    const opts = (batch ? nextOrOpts : maybeOpts) as { all?: boolean; soft?: boolean } | undefined;
    const pairs: [string, string][] = batch ? (oldOrPairs as [string, string][]) : [[oldOrPairs as string, nextOrOpts as string]];
    const bad = (error: string): EditResult => {
      if (opts?.soft) return { ok: false, replacements: 0, error };
      throw new Error(error);
    };
    let a: string, text: string;
    try {
      ({ a, text } = read(p));
    } catch (e: any) {
      return bad(`edit ${p}: ${e.code === "ENOENT" ? "file not found" : e.message}`);
    }
    // Check every anchor, in order, against the evolving text, before writing.
    let replacements = 0;
    for (let i = 0; i < pairs.length; i++) {
      const [old, next] = pairs[i];
      if (typeof old !== "string" || typeof next !== "string") return bad(`edit ${p}: pair #${i + 1} needs two strings`);
      if (old === "") return bad(`edit ${p}: pair #${i + 1} has an empty old string`);
      const n = count(text, old);
      const label = batch ? ` (pair #${i + 1})` : "";
      if (n === 0) return bad(`edit ${p}${label}: old string not found; file unchanged`);
      if (n > 1 && !opts?.all) return bad(`edit ${p}${label}: old string found ${n} times; give more context or pass {all: true}; file unchanged`);
      text = replaceExact(text, old, next, !!opts?.all);
      replacements += opts?.all ? n : 1;
    }
    const why = host.checkWrite(a);
    if (why) return bad(`edit ${p}: denied: ${why}`);
    fs.writeFileSync(a, text);
    return { ok: true, replacements };
  }

  async function write(p: string, content: string | Uint8Array): Promise<number> {
    const a = abs(p);
    const why = host.checkWrite(a);
    if (why) throw new Error(`write ${p}: denied: ${why}`);
    fs.mkdirSync(path.dirname(a), { recursive: true });
    const data = typeof content === "string" ? content : Buffer.from(content);
    fs.writeFileSync(a, data);
    return typeof data === "string" ? Buffer.byteLength(data) : data.length;
  }

  function file(p: string) {
    const handle = {
      path: abs(p),
      async text() {
        return read(p).text;
      },
      async json() {
        return JSON.parse(read(p).text);
      },
      async lines() {
        const l = read(p).text.split("\n");
        if (l.length && l[l.length - 1] === "") l.pop();
        return l;
      },
      async exists() {
        return fs.existsSync(abs(p));
      },
      /** Lines from a 1-based offset, prefixed with line numbers. */
      async slice(offset = 1, limit = 200) {
        const l = read(p).text.split("\n");
        const start = Math.max(1, offset);
        return l
          .slice(start - 1, start - 1 + limit)
          .map((x, i) => `${String(start + i).padStart(6)}\t${x}`)
          .join("\n");
      },
      [INSPECT]() {
        return `file(${JSON.stringify(p)})`;
      },
    };
    return handle;
  }

  return { edit, write, file };
}
