#!/bin/sh
# test-windows.sh — run vitest on the Windows VM from the caller's own worktree. A developer script that runs on the
# Mac; the VM (an ssh target whose shell is cmd, git, tar and node on it, no rsync) is reached over key auth.
#
# Usage: scripts/test-windows.sh <vitest args>      e.g. scripts/test-windows.sh src/trust-write-gate.test.ts
#   The args follow `vitest run` on the VM. A run takes minutes (an emulated ARM64 machine): a worker runs only the
#   test files of its own task there; the full Windows suite runs in the windows-latest CI job.
#
# 1. SYNC. The tree in the current directory (tracked and untracked files, uncommitted changes included, .gitignore
#    honoured) is copied into $WF_WIN_BASE\<worktree name> on the VM. A manifest of blob hashes is kept on the VM
#    side (.wf-sync\manifest): only the files whose hash differs travel, as ONE gzip'd tar over ssh, and the files the
#    tree no longer has are deleted. Tar over ssh and not a git bundle: a bundle carries commits, not the uncommitted
#    state, and a second transfer for the diff would need git to apply it on the VM; the hash manifest also repairs a
#    directory edited by hand.
# 2. INSTALL AND BUILD. `npm ci` runs only when the hash of package-lock.json differs from the one recorded after the
#    directory's last successful install; `npm run build` only when the hash of the sources (src/, tsconfig*.json)
#    differs from the one recorded after its last successful build. Each is recorded right after its own step, so a
#    failed vitest run keeps both, a failed build keeps the install's hash only, a failed install records nothing.
# 3. RUN. vitest runs on the VM, its output streams back, its exit code is this script's exit code.
# 4. ONE JOB AT A TIME. The whole run holds the named lock $WF_WIN_LOCK (default windows-vm) of the engine's pool
#    through wf-run, so a second agent waits for the first instead of colliding on the one VM. It also leases
#    $WF_WIN_THREADS pool threads (default 4): a vitest run makes the VM's vmware-vmx process burn about 3.4 host
#    cores, which the pool must count in its budget, else the machine runs over it.
# 5. UNREACHABLE VM. One line on stderr and exit 69; never a pass. The VM is encrypted: only the user starts it.
#
# Exit codes: vitest's (or npm's) own on the VM; 64 usage; 69 VM unreachable; 70 the sync or the wf-run lock failed.
# Environment: WF_WIN_HOST (ssh target, default build@192.168.175.128), WF_WIN_BASE (the VM's parent directory of the
# per-worktree directories), WF_WIN_THREADS (the pool threads the run leases: N, or MIN-MAX to accept fewer when the
# pool is busy; at most 8, the VM's vCPUs; default 4), WF_WIN_NODE (node's directory on the VM; it is not on the ssh PATH), WF_WIN_SSH (the ssh
# command, default ssh), WF_WIN_LOCK, WF_WIN_WAIT (seconds to wait for the lock, default 7200), WF_WIN_CONNECT_TIMEOUT
# (seconds, default 8), WF_RUN (the wf-run to use; default the checkout's own, else the main checkout's),
# WF_TEST_TIMEOUT_FACTOR (the budget factor of tests that start a nested vitest, default 3 on the VM).

host=${WF_WIN_HOST:-build@192.168.175.128}
base=${WF_WIN_BASE:-'C:\Users\build\wt'}
node_dir=${WF_WIN_NODE:-'C:\Program Files\nodejs'}
ssh_cmd=${WF_WIN_SSH:-ssh}
lock=${WF_WIN_LOCK:-windows-vm}
wait_sec=${WF_WIN_WAIT:-7200}
connect_timeout=${WF_WIN_CONNECT_TIMEOUT:-8}
threads=${WF_WIN_THREADS:-4}
max_threads=8
self=$0
case $self in /*) ;; *) self=$(pwd)/$self ;; esac

say() { printf 'test-windows: %s\n' "$*" >&2; }

# An ssh call; the key must work without a prompt. LogLevel=ERROR keeps ssh's own advisories out of vitest's output.
rsh() {
  # shellcheck disable=SC2086
  $ssh_cmd -o BatchMode=yes -o ConnectTimeout="$connect_timeout" -o ServerAliveInterval=30 -o LogLevel=ERROR "$@"
}

unreachable() {
  say "Windows VM unreachable — start it in VMware Fusion"
  exit 69
}

reachable() {
  out=$(rsh -n "$host" 'echo wf-win-ok' 2>/dev/null) || return 1
  case $out in *wf-win-ok*) return 0 ;; *) return 1 ;; esac
}

case ${1-} in
  -h | --help)
    sed -n '2,/^$/p' "$self" | sed 's/^# \{0,1\}//'
    exit 0
    ;;
  --) shift ;;
esac
if [ $# -eq 0 ]; then
  say "no vitest args (usage: scripts/test-windows.sh <test files or vitest args>); the full suite runs in CI"
  exit 64
fi

# The args become one cmd command line: each in double quotes, and a quote, a percent sign or a trailing backslash
# cannot be carried through cmd's quoting, so they are refused instead of mangled.
cmd_args=
for a in "$@"; do
  case $a in
    *'"'* | *'%'* | *'\') say "argument not representable on the VM's cmd line: $a"; exit 64 ;;
  esac
  cmd_args="$cmd_args \"$a\""
done

# The VM's host load: N or MIN-MAX, no larger than the VM's vCPUs (a bigger ask could never be what it burns).
case $threads in
  [1-9] | [1-9]-[1-9]) ;;
  *) say "WF_WIN_THREADS must be N or MIN-MAX of 1 to $max_threads, got: $threads"; exit 64 ;;
esac
case $threads in
  *-*) [ "${threads%-*}" -le "${threads#*-}" ] || { say "WF_WIN_THREADS: the min exceeds the max: $threads"; exit 64; } ;;
esac
[ "${threads#*-}" -le "$max_threads" ] || { say "WF_WIN_THREADS above the VM's $max_threads vCPUs: $threads"; exit 64; }

# --- under the lock -----------------------------------------------------------------------------------------------
if [ -z "$WF_WIN_LOCKED" ]; then
  reachable || unreachable
  here=$(cd "$(dirname "$self")" && pwd -P)
  run=$WF_RUN
  if [ -z "$run" ]; then
    # A task worktree has no build/: its wf-run is the main checkout's, found through the shared git directory.
    for cand in "$here/wf-run" "$(cd "$here/.." && git rev-parse --path-format=absolute --git-common-dir 2>/dev/null | sed 's|/\.git$||')/scripts/wf-run" "${WF_PLUGIN_ROOT-}/scripts/wf-run"; do
      [ -x "$cand" ] && [ -f "$(dirname "$cand")/../build/wf-run.js" ] && { run=$cand; break; }
    done
  fi
  if [ -z "$run" ]; then
    say "no wf-run with a build found (set WF_RUN): the VM is one slot and cannot be used without its lock"
    exit 70
  fi
  WF_WIN_LOCKED=1 exec "$run" --threads "$threads" --lock "$lock" --wait-timeout "$wait_sec" --label test-windows -- sh "$self" "$@"
fi

# --- the sync -------------------------------------------------------------------------------------------------------
top=$(git rev-parse --show-toplevel 2>/dev/null) || { say "not inside a git work tree"; exit 64; }
name=$(basename "$top" | tr -c 'A-Za-z0-9._\n-' '_')
dir="$base\\$name"
export LC_ALL=C
work=$(mktemp -d "${TMPDIR:-/tmp}/wf-test-windows.XXXXXX") || exit 70
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT TERM

reachable || unreachable

cd "$top" || exit 70
git ls-files -z --cached --others --exclude-standard | tr '\0' '\n' | sort -u |
  while IFS= read -r p; do
    [ -f "$p" ] && [ ! -L "$p" ] && printf '%s\n' "$p"
  done >"$work/paths"
git hash-object --no-filters --stdin-paths <"$work/paths" >"$work/hashes" || exit 70
paste -d' ' "$work/hashes" "$work/paths" | sort >"$work/new"

# What the VM holds: the manifest, then the two recorded hashes, in one round trip.
state=$(rsh -n "$host" "(type \"$dir\\.wf-sync\\manifest\" 2>nul) & echo @@lock & (type \"$dir\\.wf-sync\\lock-hash\" 2>nul) & echo @@build & (type \"$dir\\.wf-sync\\build-hash\" 2>nul) & echo @@end") ||
  { reachable || unreachable; say "could not read the VM's sync state"; exit 70; }
printf '%s\n' "$state" | tr -d '\r' | awk -v out="$work" '
  /^@@lock *$/ { part = "lock"; next }
  /^@@build *$/ { part = "build"; next }
  /^@@end *$/ { part = "end"; next }
  part == "" { if ($0 != "") print > (out "/old.raw"); next }
  part != "end" { sub(/ +$/, ""); if ($0 != "") print > (out "/" part ".old") }'
touch "$work/old.raw" "$work/lock.old" "$work/build.old"
sort "$work/old.raw" >"$work/old"

comm -13 "$work/old" "$work/new" | cut -c42- >"$work/changed"
cut -c42- "$work/old" | sort >"$work/old.paths"
sort "$work/paths" >"$work/new.paths"
comm -23 "$work/old.paths" "$work/new.paths" >"$work/deleted"

# Hashes that decide install and build, from the manifest's own blob hashes: the install follows the lockfile alone,
# the build follows the sources (src/ and the tsconfig files) alone, so a package.json edit reinstalls nothing and a
# lockfile edit rebuilds nothing.
lock_hash=$(grep -E ' package-lock\.json$' "$work/new" | git hash-object --stdin)
build_hash=$(grep -E ' (src/.*|tsconfig[^/]*\.json)$' "$work/new" | git hash-object --stdin)

if [ -s "$work/changed" ] || [ -s "$work/deleted" ]; then
  stage="$work/stage"
  mkdir -p "$stage/.wf-sync"
  cp "$work/new" "$stage/.wf-sync/manifest.new"
  cp "$work/deleted" "$stage/.wf-sync/delete"
  cat >"$stage/.wf-sync/apply.mjs" <<'EOF'
import { readFileSync, renameSync, rmSync } from "node:fs";
for (const p of readFileSync(".wf-sync/delete", "utf8").split("\n")) if (p) rmSync(p, { force: true });
renameSync(".wf-sync/manifest.new", ".wf-sync/manifest");
EOF
  say "sync: $(wc -l <"$work/changed" | tr -d ' ') changed, $(wc -l <"$work/deleted" | tr -d ' ') deleted -> $dir"
  # The archive is written first: a pipe would hide a tar failure behind ssh's exit status. It is built in two steps
  # because bsdtar resolves the names of -T against the directory of the LAST -C, not of the one before it.
  export COPYFILE_DISABLE=1
  tar -cf "$work/sync.tar" -T "$work/changed" && tar -rf "$work/sync.tar" -C "$stage" .wf-sync && gzip -f "$work/sync.tar" ||
    { say "could not pack the changed files"; exit 70; }
  rsh "$host" "mkdir \"$dir\" 2>nul & cd /d \"$dir\" && tar -xf - && set \"PATH=$node_dir;%PATH%\" && node .wf-sync\\apply.mjs" <"$work/sync.tar.gz" ||
    { reachable || unreachable; say "the sync to the VM failed"; exit 70; }
else
  say "sync: nothing changed -> $dir"
fi

# --- install, build, run ---------------------------------------------------------------------------------------------
prefix="set \"PATH=$node_dir;%PATH%\" && cd /d \"$dir\""
if [ "$(cat "$work/lock.old")" != "$lock_hash" ]; then
  say "npm ci (package-lock.json changed since this directory's last install)"
  prefix="$prefix && npm ci --no-audit --no-fund && >.wf-sync\\lock-hash echo $lock_hash"
fi
if [ "$(cat "$work/build.old")" != "$build_hash" ]; then
  say "build (the sources changed since this directory's last build)"
  prefix="$prefix && npm run build && >.wf-sync\\build-hash echo $build_hash"
fi
# The emulated VM reports no load average: tests that start a nested vitest scale their budgets by this factor.
rsh -n "$host" "$prefix && set \"WF_TEST_TIMEOUT_FACTOR=${WF_TEST_TIMEOUT_FACTOR:-3}\" && node node_modules\\vitest\\vitest.mjs run$cmd_args"
rc=$?
if [ "$rc" -eq 255 ]; then
  # ssh's own failure code: a dead VM is told apart from a vitest run that exited 255.
  reachable || unreachable
fi
exit "$rc"
