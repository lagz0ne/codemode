// Pinned command-line tools that scripts expect: rg, fd, jq, ast-grep.
// Claude Code ships its own rg, so models write `rg` by habit; a host without
// it fails with exit 127. codemode fetches pinned release binaries from the
// projects' own GitHub releases, checks SHA-256, and puts them in
// <CODEMODE_HOME>/bin, which is appended to PATH for `$` (a system copy wins).
// Same idea as @vscode/ripgrep's postinstall download, with fixed checksums.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { codemodeHome } from "./session.ts";

export interface Asset {
  url: string;
  sha256: string;
  /** Path of the binary inside a .tar.gz; absent when the asset is the binary. */
  member?: string;
}

export interface ToolSpec {
  name: string;
  version: string;
  homepage: string;
  assets: Partial<Record<PlatformKey, Asset>>;
}

export type PlatformKey = "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64";

const RG = "https://github.com/BurntSushi/ripgrep/releases/download/14.1.1";
const FD = "https://github.com/sharkdp/fd/releases/download/v10.2.0";
const JQ = "https://github.com/jqlang/jq/releases/download/jq-1.7.1";
const SG = "https://registry.npmjs.org/@ast-grep";

// Checksums: rg and jq match the projects' published .sha256 / sha256sum.txt;
// fd publishes none, so its sums were computed from the release assets.
// ast-grep comes from its official per-platform npm packages (the way its own
// npm installer gets it); the sums were checked against npm's sha512 integrity.
// Linux uses the glibc builds: the musl ones are not static.
export const TOOLS: ToolSpec[] = [
  {
    name: "rg",
    version: "14.1.1",
    homepage: "https://github.com/BurntSushi/ripgrep",
    assets: {
      "linux-x64": { url: `${RG}/ripgrep-14.1.1-x86_64-unknown-linux-musl.tar.gz`, sha256: "4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e", member: "ripgrep-14.1.1-x86_64-unknown-linux-musl/rg" },
      "linux-arm64": { url: `${RG}/ripgrep-14.1.1-aarch64-unknown-linux-gnu.tar.gz`, sha256: "c827481c4ff4ea10c9dc7a4022c8de5db34a5737cb74484d62eb94a95841ab2f", member: "ripgrep-14.1.1-aarch64-unknown-linux-gnu/rg" },
      "darwin-x64": { url: `${RG}/ripgrep-14.1.1-x86_64-apple-darwin.tar.gz`, sha256: "fc87e78f7cb3fea12d69072e7ef3b21509754717b746368fd40d88963630e2b3", member: "ripgrep-14.1.1-x86_64-apple-darwin/rg" },
      "darwin-arm64": { url: `${RG}/ripgrep-14.1.1-aarch64-apple-darwin.tar.gz`, sha256: "24ad76777745fbff131c8fbc466742b011f925bfa4fffa2ded6def23b5b937be", member: "ripgrep-14.1.1-aarch64-apple-darwin/rg" },
    },
  },
  {
    name: "fd",
    version: "10.2.0",
    homepage: "https://github.com/sharkdp/fd",
    assets: {
      "linux-x64": { url: `${FD}/fd-v10.2.0-x86_64-unknown-linux-musl.tar.gz`, sha256: "d9bfa25ec28624545c222992e1b00673b7c9ca5eb15393c40369f10b28f9c932", member: "fd-v10.2.0-x86_64-unknown-linux-musl/fd" },
      "linux-arm64": { url: `${FD}/fd-v10.2.0-aarch64-unknown-linux-musl.tar.gz`, sha256: "4e8e596646d047d904f2c5ca74b39dccc69978b6e1fb101094e534b0b59c1bb0", member: "fd-v10.2.0-aarch64-unknown-linux-musl/fd" },
      "darwin-x64": { url: `${FD}/fd-v10.2.0-x86_64-apple-darwin.tar.gz`, sha256: "991a648a58870230af9547c1ae33e72cb5c5199a622fe5e540e162d6dba82d48", member: "fd-v10.2.0-x86_64-apple-darwin/fd" },
      "darwin-arm64": { url: `${FD}/fd-v10.2.0-aarch64-apple-darwin.tar.gz`, sha256: "ae6327ba8c9a487cd63edd8bddd97da0207887a66d61e067dfe80c1430c5ae36", member: "fd-v10.2.0-aarch64-apple-darwin/fd" },
    },
  },
  {
    name: "jq",
    version: "1.7.1",
    homepage: "https://github.com/jqlang/jq",
    assets: {
      "linux-x64": { url: `${JQ}/jq-linux-amd64`, sha256: "5942c9b0934e510ee61eb3e30273f1b3fe2590df93933a93d7c58b81d19c8ff5" },
      "linux-arm64": { url: `${JQ}/jq-linux-arm64`, sha256: "4dd2d8a0661df0b22f1bb9a1f9830f06b6f3b8f7d91211a1ef5d7c4f06a8b4a5" },
      "darwin-x64": { url: `${JQ}/jq-macos-amd64`, sha256: "4155822bbf5ea90f5c79cf254665975eb4274d426d0709770c21774de5407443" },
      "darwin-arm64": { url: `${JQ}/jq-macos-arm64`, sha256: "0bbe619e663e0de2c550be2fe0d240d076799d6f8a652b70fa04aea8a8362e8a" },
    },
  },
  {
    name: "ast-grep",
    version: "0.51.3",
    homepage: "https://github.com/ast-grep/ast-grep",
    assets: {
      "linux-x64": { url: `${SG}/cli-linux-x64-gnu/-/cli-linux-x64-gnu-0.51.3.tgz`, sha256: "0a09b936b32c7fa2eef27f90c07dc404eac154f62e7772b126408ce0a4278b7b", member: "package/ast-grep" },
      "linux-arm64": { url: `${SG}/cli-linux-arm64-gnu/-/cli-linux-arm64-gnu-0.51.3.tgz`, sha256: "e32c74873e27b9960c2d0800bbe719f4a8f67d5d5230db3e2ad30ecd6712cdf9", member: "package/ast-grep" },
      "darwin-x64": { url: `${SG}/cli-darwin-x64/-/cli-darwin-x64-0.51.3.tgz`, sha256: "ef3723dd34941cb9ffa076f2b88aa89798d13cb3a10fe82c28fcbc25ad7515f2", member: "package/ast-grep" },
      "darwin-arm64": { url: `${SG}/cli-darwin-arm64/-/cli-darwin-arm64-0.51.3.tgz`, sha256: "4b4d578ef3c6ee53b30813b92511a9ab033f50a011d4a715517c364299558fcf", member: "package/ast-grep" },
    },
  },
];

/** Fallbacks to suggest when a tool is still missing. */
export const FALLBACK: Record<string, string> = {
  rg: "git grep -n PATTERN (in a git repo) or grep -rn PATTERN .; both keep the exit-1 no-match rule",
  fd: "git ls-files | grep PATTERN, or find . -name PATTERN",
  jq: "parse in the script instead: await $`...`.json()",
  "ast-grep": "rg to find the code, then edit() with exact strings",
};

export function platformKey(): PlatformKey | null {
  const k = `${process.platform}-${process.arch}`;
  return (["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] as string[]).includes(k) ? (k as PlatformKey) : null;
}

export function binDir() {
  return path.join(codemodeHome(), "bin");
}

/** PATH with the bundled bin dir appended (a system copy still wins). */
export function pathWithBin(p = process.env.PATH ?? "") {
  const dir = binDir();
  return p.split(path.delimiter).includes(dir) ? p : [p, dir].filter(Boolean).join(path.delimiter);
}

function onPath(name: string, searchPath: string): string | null {
  for (const d of searchPath.split(path.delimiter)) {
    if (!d) continue;
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}

export type ToolState = { name: string; version: string; state: "system" | "bundled" | "missing"; path?: string; supported: boolean };

export function toolStatus(tools = TOOLS, systemPath = process.env.PATH ?? ""): ToolState[] {
  const key = platformKey();
  const sysOnly = systemPath
    .split(path.delimiter)
    .filter((d) => d !== binDir())
    .join(path.delimiter);
  return tools.map((t) => {
    const sys = onPath(t.name, sysOnly);
    if (sys) return { name: t.name, version: t.version, state: "system", path: sys, supported: true };
    const b = path.join(binDir(), t.name);
    const supported = !!(key && t.assets[key]);
    if (fs.existsSync(b)) return { name: t.name, version: t.version, state: "bundled", path: b, supported };
    return { name: t.name, version: t.version, state: "missing", supported };
  });
}

/** Download, verify and install one tool into binDir(). Throws on any mismatch. */
export async function installTool(t: ToolSpec, key = platformKey(), fetchImpl: typeof fetch = fetch): Promise<string> {
  const a = key ? t.assets[key] : undefined;
  if (!a) throw new Error(`no pinned ${t.name} build for ${process.platform}-${process.arch}`);
  const r = await fetchImpl(a.url, { redirect: "follow" });
  if (!r.ok) throw new Error(`${t.name}: download failed: HTTP ${r.status} ${a.url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const got = createHash("sha256").update(buf).digest("hex");
  if (got !== a.sha256) throw new Error(`${t.name}: SHA-256 mismatch (got ${got}, want ${a.sha256}); not installed`);
  const dir = binDir();
  fs.mkdirSync(dir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(dir, `.${t.name}-`));
  try {
    let bin: string;
    if (a.member) {
      const tgz = path.join(tmp, "a.tar.gz");
      fs.writeFileSync(tgz, buf);
      const x = spawnSync("tar", ["-xzf", tgz, "-C", tmp, a.member], { encoding: "utf8" });
      if (x.status !== 0) throw new Error(`${t.name}: tar failed: ${x.stderr}`);
      bin = path.join(tmp, a.member);
    } else {
      bin = path.join(tmp, t.name);
      fs.writeFileSync(bin, buf);
    }
    fs.chmodSync(bin, 0o755);
    const dest = path.join(dir, t.name);
    fs.renameSync(bin, dest); // atomic within one directory
    return dest;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Install every missing, supported tool. Returns what happened per tool. */
export async function ensureTools(opts: { names?: string[]; tools?: ToolSpec[]; fetchImpl?: typeof fetch } = {}) {
  const tools = (opts.tools ?? TOOLS).filter((t) => !opts.names || opts.names.includes(t.name));
  const status = toolStatus(tools);
  const results: { name: string; ok: boolean; message: string }[] = [];
  await Promise.all(
    tools.map(async (t, i) => {
      const s = status[i];
      if (s.state !== "missing") return results.push({ name: t.name, ok: true, message: `${s.state} ${s.path}` });
      if (!s.supported) return results.push({ name: t.name, ok: false, message: `no pinned build for this platform; use: ${FALLBACK[t.name] ?? "a system install"}` });
      try {
        const p = await installTool(t, platformKey(), opts.fetchImpl);
        results.push({ name: t.name, ok: true, message: `installed ${t.name} ${t.version} at ${p}` });
      } catch (e: any) {
        results.push({ name: t.name, ok: false, message: e.message });
      }
    }),
  );
  return results;
}

export function downloadsDisabled() {
  return process.env.CODEMODE_NO_DOWNLOAD === "1";
}
