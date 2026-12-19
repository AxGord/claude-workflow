#!/bin/sh
# Use as a Claude statusLine command, optionally followed by the existing renderer and its arguments.
input=$(cat)
root=$(cd "$(dirname "$0")/.." && pwd) || exit 1
cli="$root/build/session-cli.js"
if [ -f "$cli" ] && command -v node >/dev/null 2>&1; then
  printf '%s\n' "$input" | node "$cli" record-claude-statusline "${STATE_DIR:-${WF_STATE_DIR:-$HOME/.claude/workflow-state}}" >/dev/null || :
fi
if [ "$#" -gt 0 ]; then
  printf '%s\n' "$input" | "$@"
fi
