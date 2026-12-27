#!/bin/sh
# smoke-release-windows.sh — the fresh-install smoke on the Windows VM, from a LOCAL release tree (never from GitHub).
# A developer script that runs on the Mac, like test-windows.sh, and publishes nothing: it builds the tree the
# `release` branch would carry (scripts/release-tree.sh), copies it to the VM, installs its dependencies there the way
# Claude Code does (`npm ci --omit=dev --ignore-scripts`, timed against the 60 s Claude Code allows) and runs the node
# driver's whole `release` run (scripts/smoke-fresh-mcp.mjs) with the PATH an ssh session of the VM has: node and
# Git's `cmd` on it, Git's `bin` (so `sh`) and jq NOT.
#
# Usage: scripts/smoke-release-windows.sh [--rev REV]
#   --rev REV   the commit whose committed files are the base of the release tree (default HEAD)
#
# The steps it prints (one `STEP name PASS|FAIL reason` line each) are the plugin install (the dependency install, then
# `claude plugin marketplace add` and `install` of the tree into one project under a config directory of the run's own:
# enabled there, not enabled in another, its bundled skills in the installed copy and none copied; then `claude -p` in
# each project against a loopback stand-in for the model: the bare skill name loads in the first and is unknown in the
# second, with no credentials and no model call),
# one workflow start through `entry` and a project master.yaml with `extends: entry`, the SessionStart hook firing,
# a session suspended by the SessionEnd hook and resumed by a new server, the trust gate asking on a /c/... write
# (and denying it by default), the plugin's server answering, the docs' workflows, and an exec state with no sh on PATH.
# It leaves the tree in $WF_WIN_BASE\smoke-release (replaced by each run) and nothing else: the run's temp directory, npm
# cache, homes and Claude config directories are all under it.
#
# Exit codes: 0 every step PASS; 1 a FAIL step; 64 usage; 69 VM unreachable (the VM is the user's: only the user starts
# it); 70 the copy, the install or the lock failed.
# A run that reached the steps records `PASS` or `FAIL` for the commit in <git common dir>/release-smoke/<sha>.
# Environment: WF_SMOKE_RECORD_DIR (that directory); WF_WIN_HOST, WF_WIN_BASE, WF_WIN_NODE, WF_WIN_SSH, WF_WIN_LOCK, WF_WIN_WAIT, WF_WIN_CONNECT_TIMEOUT as in
# test-windows.sh; WF_WIN_SMOKE_PORT (the dashboard port on the VM, default 3190); WF_RUN (the wf-run to use).

host=${WF_WIN_HOST:-build@192.168.175.128}
base=${WF_WIN_BASE:-'C:\Users\build\wt'}
node_dir=${WF_WIN_NODE:-'C:\Program Files\nodejs'}
ssh_cmd=${WF_WIN_SSH:-ssh}
lock=${WF_WIN_LOCK:-windows-vm}
wait_sec=${WF_WIN_WAIT:-7200}
connect_timeout=${WF_WIN_CONNECT_TIMEOUT:-8}
port=${WF_WIN_SMOKE_PORT:-3190}
self=$0
case $self in /*) ;; *) self=$(pwd)/$self ;; esac

say() { printf 'smoke-release-windows: %s\n' "$*" >&2; }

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

rev=HEAD
while [ $# -gt 0 ]; do
  case $1 in
    --rev) [ $# -ge 2 ] || { say "--rev needs a revision"; exit 64; }; rev=$2; shift 2 ;;
    -h | --help) sed -n '2,/^# Environment/p' "$self" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) say "unknown argument $1 (see --help)"; exit 64 ;;
  esac
done

here=$(cd "$(dirname "$self")" && pwd -P)
root=$(cd "$here/.." && pwd -P)

# --- under the lock: the VM is one slot -------------------------------------------------------------------------------
if [ -z "$WF_WIN_LOCKED" ]; then
  reachable || unreachable
  run=$WF_RUN
  if [ -z "$run" ]; then
    for cand in "$here/wf-run" "$(cd "$root" && git rev-parse --path-format=absolute --git-common-dir 2>/dev/null | sed 's|/\.git$||')/scripts/wf-run"; do
      [ -x "$cand" ] && [ -f "$(dirname "$cand")/../build/wf-run.js" ] && { run=$cand; break; }
    done
  fi
  [ -n "$run" ] || { say "no wf-run with a build found (set WF_RUN): the VM is one slot and cannot be used without its lock"; exit 70; }
  WF_WIN_LOCKED=1 exec "$run" --threads 2 --lock "$lock" --wait-timeout "$wait_sec" --label smoke-release-windows -- sh "$self" --rev "$rev"
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/wf-smoke-release-windows.XXXXXX") || exit 70
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT TERM

git -C "$root" rev-parse --verify -q "$rev^{commit}" >/dev/null || { say "$rev is not a commit"; exit 64; }
# A VM that is down is answered before any build (the release tree costs a tsc run), but after the usage checks: a bad
# revision stays exit 64 whether or not the VM is up.
reachable || unreachable
say "release tree of $(git -C "$root" rev-parse --short "$rev^{commit}") (built locally, nothing is pushed)"
sh "$here/release-tree.sh" --dir "$work/tree" --rev "$rev" || { say "release-tree.sh failed"; exit 70; }
[ -f "$work/tree/build/index.js" ] || { say "the release tree has no build/index.js"; exit 70; }
export COPYFILE_DISABLE=1
tar -czf "$work/tree.tgz" -C "$work/tree" . || { say "could not pack the release tree"; exit 70; }

reachable || unreachable
dir="$base\\smoke-release"
plugin="$dir\\plugin"
runroot="$dir\\run"
# Every write of the run stays under $dir: the temp directory and the npm cache are its own, the driver's homes and Claude
# config directories are made under that temp directory. The account's own temp, npm cache and ~/.claude are not touched
# (the `claude` binary is only run, under a CLAUDE_CONFIG_DIR of this run's).
prefix="set \"PATH=$node_dir;%PATH%\" && set \"TEMP=$runroot\\tmp\" && set \"TMP=$runroot\\tmp\" && set \"npm_config_cache=$runroot\\npm-cache\""
say "copy -> $plugin"
rsh "$host" "(rmdir /s /q \"$dir\" 2>nul & mkdir \"$plugin\" \"$runroot\\home\" \"$runroot\\project\" \"$runroot\\tmp\" \"$runroot\\npm-cache\" && cd /d \"$plugin\" && tar -xf -)" <"$work/tree.tgz" ||
  { reachable || unreachable; say "the copy to the VM failed"; exit 70; }

# What Claude Code does after it copies a plugin: the production dependencies, install scripts off, 60 s allowed.
t0=$(date +%s)
rsh -n "$host" "$prefix && cd /d \"$plugin\" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund" >"$work/ci.log" 2>&1 ||
  { tail -n 12 "$work/ci.log" >&2; say "npm ci --omit=dev --ignore-scripts failed"; exit 70; }
secs=$(($(date +%s) - t0))
say "dependency install: ${secs}s (Claude Code gives it 60s; the VM is an emulated ARM64 machine)"

rsh -n "$host" "$prefix && cd /d \"$runroot\\project\" && git init -q" >/dev/null 2>&1
rsh -n "$host" "$prefix && cd /d \"$plugin\" && node scripts\\smoke-fresh-mcp.mjs release \"$plugin\" \"$runroot\\project\" \"$runroot\\home\" $port" >"$work/steps.log" 2>"$work/steps.err"
rc=$?
tr -d '\r' <"$work/steps.log" | grep '^STEP ' | sed 's/^STEP //'
if [ "$rc" -eq 255 ]; then reachable || unreachable; fi
[ -s "$work/steps.err" ] && sed 's/^/  stderr: /' "$work/steps.err" | tail -n 8 >&2
steps=$(tr -d '\r' <"$work/steps.log" | grep -c '^STEP ')
failed=$(tr -d '\r' <"$work/steps.log" | grep -c '^STEP [^ ]* FAIL')
say "$steps steps, $failed failed, dependency install ${secs}s"
verdict=PASS status=0
if [ "$rc" -ne 0 ] || [ "$steps" -eq 0 ] || [ "$failed" -ne 0 ]; then verdict=FAIL status=1; fi
# The release workflow shows the user this record of the commit (scripts/release.mjs `ready`).
records=${WF_SMOKE_RECORD_DIR:-$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)/release-smoke}
mkdir -p "$records" &&
  echo "$verdict, $steps steps, $failed failed, $(date +%F)" >"$records/$(git -C "$root" rev-parse "$rev^{commit}")" ||
  say "the result could not be recorded in $records"
exit $status
