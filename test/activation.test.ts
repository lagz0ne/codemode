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

test("switch off: no note", () => {
  expect(run({})).toEqual({ code: 0, out: "" });
  expect(run({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "0" })).toEqual({ code: 0, out: "" });
});

test("Code Mode switch on: one note, valid hook JSON", () => {
  const { code, out } = run({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" });
  expect(code).toBe(0);
  const j = JSON.parse(out);
  expect(j.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(j.hookSpecificOutput.additionalContext).toContain("(CLAUDE_CODE_EXPERIMENTAL_CODE_MODE)");
  expect(j.hookSpecificOutput.additionalContext).toContain("If your tools include REPL");
});

test("CODEMODE overrides the Code Mode switch both ways", () => {
  expect(run({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1", CODEMODE: "0" }).out).toBe("");
  const on = JSON.parse(run({ CODEMODE: "on" }).out);
  expect(on.hookSpecificOutput.additionalContext).toContain("(CODEMODE)");
});

test("plugin manifest wires the hook", async () => {
  const h = await Bun.file(join(import.meta.dir, "..", "hooks", "hooks.json")).json();
  expect(h.hooks.SessionStart[0].hooks[0].command).toContain("hooks/session-start.sh");
  expect(h.hooks.PreToolUse[0].hooks[0].command).toContain("hooks/pre-tool-use.sh");
  expect(new RegExp(`^(${h.hooks.PreToolUse[0].matcher})$`).test("Read")).toBe(true);
});
