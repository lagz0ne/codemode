import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hook = join(import.meta.dir, "..", "hooks", "pre-tool-use.sh");
const runtime = mkdtempSync(join(tmpdir(), "cm-hook-"));
afterAll(() => rmSync(runtime, { recursive: true, force: true }));

function call(input: Record<string, unknown>, env: Record<string, string> = { CM: "1" }) {
  const r = Bun.spawnSync(["bash", hook], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", XDG_RUNTIME_DIR: runtime, ...env },
    stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "PreToolUse", ...input })),
  });
  const out = r.stdout.toString().trim();
  return out ? JSON.parse(out).hookSpecificOutput.permissionDecision : "allow";
}

test("CM on, no REPL: core tools denied, cm allowed, others untouched", () => {
  const s = { session_id: "s1", tool_use_id: "toolu_01" };
  expect(call({ ...s, tool_name: "Read", tool_input: { file_path: "/x" } })).toBe("deny");
  expect(call({ ...s, tool_name: "Grep", tool_input: {} })).toBe("deny");
  expect(call({ ...s, tool_name: "mcp__mail__send", tool_input: {} })).toBe("deny");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: "git log -3" } })).toBe("deny");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: "cd /r && CM_SESSION=a cm repl <<'JS'\n1\nJS" } })).toBe("allow");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: "cm intro" } })).toBe("allow");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: "/home/u/.local/bin/cm poll --max 5000" } })).toBe("allow");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: "cmx" } })).toBe("deny");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: "cmx repl" } })).toBe("deny");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: 'git commit -m "cm"' } })).toBe("deny");
  expect(call({ ...s, tool_name: "Bash", tool_input: { command: "cat .cm/rules.json" } })).toBe("deny");
  expect(call({ ...s, tool_name: "WebFetch", tool_input: {} })).toBe("allow");
});

test("CM on, no REPL: Read of an image or a PDF passes (a CLI cannot show it)", () => {
  const s = { session_id: "s5", tool_use_id: "toolu_01", tool_name: "Read" };
  expect(call({ ...s, tool_input: { file_path: "/tmp/shot.png" } })).toBe("allow");
  expect(call({ ...s, tool_input: { file_path: "/tmp/Shot.JPEG" } })).toBe("allow");
  expect(call({ ...s, tool_input: { file_path: "/tmp/spec.pdf" } })).toBe("allow");
  expect(call({ ...s, tool_input: { file_path: "/tmp/png.ts" } })).toBe("deny");
  expect(call({ ...s, tool_input: {} })).toBe("deny");
});

test("manual: without CM everything is allowed, also when Claude Code's Code Mode switch is on", () => {
  const i = { session_id: "s2", tool_use_id: "toolu_01", tool_name: "Read", tool_input: {} };
  expect(call(i, {})).toBe("allow");
  expect(call(i, { CM: "0" })).toBe("allow");
  expect(call(i, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" })).toBe("allow");
  expect(call(i, { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1", CM: "0" })).toBe("allow");
});

test("built-in Code Mode: inner calls pass, and after REPL the hook stands down", () => {
  expect(call({ session_id: "s3", tool_use_id: "toolu_cc_abc", tool_name: "Bash", tool_input: { command: "ls" } })).toBe("allow");
  expect(call({ session_id: "s3", tool_use_id: "toolu_01", tool_name: "REPL", tool_input: {} })).toBe("allow");
  expect(call({ session_id: "s3", tool_use_id: "toolu_02", tool_name: "Read", tool_input: {} })).toBe("allow");
  expect(call({ session_id: "s4", tool_use_id: "toolu_02", tool_name: "Read", tool_input: {} })).toBe("deny");
});
