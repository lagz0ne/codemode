// Permission rules. Claude Code checks only the outer `codemode repl` call,
// so the CLI applies its own deny rules to every action inside a script.
//
// Files read, first to last (all rules add up):
//   ~/.config/codemode/rules.json
//   <project>/.codemode/rules.json
//
// {
//   "shell": { "deny": ["regex", ...] },          // matched against the full command
//   "write": { "deny": ["glob", ...] },           // matched against the absolute path
//   "read":  { "deny": ["glob", ...] },
//   "tools": { "deny": ["regex", ...] }           // matched against the MCP tool name
// }
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Rules {
  shell: RegExp[];
  write: RegExp[];
  read: RegExp[];
  tools: RegExp[];
}

/** Built-in rules: always on. */
const BUILTIN_SHELL = [
  /(^|[;&|]\s*)\s*rm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\s+(\/|~|\$HOME)\/?(\s|$)/, // rm -rf / or ~
  /:\(\)\s*\{\s*:\|:&\s*\};:/, // fork bomb
];

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          re += "(?:.*/)?"; // "**/" matches zero or more whole directories
          i++;
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function loadRules(cwd: string, extraFiles: string[] = []): Rules {
  const rules: Rules = { shell: [...BUILTIN_SHELL], write: [], read: [], tools: [] };
  const files = [
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "codemode", "rules.json"),
    path.join(cwd, ".codemode", "rules.json"),
    ...extraFiles,
  ];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    let j: any;
    try {
      j = JSON.parse(fs.readFileSync(f, "utf8"));
    } catch (e: any) {
      throw new Error(`bad rules file ${f}: ${e.message}`);
    }
    const expand = (g: string) => (g.startsWith("~/") ? path.join(os.homedir(), g.slice(2)) : path.resolve(cwd, g));
    for (const s of j.shell?.deny ?? []) rules.shell.push(new RegExp(s));
    for (const s of j.tools?.deny ?? []) rules.tools.push(new RegExp(s));
    for (const g of j.write?.deny ?? []) rules.write.push(globToRegExp(expand(g)));
    for (const g of j.read?.deny ?? []) rules.read.push(globToRegExp(expand(g)));
  }
  return rules;
}

export function firstMatch(list: RegExp[], s: string): string | null {
  for (const r of list) if (r.test(s)) return `matches rule ${r}`;
  return null;
}
