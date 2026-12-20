#!/bin/sh
# Drift check: bundled templates/skills/* and templates/skills-stack/* vs the live user skills
# (~/.claude/skills/ or $CLAUDE_SKILLS_DIR). The live copy is the actively
# enriched source of truth; the bundled copy is the shipped snapshot — a
# same-named pair that differs means the snapshot went stale (or an edit
# landed only bundled-side). Names listed in .skillsyncignore (one per
# line, # comments, trailing whitespace ignored) are intentionally
# divergent: skipped, except that an ignored pair which became IDENTICAL
# is reported (a blanket sync overwrote the generic bundled template).
#
# Finder metadata (.DS_Store) is not skill content and never counts as drift.
#
# Forms: a bundled SKILL.md is in the HIDDEN form the plugin serves (no description, `user-invocable: false`,
# the description as its first body paragraph); the live copy carries the description. The pair is compared
# in the live form: scripts/skill-form.mjs turns the bundled side into it first (node, no build needed).
#
# Task worktree: in a linked git worktree on an `eng/*` branch, a pair whose
# bundled side is AHEAD of live is not drift — the bundled copy differs from
# live and live equals master's bundled copy (the branch edited the skill; the
# engine-task land syncs live after a green build). Any other direction fails.
#
# Exit 0 = in sync; exit 1 = drift reported (used by scripts/pre-commit.sh, which blocks a commit on it only when the commit touches a skill).
# Skills existing on only one side are not drift (user-local skills are
# not all bundled; a machine without live copies checks nothing).

root="$(cd "$(dirname "$0")/.." && pwd)"
live="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}"
ignore="$root/.skillsyncignore"

# Fail CLOSED on a broken checkout — a missing bundled dir is not "in sync".
[ -d "$root/templates/skills" ] || { echo "skill-sync: no bundled skills dir ($root/templates/skills)"; exit 1; }
[ -d "$live" ] || { echo "skill-sync: no live skills dir ($live) — nothing to check"; exit 0; }
command -v node >/dev/null 2>&1 || { echo "skill-sync: node not found: the bundled side cannot be put in the live form"; exit 1; }
form="$root/scripts/skill-form.mjs"

# Task worktree: a linked worktree (git dir != common dir) on an eng/* branch.
task_wt=0
if gd=$(git -C "$root" rev-parse --path-format=absolute --git-dir 2>/dev/null) \
    && cd_=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) \
    && [ "$gd" != "$cd_" ]; then
    case "$(git -C "$root" symbolic-ref --short HEAD 2>/dev/null)" in eng/*) task_wt=1;; esac
fi
master_tmp=$(mktemp -d "${TMPDIR:-/tmp}/skill-sync.XXXXXX") || exit 1
trap 'rm -rf "$master_tmp"' EXIT

# The live form of the bundled skill directory $1 in $2 (an empty directory when it cannot take that form).
live_form() {
    rm -rf "$2"; mkdir -p "$2"
    node "$form" live "$1" "$2" 2>/dev/null || true
}

# 0 when live/<name> equals master's bundled copy (so the branch's bundled side is ahead). The skill may sit
# in either set on master (a branch can move one between them), so both paths are tried.
live_is_masters() {
    [ $task_wt -eq 1 ] || return 1
    for set in skills skills-stack; do
        rm -rf "$master_tmp/x"; mkdir -p "$master_tmp/x" || return 1
        git -C "$root" archive master "templates/$set/$1" 2>/dev/null | tar -x -C "$master_tmp/x" 2>/dev/null || continue
        [ -d "$master_tmp/x/templates/$set/$1" ] || continue
        live_form "$master_tmp/x/templates/$set/$1" "$master_tmp/m"
        diff -rq -x .DS_Store "$live/$1" "$master_tmp/m" >/dev/null 2>&1 && return 0
    done
    return 1
}

fail=0
for dir in "$root/templates/skills"/*/ "$root/templates/skills-stack"/*/; do
    [ -d "$dir" ] || continue
    name=$(basename "$dir")
    [ -d "$live/$name" ] || continue
    # the set the skill sits in: templates/skills or templates/skills-stack
    bundled_rel="templates/$(basename "$(dirname "${dir%/}")")/$name"
    live_form "$dir" "$master_tmp/b"
    if [ -f "$ignore" ] && sed 's/[[:space:]]*$//' "$ignore" | grep -qxF -e "$name"; then
        # An ignored pair that became IDENTICAL means a blanket sync overwrote
        # the bundled template with the personal live copy — the listed
        # divergence silently vanished.
        if diff -rq -x .DS_Store "$live/$name" "$master_tmp/b" >/dev/null 2>&1; then
            echo "DRIFT: $name — listed in .skillsyncignore but IDENTICAL to live"
            echo "    the bundled copy must stay the generic template; restore it (git show HEAD:${bundled_rel}/...)"
            fail=1
        fi
        continue
    fi
    drift=$(diff -rq -x .DS_Store "$live/$name" "$master_tmp/b" 2>&1) || {
        if live_is_masters "$name"; then
            echo "skill-sync: $name is ahead of live (task worktree; the land syncs live)"
            continue
        fi
        echo "DRIFT: $name"
        echo "$drift" | sed 's/^/    /'
        echo "    take the live copy: node \"$form\" hide \"$live/$name\" \"$root/$bundled_rel\""
        fail=1
    }
done

if [ $fail -ne 0 ]; then
    echo ""
    echo "Bundled skill snapshots drifted from the live copies. The LIVE copy is"
    echo "the source of truth (it is what agents load at runtime); sync with:"
    echo "    node \"$form\" hide \"$live/<name>\" \"<the skill's bundled directory, printed with its DRIFT line>\""
    echo "(it writes the hidden form the plugin serves: the description moves into the body)."
    echo "WARNING: that overwrites the bundled side — if the edit was made on the"
    echo "BUNDLED copy, merge it into the live copy FIRST, then take it."
    echo "Intentional divergence instead: add <name> to .skillsyncignore."
    exit 1
fi
echo "skill-sync: OK"
exit 0
