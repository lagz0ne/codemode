// Rewrites one REPL script so that:
//  - top-level const/let/var/function/class bindings become properties of the
//    persistent context global (so they survive into later scripts, and a later
//    script may declare the same name again without an error);
//  - the last expression statement becomes the script's return value;
//  - the body runs inside an async function, so top-level await works.
//
// This is the same idea as Node's REPL "processTopLevelAwait" rewrite.
import * as acorn from "acorn";

type Node = acorn.Node & Record<string, any>;

export interface Rewritten {
  /** Source of an async arrow that takes the per-script bindings. */
  code: string;
  /** Names bound at top level by this script. */
  names: string[];
}

/** Per-script bindings passed into the wrapper as parameters. */
export const SCRIPT_PARAMS = [
  "log",
  "setTimeout",
  "setInterval",
  "clearTimeout",
  "clearInterval",
  "sleep",
  "$",
  "edit",
  "write",
  "file",
  "tools",
  "searchTools",
  "describeTool",
  // Stand-ins for Claude Code's built-in tool globals (scripts written for the built-in REPL call them bare).
  "Read",
  "Bash",
  "Edit",
  "Write",
] as const;

function collectPatternNames(p: Node, out: string[]) {
  if (!p) return;
  switch (p.type) {
    case "Identifier":
      out.push(p.name);
      break;
    case "ObjectPattern":
      for (const prop of p.properties) {
        if (prop.type === "RestElement") collectPatternNames(prop.argument, out);
        else collectPatternNames(prop.value, out);
      }
      break;
    case "ArrayPattern":
      for (const el of p.elements) if (el) collectPatternNames(el, out);
      break;
    case "RestElement":
      collectPatternNames(p.argument, out);
      break;
    case "AssignmentPattern":
      collectPatternNames(p.left, out);
      break;
  }
}

export class RewriteError extends Error {}

export function rewrite(src: string): Rewritten {
  let ast: Node;
  try {
    ast = acorn.parse(src, {
      ecmaVersion: "latest",
      sourceType: "script",
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowHashBang: true,
    }) as Node;
  } catch (e: any) {
    // Give an "import" hint: the context is sealed.
    if (/\bimport\b|\bexport\b/.test(src) && /'import' and 'export'/.test(e.message)) {
      throw new RewriteError(
        `SyntaxError: ${e.message}. There is no import/require in the REPL: use the globals ($, file, edit, tools.*).`,
      );
    }
    throw new RewriteError(`SyntaxError: ${e.message}`);
  }

  const edits: { start: number; end: number; text: string }[] = [];
  const hoisted: string[] = [];
  const names: string[] = [];
  const body: Node[] = ast.body;

  for (let i = 0; i < body.length; i++) {
    const st = body[i];
    const isLast = i === body.length - 1;
    if (st.type === "VariableDeclaration") {
      // `const a = 1, {b} = c;`  ->  `void (a = 1, ({b} = c));`
      const parts: string[] = [];
      for (const d of st.declarations) {
        const ns: string[] = [];
        collectPatternNames(d.id, ns);
        names.push(...ns);
        const target = src.slice(d.id.start, d.id.end);
        if (d.init) {
          const init = src.slice(d.init.start, d.init.end);
          parts.push(d.id.type === "Identifier" ? `${target} = (${init})` : `(${target} = (${init}))`);
        } else {
          // `let x;` -> define as undefined so later reads don't throw.
          for (const n of ns) parts.push(`${n} = undefined`);
        }
      }
      edits.push({ start: st.start, end: st.end, text: parts.length ? `void (${parts.join(", ")});` : ";" });
    } else if (st.type === "FunctionDeclaration") {
      // Function declarations hoist: move an assignment to the top.
      names.push(st.id.name);
      hoisted.push(`globalThis[${JSON.stringify(st.id.name)}] = ${src.slice(st.start, st.end)};`);
      edits.push({ start: st.start, end: st.end, text: "" });
    } else if (st.type === "ClassDeclaration") {
      names.push(st.id.name);
      edits.push({
        start: st.start,
        end: st.end,
        text: `globalThis[${JSON.stringify(st.id.name)}] = ${src.slice(st.start, st.end)};`,
      });
    } else if (isLast && st.type === "ExpressionStatement") {
      const expr = src.slice(st.expression.start, st.expression.end);
      edits.push({ start: st.start, end: st.end, text: `return (${expr});` });
    }
  }

  let out = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  // Strip a hashbang; it is only legal at the very start of a file.
  out = out.replace(/^#!.*/, "");
  // Bound names must exist on the global before the body runs, so that a
  // function in this script that closes over them resolves the global.
  const pre = names.map((n) => `if (!(${JSON.stringify(n)} in globalThis)) globalThis[${JSON.stringify(n)}] = undefined;`);
  const code = `(async (${SCRIPT_PARAMS.join(", ")}) => {\n${pre.join("\n")}\n${hoisted.join("\n")}\n${out}\n})`;
  return { code, names };
}
