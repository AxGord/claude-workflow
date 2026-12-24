#!/bin/sh
# release-push.sh — publish the release commit: the branch and the tag in ONE atomic push, safe to run again.
#
# Usage: scripts/release-push.sh REMOTE BRANCH_REF TAG SHA     (e.g. origin refs/heads/release v0.2.0 <sha>)
#   - the tag already names SHA on REMOTE   -> the tag is left alone; the branch is pushed again (a no-op when it
#                                              already holds SHA)
#   - the tag names another commit          -> exit 1: the version was released from other content, never moved
#   - no such tag                            -> BRANCH_REF (forced) and the tag go in one `git push --atomic`, so a
#                                              half-pushed state (branch without tag) cannot happen
# Every call to the remote is retried with a pause (scripts/retry.sh; $RETRY_DELAYS, default "10 30 60").
# The release commit is deterministic (scripts/release-tree.sh --commit), so a re-run of the same release arrives here
# with the SHA the first run pushed.
#
# With $RELEASE_DEPLOY_KEY set (the private half of an SSH deploy key; publish.yml sets it for this script's step only)
# an SSH REMOTE is reached with that key: the repository rulesets close `release` and `v*` to the workflow's own token.
# The key is a file of mode 600 under $RUNNER_TEMP until the script exits, however it exits, and ssh accepts no host
# but the pinned github.com keys below.

set -eu
[ $# -eq 4 ] || { echo "release-push: usage: release-push.sh REMOTE BRANCH_REF TAG SHA" >&2; exit 2; }
remote=$1 branch=$2 tag=$3 sha=$4
retry="$(cd "$(dirname "$0")" && pwd)/retry.sh"

if [ -n "${RELEASE_DEPLOY_KEY:-}" ]; then
  keydir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-key.XXXXXX")
  trap 'rm -rf "$keydir"' EXIT
  trap 'exit 130' INT TERM HUP
  # `printf` is a shell builtin: the key is on no process's command line. ssh wants the trailing newline.
  (umask 077 && printf '%s\n' "$RELEASE_DEPLOY_KEY" >"$keydir/key")
  unset RELEASE_DEPLOY_KEY
  # GitHub's published SSH host keys (https://api.github.com/meta, `ssh_keys`).
  cat >"$keydir/known_hosts" <<'EOF'
github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
EOF
  GIT_SSH_COMMAND="ssh -F /dev/null -i '$keydir/key' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='$keydir/known_hosts' -o GlobalKnownHostsFile=/dev/null"
  export GIT_SSH_COMMAND
fi

listing=$(sh "$retry" -- git ls-remote --tags "$remote" "refs/tags/$tag" "refs/tags/$tag^{}")
# An annotated tag lists the tag object and, peeled, the commit; a lightweight one lists the commit only.
at=$(printf '%s\n' "$listing" | awk -v t="refs/tags/$tag" '$2 == t "^{}" { print $1; found = 1 } $2 == t && !found { plain = $1 } END { if (!found && plain) print plain }' | tail -n 1)

if [ -z "$at" ]; then
  git tag -f "$tag" "$sha" >/dev/null
  sh "$retry" -- git push --atomic "$remote" "+$sha:$branch" "refs/tags/$tag:refs/tags/$tag"
elif [ "$at" = "$sha" ]; then
  echo "release-push: $tag already names $sha on $remote; not pushed again"
  sh "$retry" -- git push "$remote" "+$sha:$branch"
else
  echo "release-push: $tag on $remote names $at, this run built $sha: refusing to move a released tag" >&2
  exit 1
fi
