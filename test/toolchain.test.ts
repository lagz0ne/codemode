import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { binDir, ensureTools, installTool, pathWithBin, toolStatus, type ToolSpec } from "../src/toolchain.ts";
import { makeRuntime, run, tmpdir } from "./helpers.ts";

const oldHome = process.env.CODEMODE_HOME;
let home: string;
let tgz: Buffer;
let raw: Buffer;

beforeAll(() => {
  home = tmpdir("cmtools-");
  process.env.CODEMODE_HOME = home;
  const src = tmpdir("cmsrc-");
  fs.mkdirSync(path.join(src, "pkg-1.0"));
  fs.writeFileSync(path.join(src, "pkg-1.0", "zz-fake-tool"), "#!/bin/sh\necho fake-tool-ok\n");
  spawnSync("tar", ["-czf", path.join(src, "a.tar.gz"), "-C", src, "pkg-1.0"]);
  tgz = fs.readFileSync(path.join(src, "a.tar.gz"));
  raw = Buffer.from("#!/bin/sh\necho raw-ok\n");
});
afterAll(() => {
  if (oldHome === undefined) delete process.env.CODEMODE_HOME;
  else process.env.CODEMODE_HOME = oldHome;
});

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const fakeFetch = (b: Buffer) => (async () => new Response(new Uint8Array(b))) as unknown as typeof fetch;
const spec = (name: string, b: Buffer, member?: string, sum = sha(b)): ToolSpec => ({
  name,
  version: "1.0",
  homepage: "",
  assets: { "linux-x64": { url: "https://example.invalid/x", sha256: sum, member }, "linux-arm64": { url: "https://example.invalid/x", sha256: sum, member }, "darwin-x64": { url: "https://example.invalid/x", sha256: sum, member }, "darwin-arm64": { url: "https://example.invalid/x", sha256: sum, member } },
});

test("installs a verified binary from a tar.gz member, and a raw binary", async () => {
  const p = await installTool(spec("zz-fake-tool", tgz, "pkg-1.0/zz-fake-tool"), "linux-x64", fakeFetch(tgz));
  expect(p).toBe(path.join(binDir(), "zz-fake-tool"));
  expect(spawnSync(p, { encoding: "utf8" }).stdout).toBe("fake-tool-ok\n");
  const q = await installTool(spec("zz-raw-tool", raw), "linux-x64", fakeFetch(raw));
  expect(spawnSync(q, { encoding: "utf8" }).stdout).toBe("raw-ok\n");
});

test("a SHA-256 mismatch installs nothing", async () => {
  const bad = spec("zz-bad-tool", raw, undefined, "0".repeat(64));
  await expect(installTool(bad, "linux-x64", fakeFetch(raw))).rejects.toThrow("SHA-256 mismatch");
  expect(fs.existsSync(path.join(binDir(), "zz-bad-tool"))).toBe(false);
});

test("status: system copy wins; bundled after install; missing before", async () => {
  const t = spec("zz-status-tool", raw);
  expect(toolStatus([t], "/nonexistent")[0].state).toBe("missing");
  const rs = await ensureTools({ tools: [t], fetchImpl: fakeFetch(raw) });
  expect(rs[0].ok).toBe(true);
  expect(toolStatus([t], "/nonexistent")[0].state).toBe("bundled");
  expect(toolStatus([spec("sh", raw)])[0].state).toBe("system");
  expect(pathWithBin("/usr/bin").split(path.delimiter)).toEqual(["/usr/bin", binDir()]);
});

test("exit 127 for a known tool carries the fallback hint", async () => {
  const { rt } = makeRuntime({ missingHint: (c) => (c === "zz-nope-tool" ? "zz-nope-tool is missing. Fallback: git grep -n" : null) });
  const e = await run(rt, "await $`zz-nope-tool -n x`");
  expect(e.status).toBe("error");
  expect(e.error).toContain("[note] zz-nope-tool is missing. Fallback: git grep -n");
  const other = await run(rt, "await $`zz-unknown-cmd`");
  expect(other.error).not.toContain("[note]");
});
