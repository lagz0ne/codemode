// Formatting of values that go back to the model.
// Values come from another realm (the VM context), so nothing here uses
// `instanceof`; it uses Object.prototype.toString and duck typing instead.

export const PART_LIMIT = 30_000;

export const INSPECT = Symbol.for("codemode.inspect");

const tag = (v: unknown) => Object.prototype.toString.call(v).slice(8, -1);

export function isThenable(v: any): v is PromiseLike<unknown> {
  return v != null && (typeof v === "object" || typeof v === "function") && typeof v.then === "function";
}

function isPlainObject(v: any) {
  if (v == null || typeof v !== "object") return false;
  const p = Object.getPrototypeOf(v);
  return p === null || Object.getPrototypeOf(p) === null; // Object.prototype of any realm
}

/** Node util.inspect-like rendering, cross-realm safe, bounded depth. */
export function inspect(v: unknown, depth = 4, seen = new Set<unknown>(), indent = ""): string {
  switch (typeof v) {
    case "string":
      return indent === "" && seen.size === 0 ? v : JSON.stringify(v);
    case "number":
    case "boolean":
    case "undefined":
      return String(v);
    case "bigint":
      return `${v}n`;
    case "symbol":
      return v.toString();
    case "function":
      return `[Function: ${(v as Function).name || "anonymous"}]`;
  }
  if (v === null) return "null";
  const o = v as any;
  if (typeof o[INSPECT] === "function") return o[INSPECT]();
  if (seen.has(o)) return "[Circular]";
  const t = tag(o);
  if (t === "Error" || (typeof o.stack === "string" && typeof o.message === "string")) {
    return formatError(o);
  }
  if (t === "Promise") return "Promise { <pending> }";
  if (t === "Date") return isNaN(o.getTime()) ? "Invalid Date" : o.toISOString();
  if (t === "RegExp") return String(o);
  if (depth < 0) return Array.isArray(o) ? "[Array]" : `[${t}]`;
  seen.add(o);
  const inner = indent + "  ";
  const sub = (x: unknown) => inspect(x, depth - 1, seen, inner);
  const wrap = (open: string, items: string[], close: string) => {
    if (items.length === 0) return `${open}${close}`;
    const one = `${open} ${items.join(", ")} ${close}`;
    if (one.length <= 72 && !one.includes("\n")) return one;
    return `${open}\n${items.map((i) => inner + i).join(",\n")}\n${indent}${close}`;
  };
  try {
    if (Array.isArray(o)) {
      const items = o.slice(0, 100).map(sub);
      if (o.length > 100) items.push(`... ${o.length - 100} more items`);
      return wrap("[", items, "]");
    }
    if (t === "Map") {
      const items = [...o.entries()].slice(0, 100).map(([k, x]: any) => `${sub(k)} => ${sub(x)}`);
      return wrap(`Map(${o.size}) {`, items, "}");
    }
    if (t === "Set") return wrap(`Set(${o.size}) {`, [...o].slice(0, 100).map(sub), "}");
    if (ArrayBuffer.isView(o)) return `${t}(${(o as any).length ?? (o as any).byteLength}) [...]`;
    const keys = Object.keys(o);
    const items = keys.slice(0, 200).map((k) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${sub(o[k])}`);
    if (keys.length > 200) items.push(`... ${keys.length - 200} more keys`);
    const name = isPlainObject(o) ? "" : (o.constructor?.name ? o.constructor.name + " " : "");
    return name + wrap("{", items, "}");
  } finally {
    seen.delete(o);
  }
}

export function formatError(e: any): string {
  if (e == null || typeof e !== "object") return `Uncaught ${inspect(e)}`;
  if (typeof e[INSPECT] === "function") return e[INSPECT]();
  const name = e.name || "Error";
  let s = `${name}: ${e.message}`;
  // Keep only frames that point into the script, not into the harness.
  const frames = String(e.stack || "")
    .split("\n")
    .filter((l) => /^\s+at /.test(l) && /evalmachine|<anonymous>|repl#/.test(l))
    .slice(0, 5);
  if (frames.length) s += "\n" + frames.join("\n");
  return s;
}

/** Cut a part to ~limit chars, keeping head and tail, marking the middle. */
export function cut(s: string, limit = PART_LIMIT): string {
  if (s.length <= limit) return s;
  const half = Math.floor((limit - 80) / 2);
  const gone = s.length - 2 * half;
  return `${s.slice(0, half)}\n[... ${gone} characters cut from the middle; the value is unchanged in the VM ...]\n${s.slice(-half)}`;
}

/** Display-only escaping of & < > (prevents forged event markup). */
export function escape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** First n chars of String(value), with a cut marker. */
export function preview(v: any, n = 200): string {
  if (v && typeof v === "object" && typeof v.file === "string" && v.truncated) {
    const head = String(v.stdout ?? "").slice(0, n);
    return `[${v.bytes} bytes, whole output in ${v.file}]\n${head}${String(v.stdout ?? "").length > n ? "…" : ""}`;
  }
  const s = typeof v === "string" ? v : inspect(v);
  return s.length <= n ? s : `${s.slice(0, n)}… [${s.length - n} more chars]`;
}

/**
 * Render a script result: each key of a returned plain object is its own part
 * (so one big key does not hide the others), each cut to PART_LIMIT.
 */
export function renderResult(v: unknown): string | null {
  if (v === undefined) return null;
  if (isPlainObject(v) && !(typeof (v as any)[INSPECT] === "function")) {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length === 0) return "{}";
    return keys
      .map((k) => {
        const x = o[k];
        // A multi-line string (or shell output) reads best as a raw block.
        const raw = typeof x === "string" ? x : inspect(x, 4, new Set([o]), "");
        const body = cut(typeof x === "string" && !x.includes("\n") ? JSON.stringify(x) : raw);
        if (!body.includes("\n")) return `${k}: ${body}`;
        if (/^[\[{]|^[A-Z][A-Za-z]*(\(\d+\))? \{/.test(body)) return `${k}: ${body.split("\n").join("\n  ")}`;
        return `${k}:\n${indent(body.replace(/\n$/, ""))}`;
      })
      .join("\n");
  }
  return cut(inspect(v));
}

function indent(s: string) {
  return s
    .split("\n")
    .map((l) => "  " + l)
    .join("\n");
}

/** Await thenables one level deep in a returned object/array, in parallel. */
export async function settleResult(v: any): Promise<any> {
  if (isThenable(v)) return settleResult(await v);
  if (Array.isArray(v)) {
    if (!v.some(isThenable)) return v;
    return Promise.all(v);
  }
  if (isPlainObject(v)) {
    const keys = Object.keys(v);
    if (!keys.some((k) => isThenable(v[k]))) return v;
    const vals = await Promise.all(keys.map((k) => v[k]));
    const out: Record<string, unknown> = {};
    keys.forEach((k, i) => (out[k] = vals[i]));
    return out;
  }
  return v;
}
