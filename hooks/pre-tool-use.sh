#!/usr/bin/env bash
# cm, the hard half of activation. It does nothing unless CM is 1/true/on/yes.
# With CM on, and no built-in REPL in this session, the tools that Claude Code's
# Code Mode puts inside its REPL (Bash, Read, Edit, Write, Grep, Glob, NotebookEdit,
# MCP tools) are denied at the top level, with a pointer to cm repl. A Bash call
# that runs a cm command is let through.
#
# Read of an image or a PDF is let through: the built-in Read shows those to the model,
# and a CLI cannot (cm's Read() stand-in says so and points here).
#
# Stands down for the whole session once it sees REPL or Poll (the built-in Code Mode
# is on), and always for the built-in REPL's own inner calls (tool_use_id toolu_cc_...).
# Fails open: no jq, or input it cannot read, means allow.
input="$(cat)"

truthy() {
  case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
    1 | true | on | yes) return 0 ;;
    *) return 1 ;;
  esac
}
truthy "${CM:-}" || exit 0

JQ="$(command -v jq || true)"
[ -n "$JQ" ] || JQ="$HOME/.cm/bin/jq"
[ -x "$JQ" ] || exit 0

field() { printf '%s' "$input" | "$JQ" -r "$1 // \"\"" 2> /dev/null; }
tool="$(field .tool_name)"
sid="$(field .session_id | tr -cd '[:alnum:]-')"
id="$(field .tool_use_id)"
[ -n "$tool" ] || exit 0

state="${XDG_RUNTIME_DIR:-/tmp}/cm-hook"
case "$tool" in
  REPL | Poll)
    mkdir -p "$state" && [ -n "$sid" ] && touch "$state/$sid.builtin"
    exit 0
    ;;
esac
[ -n "$sid" ] && [ -e "$state/$sid.builtin" ] && exit 0
case "$id" in toolu_cc_*) exit 0 ;; esac

case "$tool" in
  Bash)
    cmd="$(field .tool_input.command)"
    # cm as a command with one of its subcommands; "cm" inside another word, a path or a message does not count.
    printf '%s' "$cmd" | grep -Eq '(^|[[:space:];&|(/])cm[[:space:]]+(repl|poll|intro|api|status|abort|kill|stop|tools|install-skill|help|--help|-h|--version)([[:space:]]|$)' && exit 0
    ;;
  Read)
    fp="$(field .tool_input.file_path | tr '[:upper:]' '[:lower:]')"
    case "$fp" in *.png | *.jpg | *.jpeg | *.gif | *.webp | *.bmp | *.pdf) exit 0 ;; esac
    ;;
  Edit | MultiEdit | Write | Grep | Glob | NotebookEdit | mcp__*) ;;
  *) exit 0 ;;
esac

reason="cm is on for this session (CM=1): $tool is not a top-level tool now. Do this inside a cm repl script (run cm intro once if you have not read it; \$, file, edit, write and tools.mcp__* cover it; to look at an image or a PDF, Read is allowed). The user turns cm off by starting the session without CM=1."
"$JQ" -n --arg r "$reason" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $r}}'
