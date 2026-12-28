#!/bin/sh
# Linter autofixes on the change about to be reviewed (run by the engine, coding/bug-fix
# `lint_fix*` exec states): `apq lint --fix --changed-since <baseline>` over the changed and
# untracked .hx files, with the project's compiler oracle. The baseline and the untracked rule
# are review-change.sh's. Files of another repo, symlinks, vendored trees and files with no lint
# config above them are left alone.
#
# Arg: probe   — exit 10 when there is something to fix, exit 0 (printing nothing) when not. The
#                workflow takes a pool lease for `run` only on 10.
#      run     — snapshot the files, run apq, print ONE line about what happened; a failing apq
#                (any exit but 0 and 3, its "findings remain") gets the files put back. Exit 0.
#      restore — after `run` was killed (its time limit, a signal): put the snapshot back and
#                print ONE line. A separate step because the engine starts it only once the
#                killed process group is gone, so nothing can still be writing. Exit 0.
# Env: REVIEW_BASE, ROOT_WORKFLOW ("subagent": skipped, the parent reviews) as review-size.sh;
#      WF_SESSION_ID names the snapshot, under the worktree's git dir;
#      WF_THREADS (the lease) becomes APQ_ORACLE_PARALLEL unless the caller set one.
#
# apq writes each file by rename, so a killed run leaves no half-written file — but it can leave
# fixes the oracle had not verified yet, which is why the snapshot is restored whole.

mode=$1
[ "$ROOT_WORKFLOW" = "subagent" ] && exit 0
. "$(dirname "$0")/review-change.sh" || exit 0

top=$(git rev-parse --show-toplevel 2>/dev/null) && cd "$top" || exit 0
gitdir=$(git rev-parse --absolute-git-dir) || exit 0
snap="$gitdir/wf-lint-fix/${WF_SESSION_ID:-manual}"
set -f

# The one line stored as `lint_fix_note` (no newline: it is quoted inside prompts).
note() {
    printf 'lint autofix %s' "$1"
}

untracked_hx() {
    git -c core.quotePath=false ls-files --others --exclude-standard -- '*.hx' 2>/dev/null
}

# The .hx files apq created since the snapshot (no earlier untracked list names them).
created() {
    untracked_hx | grep -v -x -F -f "$snap/untracked"
}

# Puts back every file the run changed; fails when there is no complete snapshot, and sets
# `unrestored` to the number of files it could not write.
restore() {
    [ -f "$snap/ready" ] || return 1
    unrestored=0
    i=0
    while IFS= read -r f; do
        i=$((i + 1))
        rm -f "./$f.apq-tmp"
        cmp -s "$snap/files/$i" "./$f" || cp -p "$snap/files/$i" "./$f" || unrestored=$((unrestored + 1))
    done <"$snap/list"
}

# What the restored tree still holds that the run did not: said on the same line, never deleted
# (another session may have written it).
leftovers() {
    [ "$unrestored" = 0 ] || printf '; %s file(s) could NOT be restored, copies in %s' "$unrestored" "$snap"
    new=$(created | head -n 3 | tr '\n' ' ')
    [ -z "$new" ] || printf '; new since the run started, check them: %s' "${new% }"
}

# A snapshot whose files could not be put back is the only copy: keep it.
drop_snapshot() {
    [ "$unrestored" != 0 ] || rm -rf "$snap"
}

if [ "$mode" = "restore" ]; then
    if restore; then
        note "did NOT run: cut by its time limit or killed; files are as before it$(leftovers)"
        drop_snapshot
    else
        note "did NOT run: the step was cut or killed before apq started"
    fi
    exit 0
fi

command -v apq >/dev/null 2>&1 || exit 0

has_lint_config() {
    d=$(dirname "$top/$1")
    while :; do
        [ -f "$d/apq.json" ] || [ -f "$d/apqlint.json" ] && return 0
        parent=$(dirname "$d")
        [ "$parent" != "$d" ] || return 1
        d=$parent
    done
}

sha=$(review_sha) || exit 0
# A leftover of this session's interrupted `run` (the server went away): put it back before the
# files are read. A probe starts a new visit, where an old snapshot is stale.
if [ "$mode" = "probe" ]; then
    rm -rf "$snap"
elif restore; then
    drop_snapshot
fi

tracked=$(git -c core.quotePath=false diff --name-only --no-renames --diff-filter=d "$sha" -- 2>/dev/null) || exit 0
new=$(review_untracked "$sha") || exit 0
set --
while IFS= read -r f; do
    case "$f" in
        *[\*\?\[]*) continue ;; # apq would read the name as a glob
        *.hx) ;;
        *) continue ;;
    esac
    case "/$f" in
        */node_modules/* | */vendor/* | */third_party/* | */.haxelib/*) continue ;;
    esac
    [ -f "./$f" ] && [ ! -L "./$f" ] && has_lint_config "$f" || continue
    set -- "$@" "$f"
done <<EOF
$tracked
$new
EOF
[ $# -gt 0 ] || exit 0

if [ "$mode" = "probe" ]; then
    apq lint --help 2>/dev/null | grep -q -- '--changed-since' || exit 0
    exit 10
fi

if [ -n "$WF_THREADS" ] && [ -z "$APQ_ORACLE_PARALLEL" ]; then
    APQ_ORACLE_PARALLEL=$WF_THREADS
    export APQ_ORACLE_PARALLEL
fi

rm -rf "$snap"
mkdir -p "$snap/files" || {
    note "did NOT run: no snapshot could be written under $gitdir"
    exit 0
}
i=0
for f; do
    i=$((i + 1))
    cp -p "./$f" "$snap/files/$i" || {
        note "did NOT run: $f could not be copied to the snapshot"
        rm -rf "$snap"
        exit 0
    }
    printf '%s\n' "$f" >>"$snap/list"
done
untracked_hx >"$snap/untracked"
: >"$snap/ready"

# "./" keeps a "-name" from parsing as an option
n=$#
for f; do
    set -- "$@" "./$f"
done
shift "$n"

APQ_QUIET=1 apq lint "$@" --fix --changed-since "$sha" >"$snap/log" 2>&1
rc=$?

# Exit 3 is apq's "fixes applied, findings remain on the lines the run changed": not a failure.
if [ "$rc" != 0 ] && [ "$rc" != 3 ]; then
    why=$(grep -v '^[[:space:]]*$' "$snap/log" | tail -n 1 | cut -c 1-200)
    restore
    note "did NOT run: apq lint --fix failed (exit $rc: $why); files are as before it$(leftovers)"
    drop_snapshot
    exit 0
fi

fixed=0
i=0
while IFS= read -r f; do
    i=$((i + 1))
    cmp -s "$snap/files/$i" "./$f" || fixed=$((fixed + 1))
done <"$snap/list"
added=$(created | grep -c .)
extra=""
[ "$added" = 0 ] || extra=", created $added"
# Exit 0 is not "everything fixable was fixed": apq skips a file it cannot rewrite (not in
# canonical form) and runs no oracle-backed fix against a build that already failed.
skipped=$(sed -n 's/.*, \([0-9][0-9]*\) file(s) skipped.*/\1/p' "$snap/log" | tail -n 1)
[ -z "$skipped" ] || extra="$extra; apq skipped $skipped file(s), fixing nothing in them"
! grep -q 'does not typecheck before any edit' "$snap/log" ||
    extra="$extra; a build did not typecheck before the fixes, so its oracle-backed ones did not run"
if [ "$rc" = 3 ]; then
    left=$(sed -n 's/^apq lint --fix: \([0-9][0-9]*\) finding(s) on lines this run changed.*/\1/p' "$snap/log" | tail -n 1)
    extra="$extra; ${left:-some} finding(s) remain on lines the run changed"
fi
note "ran before this review: rewrote $fixed of $n changed .hx file(s)$extra"
rm -rf "$snap"
exit 0
