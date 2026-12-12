#!/bin/sh
# SubagentStop: block while the agent owns a running Claude Code background shell.
# On a passing stop, let the agent cap release the slot. Separate commands in hooks.json
# would run in parallel and release the slot even when this gate blocks.
root=$(cd "$(dirname "$0")/.." && pwd -P)
gate="$root/build/subagent-stop-hook.js"
payload=$(cat)
if ! command -v node >/dev/null 2>&1; then
  echo "subagent-stop-gate: node not found — the stop passes" >&2
elif [ ! -f "$gate" ]; then
  echo "subagent-stop-gate: $gate missing (npm run build) — the stop passes" >&2
else
  printf '%s\n' "$payload" | node "$gate"
  [ "$?" -ne 2 ] || exit 2
fi
printf '%s\n' "$payload" | "$root/hooks/agent-cap-gate.sh"
