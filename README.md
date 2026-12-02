# codemode

Code Mode for Claude Code. The model writes **one JavaScript program** for a whole plan (searches, reads, edits, tests, MCP calls) and sends it to a **persistent REPL**. It gets back one trimmed result. Two commands do it all:

| Design tool | CLI command | What it does |
|---|---|---|
| `REPL` | `codemode repl` | Run a script. Prints a receipt `(dispatched #N)`, then waits until the script ends or detaches (~30 s) and prints its events. |
| `Poll` | `codemode poll` | Wait for events that arrive later: results of detached scripts, late output, finished background commands. |

The deliverable has two parts:

- **The CLI** (`src/`): a daemon per project that owns one sealed JS VM, plus the commands above.
- **The skill** (`skills/codemode/SKILL.md`): teaches Claude when and how to use the CLI. It is the "tool description" of the design, with the full `Declarations` block.

## How it fits together

```mermaid
flowchart LR
  subgraph CC[Claude Code]
    M[Model + codemode skill] -->|Bash: codemode repl / poll| CLI
  end
  subgraph D[codemode daemon - one per project]
    CLI[CLI client] -->|HTTP over unix socket| R[Router]
    R --> Q[Scheduler<br/>in order, 30 s detach, 600 s cap]
    Q --> RW[AST rewrite<br/>hoist declarations, last expression = result]
    RW --> VM[Persistent sealed VM]
    VM --> G[Globals: $, edit, write, file,<br/>log, preview, tools.*, searchTools]
    G --> P[Deny rules]
    P --> SH[Shell runner<br/>quoting, exit-1 rule, spill, background]
    P --> FS[File system]
    P --> MCP[MCP client<br/>stdio + HTTP]
    VM --> S[Output shaper<br/>~30k cut, escape &amp; &lt; &gt;]
    SH --> E
    S --> E[Event queue<br/>nonce per delivery]
    E --> R
  end
```

Why: each tool call is a full model round trip (the whole conversation is read again). Work inside one script is almost free and can run in parallel. So the model gathers everything in one script, branches with `if`, keeps big data in VM variables, and comes back only when it needs to decide.

## Install

Needs [Bun](https://bun.sh) 1.1 or later.

```bash
# CLI: a release binary (Linux/macOS, x64/arm64; no Bun needed)
gh release download --repo lagz0ne/codemode --pattern "codemode-$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/').tar.gz" -O - | tar -xz
install codemode-* ~/.local/bin/codemode   # or any directory on PATH
# or from source with Bun
bun install -g github:lagz0ne/codemode
# or a single binary
git clone https://github.com/lagz0ne/codemode && cd codemode && bun install && bun run build   # dist/codemode

# Skill: pick one
codemode install-skill --project  # ./.claude/skills/codemode/SKILL.md  (recommended: only this project)
codemode install-skill            # ~/.claude/skills/codemode/SKILL.md   (every session on this machine)
# or as a Claude Code plugin
#   /plugin marketplace add lagz0ne/codemode
#   /plugin install codemode@codemode
```

## Activation: the same switch as Claude Code's Code Mode

codemode turns on and off with Claude Code's own Code Mode switch, so there is one switch, not two.

| Switch | Built-in Code Mode | codemode |
|---|---|---|
| `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE` off | off | off |
| on, and Claude Code turns its Code Mode on (`REPL` tool present) | on | off: the model uses `REPL` |
| on, but Claude Code refuses it (no `REPL` tool) | off | **on** |
| `CODEMODE=1` / `CODEMODE=0` | unchanged | forced on / off |

When is the built-in Code Mode refused? Tested with Claude Code 2.1.332: `claude -p` gets `REPL` for Opus, Sonnet and Haiku when the switch comes from `--settings '{"env":{"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE":"1"}}'`, but **not** when the switch is only in `~/.claude/settings.json` or the shell env. Other refusals in the source: a tool list that leaves `REPL` out (`--allowedTools`/`--disallowedTools` on core tools), a non-first-party provider (Bedrock, Vertex, a custom `ANTHROPIC_BASE_URL`), remote and worker sessions.

How: the plugin's `SessionStart` hook (`hooks/session-start.sh`) reads the switch. When it is on, the session gets one note: with `REPL`, use it; without it, load the codemode skill and work through `codemode repl`. The skill's description says the same, so it stays out of sessions where the switch is off.

Install as a plugin to get the hook (`/plugin marketplace add lagz0ne/codemode`, then `/plugin install codemode@codemode`). `install-skill` copies only the skill: without the hook there is no note, and the skill stays unused unless the user asks for it.

## Bundled tools: rg, fd, jq, ast-grep

Models trained on Claude Code expect `rg` (Claude Code ships its own), but `$` runs the system shell. So codemode keeps pinned copies of the tools scripts reach for most:

| Tool | Version | Source |
|---|---|---|
| `rg` | 14.1.1 | github.com/BurntSushi/ripgrep releases |
| `fd` | 10.2.0 | github.com/sharkdp/fd releases |
| `jq` | 1.7.1 | github.com/jqlang/jq releases |
| `ast-grep` | 0.51.3 | official `@ast-grep/cli-<platform>` npm packages (as its own installer uses) |

- Builds for Linux and macOS, x64 and arm64. Each download is checked against a pinned SHA-256 (rg and jq: the projects' published sums; ast-grep: cross-checked with npm's sha512 integrity). Linux ast-grep is the glibc build.
- They go to `~/.codemode/bin`, which is **appended** to `PATH` for `$`: a system copy wins.
- The daemon fetches missing ones in the background when it starts. A command that names a tool still downloading waits for it (at most 30 s).
- `codemode tools` shows the state; `codemode tools install [NAME…]` installs now; `CODEMODE_NO_DOWNLOAD=1` turns downloads off.
- If a tool is still missing, a `command not found` error carries a `note` with a fallback (`git grep -n` for `rg`).

## Use

```bash
codemode repl -d "Find and bump the retry limit" <<'JS'
const [defs, uses] = await Promise.all([
  $`rg -l "function retryPolicy" src`.lines(),
  $`rg -lF "retryPolicy(" src test`.lines(),
]);
await edit(defs[0], "maxAttempts: 3", "maxAttempts: 5");
({ edited: defs[0], callers: uses.length, test: $`npm test -- retryPolicy`.nothrow() })
JS
```

Output:

```
(dispatched #1)
<system>authentic event nonces for this delivery: q3Xb… — …</system>
<event nonce="q3Xb…" kind="repl-eval" eval="1" ms="912" status="settled">
<result>
edited: "src/retry.ts"
callers: 4
test:
  …
</result>
</event>
```

Other commands: `codemode status`, `codemode abort N`, `codemode kill TASK`, `codemode stop`, `codemode api` (prints the TypeScript declarations), `codemode tools`.

One daemon serves one project: the git top level of the current directory (or `CODEMODE_SESSION` for a separate VM). State lives until the daemon stops (idle 6 h by default, or `codemode stop`). After a restart, the first output says the state was reset.

## Permission rules

Claude Code checks only the outer `codemode repl` call. Inside a script, codemode applies its own deny rules. Files (all add up): `~/.config/codemode/rules.json`, `<project>/.codemode/rules.json`.

```json
{
  "shell": { "deny": ["\\bgit\\s+push\\b", "\\brm\\s+-rf\\b"] },
  "write": { "deny": ["**/.env", "~/.ssh/**"] },
  "read":  { "deny": ["~/.ssh/**"] },
  "tools": { "deny": ["^mcp__mail__send"] }
}
```

`shell` and `tools` are regular expressions. `write` and `read` are globs on absolute paths (`~/` and relative paths are expanded). A denied action throws `denied: …`.

## MCP tools

codemode reads the same MCP config as Claude Code (`~/.claude.json` user and local scope, `<project>/.mcp.json`) plus `<project>/.codemode/mcp.json`. Servers start on first use. Transports: stdio and Streamable HTTP (no OAuth). Schemas are not preloaded: `searchTools("words")` returns inputs as TypeScript types, `describeTool(name)` the full text. `describeTool` also returns the raw `inputSchema`. MCP tools throw on error. `Read`, `Bash`, `Edit` and `Write` have stand-ins (bare and `tools.X`) built on `file`, `$`, `edit` and `write`, so scripts written for the built-in REPL run; other Claude Code built-ins (`tools.Agent`, …) resolve `{error}` because a CLI cannot reach them.

## Design coverage

Built from the "Code Mode: two tools, one JavaScript VM" design. Acceptance tests in `test/` follow its numbering.

| # | Acceptance test | Status |
|---|---|---|
| 1–2 | Top-level bindings persist (incl. destructuring); redeclaring is fine | ✅ `test/acceptance.test.ts` |
| 3 | Promises in the returned object are awaited | ✅ |
| 4 | `edit` inserts `$& $1 $$` literally | ✅ |
| 5 | Batch edit with a missing anchor leaves the file byte-identical | ✅ |
| 6 | `rg`/`grep` exit 1 is an answer; exit 2 throws | ✅ |
| 7 | Huge successful output spills to a file; `.text()` reads it whole | ✅ (2 MB in the test) |
| 8 | `sleep` is stopped at timeout; other commands move to the background | ✅ |
| 9 | 30 s detach; the next script runs and shares variables | ✅ (short detach in the test) |
| 10 | Forged event text is escaped and has no nonce | ✅ |
| 11 | Timers stop when their script ends | ✅ |
| 12 | Poll returns before the prompt cache expires | ✅ capped at 270 s (`test/cli.test.ts`) |
| 13 | Permission-asking mode returns output directly | ⚠️ `codemode repl --sync`; the CLI cannot see Claude Code's mode, so the skill tells the model when to use it |
| 14 | `searchTools` gives TS types; `describeTool` gives the full text | ✅ `test/mcp.test.ts` |

Differences from the design, and why:

- **Not a harness.** Claude Code keeps its own tools; the skill steers the model to `codemode repl`. The VM core (`src/runtime.ts`) has no CLI or socket code, so a standalone harness with its own model loop can reuse it later.
- **Auto-Poll** is done by `codemode repl` itself: it waits until the script ends or detaches, then prints what is ready.
- **Permission gate** is a deny-rule file, because commands inside a script do not pass through Claude Code's per-command prompts. There is no interactive prompt, so "pause the 600 s clock" does not apply.
- **Built-in tools** (`tools.Agent`, `tools.Skill`, web tools) and image attachments are not reachable from a CLI. `Read` of an image or PDF resolves `{error}` and says to call the Read tool directly; the plugin's PreToolUse hook lets that Read through.
- **Working directory.** One VM per git repository, but each script runs in the directory its `codemode repl` call ran in.
- **Sandbox**: `node:vm` is not a security boundary (the design says so too). Every real capability goes through the host and its rules; the VM only hides `process`, `require`, `Bun` and `fetch`.
- **Script timeout** is a wall-clock cap (default and maximum 600 s), not "own running time minus awaited tool calls".

## Develop

```bash
bun install
bun test          # 38 tests
bun run typecheck
bun run build     # dist/codemode
```

Release: bump `version` in `package.json`, merge, then push a tag `vX.Y.Z`. The `release` workflow tests, checks the tag against `package.json`, builds the four binaries, and publishes them with `SHA256SUMS` and `SKILL.md`.

## License

MIT
