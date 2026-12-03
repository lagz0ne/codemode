#!/usr/bin/env bash
# cm is manual: this hook does nothing unless CM is 1/true/on/yes.
# It does not follow Claude Code's own Code Mode switch, so an installed cm
# changes no session that did not ask for it.
#
# With CM on, the session gets one note: a session with a built-in REPL tool
# (Claude Code's own Code Mode) uses that tool; any other session reads cm intro
# and works through cm repl. hooks/pre-tool-use.sh is the hard half.
cat > /dev/null

truthy() {
  case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
    1 | true | on | yes) return 0 ;;
    *) return 1 ;;
  esac
}
truthy "${CM:-}" || exit 0

if command -v cm > /dev/null 2>&1; then
  cli="The cm CLI is installed."
else
  cli="The cm CLI is not on PATH: stop and tell the user (install: bun install -g github:lagz0ne/codemode)."
fi

msg="cm is switched on for this session (CM). If your tools include REPL (Claude Code's own Code Mode), use it, and do not use cm. If you have no REPL tool: first run cm intro once with Bash and read all of it, then do the work through cm repl and cm poll; Bash (other than cm), Read, Edit, Write, Grep, Glob and MCP tools are denied at the top level. $cli"
printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$msg"
