// End to end through the CLI and the daemon.
import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "./helpers.ts";

const home = tmpdir("cmhome-");
const project = tmpdir("cmproj-");
const cli = path.join(import.meta.dir, "..", "src", "cli.ts");
const env = { ...process.env, CM_HOME: home };

async function cm(args: string[], stdin?: string, cwd = project) {
  const p = Bun.spawn([process.execPath, cli, ...args], { cwd, env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { out, err, code: p.exitCode };
}

afterAll(async () => {
  await cm(["stop"]);
});

test("repl prints a receipt and the result; state persists across calls", async () => {
  const a = await cm(["repl", "-d", "set"], "const v = 41");
  expect(a.out).toContain("(dispatched #1)");
  const b = await cm(["repl", "-e", "v + 1"]);
  expect(b.out).toContain("(dispatched #2)");
  expect(b.out).toMatch(/<result>\n42\n<\/result>/);
});

test("--no-wait returns only the receipt; poll delivers the result", async () => {
  const a = await cm(["repl", "--no-wait", "-e", "await sleep(200); 'later'"]);
  expect(a.out).toContain("(dispatched #3)");
  expect(a.out).not.toContain("<result>");
  const b = await cm(["poll", "--max", "5000"]);
  expect(b.out).toContain("later");
});

test("12: poll with nothing to wait for returns before its max", async () => {
  const t = Date.now();
  const r = await cm(["poll", "--max", "300"]);
  expect(r.out).toContain("(no pending events)");
  expect(Date.now() - t).toBeLessThan(5000);
});

test("#5: a call from a sub-directory reaches the same VM and runs there", async () => {
  Bun.spawnSync(["git", "init", "-q"], { cwd: project });
  await cm(["stop"]);
  const sub = path.join(project, "pkg", "a");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "here.txt"), "from sub");
  await cm(["repl", "-e", "const shared = 7"]);
  const r = await cm(["repl", "-e", "({shared, t: await file('here.txt').text(), pwd: (await $\`pwd\`).stdout.trim()})"], undefined, sub);
  expect(r.out).toContain("shared: 7");
  expect(r.out).toContain('t: "from sub"');
  expect(r.out).toContain(fs.realpathSync(sub));
});

test("a restarted daemon announces that state was reset", async () => {
  await cm(["stop"]);
  const r = await cm(["repl", "-e", "typeof v"]);
  expect(r.out).toContain("REPL state was reset");
  expect(r.out).toContain('"undefined"'.slice(1, -1));
});

test("intro prints the instructions without the skill frontmatter", async () => {
  const r = await cm(["intro"]);
  expect(r.code).toBe(0);
  expect(r.out.startsWith("# cm\n")).toBe(true);
  expect(r.out).not.toContain("disable-model-invocation");
  expect(r.out).toContain("cm repl");
  expect(r.out).toContain("// cm globals");
});
