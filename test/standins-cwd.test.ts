// #5: each script runs in its caller's directory. #6: Read/Bash/Edit/Write stand-ins.
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeRuntime, run, type EvalEvent } from "./helpers.ts";
import type { Runtime } from "../src/runtime.ts";

async function runIn(rt: Runtime, code: string, cwd: string): Promise<EvalEvent> {
  const id = rt.submit(code, { cwd });
  await rt.waitSettled(id);
  return rt.drain().find((x) => x.kind === "repl-eval" && x.eval === id) as EvalEvent;
}

test("#5: relative paths resolve against the script's cwd, not the project", async () => {
  const { rt, cwd } = makeRuntime();
  const sub = path.join(cwd, "services", "a");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "NOTES.md"), "sub notes\n");
  fs.writeFileSync(path.join(cwd, "NOTES.md"), "top notes\n");
  const a = await runIn(rt, "const sv = 1; ({f: await file('NOTES.md').text(), pwd: (await $`pwd`).stdout.trim(), cwd, r: path.resolve('x')})", sub);
  expect(a.error).toBeUndefined();
  expect(a.result).toContain("sub notes");
  expect(a.result).toContain(`pwd: "${fs.realpathSync(sub)}"`);
  expect(a.result).toContain(`cwd: "${sub}"`);
  expect(a.result).toContain(`r: "${path.join(sub, "x")}"`);
  await runIn(rt, "await write('out.txt', 'w'); await edit('NOTES.md', 'sub', 'SUB')", sub);
  expect(fs.readFileSync(path.join(sub, "out.txt"), "utf8")).toBe("w");
  expect(fs.readFileSync(path.join(sub, "NOTES.md"), "utf8")).toBe("SUB notes\n");
  // Same VM: state from the sub-directory script is there; no cwd means the project.
  const b = await run(rt, "({sv, f: await file('NOTES.md').text(), cwd})");
  expect(b.result).toContain("sv: 1");
  expect(b.result).toContain("top notes");
  expect(b.result).toContain(`cwd: "${cwd}"`);
  rt.shutdown();
});

test("#5: a script's own cwd/path bindings survive later scripts", async () => {
  const { rt, cwd } = makeRuntime();
  await run(rt, "const cwd = 'mine'; const path = {mine: true}");
  const e = await runIn(rt, "({cwd, p: path.mine})", path.join(cwd));
  expect(e.result).toContain('cwd: "mine"');
  expect(e.result).toContain("p: true");
  rt.shutdown();
});

test("#6: Read returns numbered lines; bare and tools.Read; errors resolve", async () => {
  const { rt, cwd } = makeRuntime();
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\nthree\n");
  const e = await run(rt, "JSON.stringify({all: await Read({file_path: 'a.txt'}), two: await tools.Read({file_path: path.resolve('a.txt'), offset: 2, limit: 1}), miss: (await Read({file_path: 'nope.txt'})).error, dir: (await Read({file_path: '.'})).error})");
  expect(e.error).toBeUndefined();
  const o = JSON.parse(e.result!);
  expect(o.all).toBe("     1\tone\n     2\ttwo\n     3\tthree");
  expect(o.two).toBe("     2\ttwo");
  expect(o.miss).toContain("File does not exist");
  expect(o.dir).toContain("is a directory");
  rt.shutdown();
});

test("#6: Read of an image resolves {error} and tells the model to use the Read tool", async () => {
  const { rt, cwd } = makeRuntime();
  fs.writeFileSync(path.join(cwd, "shot.PNG"), "x");
  const e = await run(rt, "await Read({file_path: 'shot.PNG'}); 'went on'");
  expect(e.error).toBeUndefined();
  expect(e.result).toBe("went on");
  expect(e.stderr?.join("\n")).toContain("Call the Read tool directly");
  rt.shutdown();
});

test("#6: Bash, Edit and Write stand-ins", async () => {
  const { rt, cwd } = makeRuntime();
  const e = await run(rt, `
    const ok = await Bash({command: "echo hi"});
    const bad = await Bash({command: "exit 3"});
    const w = await Write({file_path: "w.txt", content: "a b a"});
    const ed = await tools.Edit({file_path: "w.txt", old_string: "a", new_string: "c", replace_all: true});
    const miss = await Edit({file_path: "w.txt", old_string: "zzz", new_string: "q"});
    ({ok: ok.stdout.trim(), code: bad.exitCode, w, ed, miss: miss.error, agent: (await tools.Agent({})).error})`);
  expect(e.error).toBeUndefined();
  expect(e.result).toContain('ok: "hi"');
  expect(e.result).toContain("code: 3");
  expect(e.result).toContain("bytes: 5");
  expect(e.result).toContain("replacements: 2");
  expect(e.result).toContain("old string not found");
  expect(e.result).toContain("not reachable");
  expect(fs.readFileSync(path.join(cwd, "w.txt"), "utf8")).toBe("c b c");
  rt.shutdown();
});

test("#6: Bash run_in_background starts a task at once, even one that starts with sleep", async () => {
  const { rt } = makeRuntime();
  const e = await run(rt, "const bg = await Bash({command: 'sleep 0.3; echo done', run_in_background: true}); ({id: bg.running?.taskId, code: bg.exitCode})");
  expect(e.result).toMatch(/id: "sh\d+"/);
  expect(e.result).toContain("code: null");
  const deadline = Date.now() + 5000;
  let done: any;
  while (!done && Date.now() < deadline) {
    await Bun.sleep(50);
    done = rt.drain().find((x) => x.kind === "task-done");
  }
  expect(done?.exitCode).toBe(0);
  expect(done?.tail).toContain("done");
  rt.shutdown();
});
