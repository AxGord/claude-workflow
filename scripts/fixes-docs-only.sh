#!/bin/sh
# Usage: fixes-docs-only.sh [<worker report> <filed review>] < review
# Exit 0 only when the review's one `FIXES:` list holds nothing but items tagged `[docs]` (tracked prose) or `[report]`
# (the worker's report), printing which: `docs`, `report` or `mixed`. Anything else exits 1: the caller reviews as before.
# The list is every line after a `FIXES:` line of its own (`key=value` fields allowed on it): tagged items, their
# indented continuation lines, blank lines and `LESSONS:` lines, up to a `## Notes` or `## Follow-up lines` heading.
# A list with a `[report]` item counts only once the report file was written after the filed review.
kind=$(awk '
  { sub(/\r$/, "") }
  /^(VERDICT +)?FIXES:?([[:space:]]+[a-z_]+=[^[:space:]]+)*[[:space:]]*$/ { if (list) bad = 1; list = 1; next }
  !list || /^[[:space:]]*$/ || /^LESSONS:/ { next }
  /^#+[[:space:]]+(Notes|Follow-up lines)/ { exit }
  /^[[:space:]]*([0-9]+[.)]|[-*])[[:space:]]/ {
    if ($0 ~ /^[[:space:]]*([0-9]+[.)]|[-*])[[:space:]]+\[docs\][[:space:]]/) { items++; docs++ }
    else if ($0 ~ /^[[:space:]]*([0-9]+[.)]|[-*])[[:space:]]+\[report\][[:space:]]/) { items++; report++ }
    else bad = 1
    next
  }
  /^[[:space:]]/ && items { next }
  { bad = 1 }
  END {
    if (!items || bad) exit 1
    print (!report ? "docs" : docs ? "mixed" : "report")
  }
') || exit 1
if [ "$kind" != docs ]; then
  [ -f "${1:-}" ] && [ -f "${2:-}" ] && [ "$1" -nt "$2" ] || exit 1
fi
printf '%s\n' "$kind"
