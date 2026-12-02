#!/usr/bin/env bash
# codemode activation follows Claude Code's own Code Mode switch.
#
# On:  CODEMODE is 1/true/on/yes, or CODEMODE is unset and
#      CLAUDE_CODE_EXPERIMENTAL_CODE_MODE is 1/true/on/yes.
# Off: anything else (CODEMODE=0 turns it off even when the Code Mode switch is on).
#
# When on, the session gets one note: a session with the built-in REPL tool uses it;
# a session without it (Claude Code refused its Code Mode) uses codemode instead.
# Claude Code refuses its Code Mode, for example, in claude -p when the switch is not
# in --settings, with a tool list that leaves REPL out, or with a provider it does not cover.
cat > /dev/null

truthy() {
  case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
    1 | true | on | yes) return 0 ;;
    *) return 1 ;;
  esac
}

if [ -n "${CODEMODE+x}" ]; then
  truthy "$CODEMODE" || exit 0
  src="CODEMODE"
else
  truthy "${CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:-}" || exit 0
  src="CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"
fi

if command -v codemode > /dev/null 2>&1; then
  cli="The codemode CLI is installed."
else
  cli="The codemode CLI is not on PATH: install it once as the codemode skill says; if that fails, tell the user."
fi

msg="Code Mode is switched on for this session ($src). If your tools include REPL, that is Claude Code's own Code Mode: use it, and do not use codemode. If you have no REPL tool, Claude Code refused its Code Mode here, so codemode stands in: load the codemode skill and do the work through codemode repl and codemode poll; Bash (other than codemode), Read, Edit, Write, Grep, Glob and MCP tools are denied at the top level, as in Code Mode. $cli"
printf '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"%s"}}\n' "$msg"
