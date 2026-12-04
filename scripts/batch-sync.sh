#!/bin/sh
# A task branch rebased onto the integration branch, then built (run by the engine: batch-task `sync` and `sync_rebuild`
# before the review, `project_land` in linear mode when the branch no longer sits on it). The current directory is the
# repo's main checkout: its HEAD is the commit the branch is rebased onto, the commit the land moves. A caller rebasing
# outside the land holds the repo's land lock: a land moves HEAD before its land_test and may take it back.
#
# Args: <branch> <worktree> <queue file> [--no-build | --build-only] — <worktree> has <branch> checked out; the queue's
#       header keys `merge_driver:` and `sync_build:` are read with the `wf-queue` beside this script.
#       merge_driver `<name>=<command>`: the rebase runs with `-c merge.<name>.driver=<command>` (the repo's
#       .gitattributes names its paths `merge=<name>`). sync_build: a command run in <worktree> whenever the branch's tip
#       is not the commit `$SYNC_BUILT` names (the last tip it passed on), so a red or interrupted build is never skipped.
#       `--no-build` only rebases; `--build-only` only builds.
# Stdout: the report; with a build its last line is `built <sha>` (green now or already green on that tip) or
#       `no sync_build`.
# Exit: 0 the branch sits on HEAD (and is built); 7 a conflict, the rebase left STOPPED in <worktree> (not aborted) for
#       the worker, or one still in progress there; 8 the build failed; 1 the rebase failed otherwise (taken back) or
#       the worktree is not clean; 2 usage, a missing worktree, an unreadable queue.

usage() { echo "usage: batch-sync.sh <branch> <worktree> <queue file> [--no-build | --build-only]"; exit 2; }
[ $# -ge 3 ] || usage
branch=$1 wt=$2 queue=$3 mode=${4:-}
case "$mode" in ''|--no-build|--build-only) ;; *) usage;; esac
q="$(dirname "$0")/wf-queue"
[ -d "$wt" ] || { echo "sync refused: the worktree $wt is missing"; exit 2; }

stopped() {
  for d in rebase-merge rebase-apply; do
    [ -d "$(git -C "$wt" rev-parse --path-format=absolute --git-path "$d")" ] && return 0
  done
  return 1
}
conflicts() { git -C "$wt" diff --name-only --diff-filter=U | sed 's/^/  conflict: /'; }

if stopped; then
  echo "SYNC CONFLICT: a rebase of $branch is still in progress in $wt — finish it (git add, git rebase --continue) or abort it:"
  conflicts
  exit 7
fi

rebase() {
  onto=$(git rev-parse HEAD) || exit 2
  short=$(git rev-parse --short HEAD)
  at=$(git symbolic-ref -q --short HEAD || echo HEAD)
  if git merge-base --is-ancestor "$onto" "$branch"; then
    echo "sync: $branch is on $at $short"
    return 0
  fi
  dirty=$(git -C "$wt" status --porcelain)
  [ -z "$dirty" ] || { echo "sync refused: the worktree $wt is not clean"; echo "$dirty" | head -10; exit 1; }
  drv=$("$q" "$queue" --header merge_driver) || exit 2
  base=$(git merge-base "$onto" "$branch") || { echo "sync refused: $branch and $at share no commit"; exit 1; }
  came=$(git log --format='  %h %s' "$base..$onto" | head -20 | cut -c1-120)
  t=$(mktemp)
  git diff --name-only "$base" "$onto" | sort >"$t"
  both=$(git diff --name-only "$base" "$branch" | sort | comm -12 - "$t")
  rm -f "$t"
  set --
  if [ -n "$drv" ]; then
    case "$drv" in *=*) ;; *) echo "sync refused: merge_driver '$drv' is not <name>=<command>"; exit 2;; esac
    set -- -c "merge.${drv%%=*}.driver=${drv#*=}"
  fi
  log=$(mktemp)
  if ! git -C "$wt" "$@" rebase "$onto" >"$log" 2>&1; then
    if stopped; then
      rm -f "$log"
      echo "SYNC CONFLICT rebasing $branch onto $at $short — the rebase is STOPPED in $wt, not aborted:"
      conflicts
      echo "came from $at:"; echo "$came"
      exit 7
    fi
    tail -20 "$log"; rm -f "$log"
    echo "the rebase of $branch onto $at $short failed"
    exit 1
  fi
  rm -f "$log"
  echo "SYNCED $branch onto $at $short; came from $at:"; echo "$came"
  [ -z "$both" ] || { echo "files the branch changes that $at changed too:"; echo "$both" | sed 's/^/  /'; }
}

build() {
  cmd=$("$q" "$queue" --header sync_build) || exit 2
  [ -n "$cmd" ] || { echo "no sync_build"; return 0; }
  tip=$(git rev-parse "$branch") || exit 2
  if [ "$tip" = "${SYNC_BUILT:-}" ]; then
    echo "sync_build already green on this tip"; echo "built $tip"
    return 0
  fi
  log=$(mktemp)
  (cd "$wt" && sh -c "$cmd") >"$log" 2>&1; rc=$?
  if [ "$rc" -ne 0 ]; then
    tail -30 "$log"; rm -f "$log"
    echo "sync_build failed on $branch $(git rev-parse --short "$tip") (exit $rc)"
    exit 8
  fi
  rm -f "$log"
  echo "built $tip"
}

[ "$mode" = --build-only ] || rebase
[ "$mode" = --no-build ] || build
exit 0
