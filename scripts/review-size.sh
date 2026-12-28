#!/bin/sh
# Review routing by change size (run by the engine, coding/bug-fix `review`
# exec state). Replaces an agent turn that only measured the diff.
#
# Env: REVIEW_BASE   — diff baseline sha (context review_base); empty -> HEAD
#      ROOT_WORKFLOW — stack root; "subagent" -> always single (the parent
#                      reviews the worker's result with its own reviewer)
#
# Exit: 0  single — TRIVIAL change: <=2 files AND <=50 changed lines
#       10 multi  — everything else
#       2  undecidable (not a repo, bad baseline, nothing measured) -> the
#          prompt fallback state, where the agent sizes the change by hand
#
# Untracked files count whole; which of them belong to the change is
# review-change.sh's rule. A binary file counts as over the line cap.

MAX_FILES=2
MAX_LINES=50

[ "$ROOT_WORKFLOW" = "subagent" ] && exit 0

. "$(dirname "$0")/review-change.sh" || exit 2

sha=$(review_sha) || exit 2
cd "$(git rev-parse --show-toplevel)" || exit 2

stats=$(git diff --numstat "$sha" 2>/dev/null) || exit 2

files=0
lines=0
while IFS="$(printf '\t')" read -r added deleted _path; do
    [ -n "$added" ] || continue
    files=$((files + 1))
    if [ "$added" = "-" ]; then
        lines=$((lines + MAX_LINES + 1))
    else
        lines=$((lines + added + deleted))
    fi
done <<EOF
$stats
EOF

untracked=$(review_untracked "$sha") || exit 2
while IFS= read -r f; do
    [ -n "$f" ] || continue
    files=$((files + 1))
    n=$({ wc -l < "$f"; } 2>/dev/null) || n=$((MAX_LINES + 1))
    lines=$((lines + n))
done <<EOF
$untracked
EOF

[ "$files" -eq 0 ] && exit 2
[ "$files" -le "$MAX_FILES" ] && [ "$lines" -le "$MAX_LINES" ] && exit 0
exit 10
