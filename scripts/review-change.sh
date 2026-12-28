#!/bin/sh
# Which change a review covers. Sourced by review-size.sh (sizes it) and lint-fix-changed.sh
# (autofixes it), so both read one baseline and one untracked rule.
#
# Env: REVIEW_BASE — diff baseline sha (context review_base); empty -> HEAD
#
# With REVIEW_BASE set (a fix round), only the untracked files modified after the baseline commit
# belong to the change — `git stash create` snapshots never hold untracked files, so older ones
# belong to the reviewed round (a clean-tree base must therefore be a fresh commit, not HEAD).

# Prints the baseline commit; fails outside a repo or on a bad baseline.
review_sha() {
    git rev-parse --verify --quiet "${REVIEW_BASE:-HEAD}^{commit}" 2>/dev/null
}

# review_untracked <sha>: prints the change's untracked files, one per line, relative to the cwd
# (call it at the repo's top). A name git quotes (tab, quote, backslash) does not exist as printed
# and is printed as is.
review_untracked() {
    _all=$(git -c core.quotePath=false ls-files --others --exclude-standard 2>/dev/null) || return 2
    _marker=""
    if [ -n "$REVIEW_BASE" ]; then
        _marker=$(mktemp) || return 2
        _ts=$(git log -1 --date=format-local:%Y%m%d%H%M.%S --format=%cd "$1") && touch -t "$_ts" "$_marker" || {
            rm -f "$_marker"
            return 2
        }
    fi
    while IFS= read -r _f; do
        [ -n "$_f" ] || continue
        # "./" keeps a "-name" from parsing as a find option
        [ -z "$_marker" ] || [ ! -e "./$_f" ] || [ -n "$(find "./$_f" -newer "$_marker" 2>/dev/null)" ] || continue
        printf '%s\n' "$_f"
    done <<EOF
$_all
EOF
    [ -z "$_marker" ] || rm -f "$_marker"
}
