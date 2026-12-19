#!/bin/sh
# StopFailure records linked subagent limits, even when main is idle.
root="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
cli="$root/build/session-cli.js"
[ -f "$cli" ] && command -v node >/dev/null 2>&1 || exit 0
exec node "$cli" record-claude-limit "${STATE_DIR:-${WF_STATE_DIR:-$HOME/.claude/workflow-state}}"
