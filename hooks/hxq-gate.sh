#!/bin/sh
# PreToolUse(Bash|Grep), SubagentStart: in a project whose language menu marks hx as `hxq OK`, refuse a
# grep / sed / cat / head / tail over a parseable .hx (and a grep over a project JSON document) and name
# the hxq command that answers it; tell a starting sub-agent that .hx is read through hxq. It only
# decides, never rewrites the call. Fast path, no node: no `hxq` on PATH, or a payload that is not a
# SubagentStart, a Grep call, or .hx or a grep-family word anywhere in the JSON payload → exit at once.
# Never breaks the call: no node / no build / a failing gate → the call passes as it is with one line on stderr.
command -v hxq >/dev/null 2>&1 || exit 0
p=$(cat)
case $p in
  *SubagentStart* | *'"tool_name":"Grep"'* | *.hx* | *grep* | *[!A-Za-z0-9_./-]rg[!A-Za-z0-9_]* | *[!A-Za-z0-9_./-]ag[!A-Za-z0-9_]* | *[!A-Za-z0-9_./-]ack[!A-Za-z0-9_]* | *'\n'rg[!A-Za-z0-9_]* | *'\n'ag[!A-Za-z0-9_]* | *'\n'ack[!A-Za-z0-9_]*) ;;
  *) exit 0 ;;
esac
root=$(cd "$(dirname "$0")/.." && pwd -P)
gate="$root/build/hxq-gate-hook.js"
if ! command -v node >/dev/null 2>&1; then
  echo "hxq-gate: node not found — call passes as is" >&2
  exit 0
fi
if [ ! -f "$gate" ]; then
  echo "hxq-gate: $gate missing (npm run build) — call passes as is" >&2
  exit 0
fi
out=$(printf '%s' "$p" | node "$gate") || {
  echo "hxq-gate: the gate failed — call passes as is" >&2
  exit 0
}
[ -z "$out" ] || printf '%s\n' "$out"
exit 0
