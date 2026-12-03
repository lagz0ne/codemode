import { expect, test } from "bun:test";
import { join } from "node:path";

const hook = join(import.meta.dir, "..", "hooks", "session-start.sh");

function run(env: Record<string, string>) {
  const r = Bun.spawnSync(["bash", hook], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", ...env },
    stdin: new TextEncoder().encode('{"hook_event_name":"SessionStart"}'),
  });
  return { code: r.exitCode, out: r.stdout.toString().trim() };
}

test("manual: no note without CM, also when Claude Code's Code Mode switch is on", () => {
  expect(run({})).toEqual({ code: 0, out: "" });
  expect(run({ CM: "0" })).toEqual({ code: 0, out: "" });
  expect(run({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" })).toEqual({ code: 0, out: "" });
  expect(run({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1", CM: "0" })).toEqual({ code: 0, out: "" });
});

test("CM on: one note, valid hook JSON, points at cm intro", () => {
  for (const v of ["1", "on", "TRUE"]) {
    const { code, out } = run({ CM: v });
    expect(code).toBe(0);
    const j = JSON.parse(out);
    expect(j.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(j.hookSpecificOutput.additionalContext).toContain("(CM)");
    expect(j.hookSpecificOutput.additionalContext).toContain("If your tools include REPL");
    expect(j.hookSpecificOutput.additionalContext).toContain("run cm intro once");
  }
});

test("the skill is manual: the model cannot start it", async () => {
  const md = await Bun.file(join(import.meta.dir, "..", "skills", "cm", "SKILL.md")).text();
  const fm = md.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
  expect(fm).toContain("name: cm");
  expect(fm).toContain("disable-model-invocation: true");
});

test("plugin manifest wires the hook", async () => {
  const h = await Bun.file(join(import.meta.dir, "..", "hooks", "hooks.json")).json();
  expect(h.hooks.SessionStart[0].hooks[0].command).toContain("hooks/session-start.sh");
  expect(h.hooks.PreToolUse[0].hooks[0].command).toContain("hooks/pre-tool-use.sh");
  expect(new RegExp(`^(${h.hooks.PreToolUse[0].matcher})$`).test("Read")).toBe(true);
});
