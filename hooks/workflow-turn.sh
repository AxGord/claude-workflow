#!/bin/sh
# UserPromptSubmit / Stop / StopFailure: record where the conversation's last turn stands
# (`running` | `ended`) in $STATE_DIR/turn-state-<conversation>. The next process's resume pickup
# starts a wake turn only when the last turn did not end (src/session-cli.ts `record-turn`).
root="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
cli="$root/build/session-cli.js"
[ -f "$cli" ] && command -v node >/dev/null 2>&1 || exit 0
exec node "$cli" record-turn "${STATE_DIR:-${WF_STATE_DIR:-$HOME/.claude/workflow-state}}" "$1"
