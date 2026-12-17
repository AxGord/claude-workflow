#!/bin/sh
# Codex PreToolUse (`wf-codex` sets it in Codex's `hooks.PreToolUse`, never in Claude Code's hooks.json):
# a Codex worker's Bash and apply_patch calls meet the gates a Claude worker's Bash / Write / Edit calls
# meet (pool, read-only, tool read, trust-write, knowledge-write, queue-write), through
# build/codex-gate-hook.js. Never breaks the call: no node / no build / a failing gate → the call passes
# as it is with one line on stderr.
p=$(cat)
case $p in
  *'"tool_name":"Bash"'*|*'"tool_name":"apply_patch"'*|*'"tool_name": "Bash"'*|*'"tool_name": "apply_patch"'*) ;;
  *) exit 0 ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd -P)
gate="$root/build/codex-gate-hook.js"
if ! command -v node >/dev/null 2>&1; then
  echo "codex-gate: node not found — call passes as is" >&2
  exit 0
fi
if [ ! -f "$gate" ]; then
  echo "codex-gate: $gate missing (npm run build) — call passes as is" >&2
  exit 0
fi
out=$(printf '%s' "$p" | node "$gate") || {
  echo "codex-gate: the gate failed — call passes as is" >&2
  exit 0
}
[ -z "$out" ] || printf '%s\n' "$out"
exit 0
