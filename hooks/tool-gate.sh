#!/bin/sh
# PreToolUse(Bash|Grep), SubagentStart: delegate read decisions to the language tools on PATH.
# The fast paths use shell builtins only. A matching payload probes available tools before starting node.
case $0 in
    */*) root=${0%/*}/.. ;;
    *) root=.. ;;
esac
menu="$root/scripts/language-tools.sh"
if [ ! -r "$menu" ]; then
    echo "tool-gate: language tool menu missing — call passes as is" >&2
    exit 0
fi
. "$menu"

tools=
for row in $language_tools; do
    tool=${row#*:}
    case " $tools " in *" $tool "*) continue ;; esac
    if command -v "$tool" >/dev/null 2>&1; then
        tools="$tools $tool"
    fi
done
[ -n "$tools" ] || exit 0

# Preserve the payload, including newlines, without starting cat. The last line can lack a newline.
payload=
while IFS= read -r line; do
    payload="$payload$line
"
done
payload=$payload$line

matches() {
    case $payload in *SubagentStart* | *'"Grep"'*) return 0 ;; esac
    for row in $language_tools; do
        case $payload in *."${row%%:*}"*) return 0 ;; esac
    done
    for word in grep egrep fgrep rg ack ag; do
        case " $payload " in
            *[!A-Za-z0-9_]"$word"[!A-Za-z0-9_]* | *\\[nrt]"$word"[!A-Za-z0-9_]*) return 0 ;;
        esac
    done
    return 1
}
matches || exit 0

set --
for tool in $tools; do
    if tool_has_gate "$tool"; then
        set -- "$@" "$tool"
    fi
done
[ "$#" -gt 0 ] || exit 0

gate="$root/build/tool-gate-hook.js"
if ! command -v node >/dev/null 2>&1; then
    echo "tool-gate: node not found — call passes as is" >&2
    exit 0
fi
if [ ! -f "$gate" ]; then
    echo "tool-gate: $gate missing (npm run build) — call passes as is" >&2
    exit 0
fi
printf '%s' "$payload" | node "$gate" "$@" || {
    echo "tool-gate: the gate failed — call passes as is" >&2
}
exit 0
