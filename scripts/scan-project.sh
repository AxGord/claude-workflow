#!/bin/sh
# Project language menu for workflow skill selection (run by the engine,
# entry.yaml scan_project exec state). Facts only — the agent picks from
# the menu per task; nothing here forces a skill load.
#
# CONTRACT: any failure mode must yield empty output and exit 0 — the exec
# state degrades to an empty menu, never blocks routing.
#
# Usage: scan-project.sh [project-dir]
# Output: one line per extension, most files first, e.g.
#   hx: 912 files (gate: apq gate-hook) (apq OK)
#   md: 14 files
# A tool that advertises a read gate gets a gate command before its availability marker.

case $0 in
    */*) script_dir=${0%/*} ;;
    *) script_dir=. ;;
esac
menu="$script_dir/language-tools.sh"
[ -r "$menu" ] || exit 0
. "$menu"

cd -- "${1:-.}" 2>/dev/null || exit 0

# Tracked + untracked-unignored files; quotePath off so non-ASCII names
# arrive verbatim. Non-git dir -> shallow find, skipping dot/vendor dirs.
{ git -c core.quotePath=false ls-files --cached --others --exclude-standard 2>/dev/null ||
  find . -maxdepth 4 -type f -not -path '*/.*' -not -path '*/node_modules/*' 2>/dev/null; } |
awk -F/ '{print $NF}' |
awk -F. '!(NF==2 && $1=="") && NF>1 && $NF ~ /^[A-Za-z][A-Za-z0-9]{0,7}$/ {print tolower($NF)}' |
sort | uniq -c | sort -rn | head -n 15 |
while read -r n ext; do
    extra=""
    for row in $language_tools; do
        [ "${row%%:*}" = "$ext" ] || continue
        tool=${row#*:}
        status=missing
        if command -v "$tool" >/dev/null 2>&1; then
            if tool_has_gate "$tool"; then
                extra=" (gate: $tool gate-hook)"
            fi
            # Keep the existing Haxe parser health probe for skill selection. An inline
            # probe names no file, so it names the language: apq refuses it otherwise.
            if [ "$ext" != hx ] || APQ_QUIET=1 "$tool" probe --lang haxe 'class C{}' </dev/null >/dev/null 2>&1; then
                status=OK
            fi
        fi
        extra="$extra ($tool $status)"
        break
    done
    echo "$ext: $n files$extra"
done
