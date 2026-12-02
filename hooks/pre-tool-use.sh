#!/usr/bin/env bash
# codemode, the hard half of activation: while the Code Mode switch is on and this
# session has no built-in REPL, the tools that Code Mode puts inside its REPL (Bash,
# Read, Edit, Write, Grep, Glob, NotebookEdit, MCP tools) are denied at the top level,
# with a pointer to codemode repl. That is what Claude Code's own Code Mode does: those
# tools leave the top level and are reached from inside the REPL.
#
# Read of an image or a PDF is let through: the built-in Read shows those to the model,
# and a CLI cannot (codemode's Read() stand-in says so and points here).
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
if [ -n "${CODEMODE+x}" ]; then
  truthy "$CODEMODE" || exit 0
else
  truthy "${CLAUDE_CODE_EXPERIMENTAL_CODE_MODE:-}" || exit 0
fi

JQ="$(command -v jq || true)"
[ -n "$JQ" ] || JQ="$HOME/.codemode/bin/jq"
[ -x "$JQ" ] || exit 0

field() { printf '%s' "$input" | "$JQ" -r "$1 // \"\"" 2> /dev/null; }
tool="$(field .tool_name)"
sid="$(field .session_id | tr -cd '[:alnum:]-')"
id="$(field .tool_use_id)"
[ -n "$tool" ] || exit 0

state="${XDG_RUNTIME_DIR:-/tmp}/codemode-hook"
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
    printf '%s' "$cmd" | grep -Eq '(^|[^[:alnum:]_-])codemode([^[:alnum:]_-]|$)' && exit 0
    ;;
  Read)
    fp="$(field .tool_input.file_path | tr '[:upper:]' '[:lower:]')"
    case "$fp" in *.png | *.jpg | *.jpeg | *.gif | *.webp | *.bmp | *.pdf) exit 0 ;; esac
    ;;
  Edit | MultiEdit | Write | Grep | Glob | NotebookEdit | mcp__*) ;;
  *) exit 0 ;;
esac

reason="Code Mode is on for this session, and Claude Code refused its own Code Mode here, so codemode stands in: $tool is not a top-level tool now. Do this inside a codemode repl script (load the codemode skill; \$, file, edit, write and tools.mcp__* cover it; to look at an image or a PDF, Read is allowed). CODEMODE=0 turns codemode off."
"$JQ" -n --arg r "$reason" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $r}}'
