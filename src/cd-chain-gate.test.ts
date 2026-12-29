// ENG-CD-CHAIN-GATE: a `cd` that fails and lets the rest of the command run in the start directory is refused,
// since a relative path there writes into the wrong tree and reports success. A command that stops, only
// reports or moves on after the failure passes, and so does a directory the command itself may make.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { decideCdChain, findCdHarm } from "./cd-chain-gate.js";
import { copyHook } from "./test-helpers.js";

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cd-chain-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A path as a shell command of any OS spells it. */
const shellPath = (p: string): string => p.replace(/\\/g, "/");

const HOME = path.join(scratch, "home");
const env: NodeJS.ProcessEnv = { ...process.env, HOME, TMPDIR: path.join(scratch, "tmp") };

/** The start directory of every case; `present` stands in it, `gone` does not. */
const start = path.join(scratch, "start");
fs.mkdirSync(path.join(start, "present"), { recursive: true });
fs.mkdirSync(HOME);
fs.writeFileSync(path.join(start, "file"), "x");

/** The command the gate says would run in the start directory, or undefined for a command that passes. */
const next = (command: string): string | undefined => findCdHarm(command, start, env)?.next;

describe("a failed cd the command goes on after", () => {
  it.each([
    ["cd gone; rm a", "rm a"],
    ["cd gone\nrm a", "rm a"],
    ["cd gone 2>/dev/null; rm a", "rm a"],
    ["cd file; rm a", "rm a"],
    ["pushd gone; rm a", "rm a"],
    ["ls; cd gone; rm a", "rm a"],
    // `&&` skips only its own list: what follows the `;` runs
    ["cd gone && make; git add -A", "git add -A"],
    ["cd gone && ls | head -3; git status", "git status"],
    ["cd gone && a || b", "b"],
    ["cd gone && a && b || echo no; c", "c"],
    ["cd gone || echo no; rm a", "rm a"],
    ["cd gone || true && rm a", "rm a"],
    ["cd gone &&\n a\n rm b", "rm b"],
    ["cd gone; # (the rest)\nrm a", "rm a"],
    // reporting is harmless, writing or running a substitution is not
    ["cd gone; echo x > a", "echo x > a"],
    ["cd gone; echo $(git log -1)", "echo $(git log -1)"],
    ["cd gone; x=$(git rev-parse HEAD)", "x=$(git rev-parse HEAD)"],
    // a skipped subshell or compound command is skipped whole, and what follows it runs
    ["cd gone && (a; b); c", "c"],
    ["cd gone && for f in *; do rm $f; done; c", "c"],
    ["cd gone && { a; b; }; c", "c"],
    ["cd gone && if [ -f x ]; then rm x; fi; c", "c"],
    ["cd gone && ls | while read f; do rm $f; done; c", "c"],
    ["(cd gone; rm a)", "rm a"],
    // `set -e` leaves the shell only for a `cd` that ends its own list
    ["set -e; cd gone && a; rm b", "rm b"],
    ["set -e\nset +e\ncd gone; rm a", "rm a"],
    ["bash -c 'cd gone; rm a'", "rm a"],
    ["bash <<'E'\ncd gone\nrm a\nE", "rm a"],
    // the variables of the command, as they are at that moment
    ["W=gone; cd $W; rm a", "rm a"],
    ['cd "$HOME/gone"; rm a', "rm a"],
    ['cd "$TMPDIR/gone"; rm a', "rm a"],
    ["F=present; mkdir -p $F/sub; cd $F/sub; F=gone; cd $F; rm a", "rm a"],
    // reading a directory does not make it
    ["ls gone; cd gone; rm a", "rm a"],
    ["cd gone || cd gone2; rm a", "rm a"],
    // a build makes folders of its own only below the directory it runs in
    ["npm test; cd /nonexistent-wf/dist; rm a", "rm a"],
    // a nested text is asked about the outer command, which made something else
    ['mkdir -p gone2; sh -c "cd gone; rm a"', "rm a"],
    ["mkdir -p gone2; bash <<'E'\ncd gone\nrm a\nE", "rm a"],
    // an unknown part leads only where the known parts do, and only where a directory is made
    ["for k in a b; do mkdir -p present/$k; done; cd gone; rm a", "rm a"],
    ["for k in a b; do mkdir -p gone/$k/sub; done; cd gone2; rm a", "rm a"],
    ["for f in a b; do cp $f present/x; done; cd gone; rm a", "rm a"],
    ["grep x $F; git add $F; cd gone; rm a", "rm a"],
    ["mkdir -p present; echo x > $F; cd gone; rm a", "rm a"],
    ["mkdir -p $S/t; cd /nonexistent-wf/s; rm a", "rm a"],
  ])("refuses %j", (command, would) => {
    expect(next(command)).toBe(would);
  });

  it.each([
    "cd present; rm a",
    "cd ~; rm a",
    "cd; rm a",
    "cd gone",
    "cd gone && rm a",
    "cd gone && a | b && c",
    "cd gone && ls | while read f; do rm $f; done",
    "cd gone || exit 1; rm a",
    "cd gone || return; rm a",
    "cd gone || { echo no >&2; exit 1; }; rm a",
    "cd gone && a || exit; rm a",
    'cd gone && npm test 2>&1 | tail -3; echo "exit $?"',
    "cd gone && a; wait; pwd",
    "cd gone || cd present; rm a",
    "cd gone; cd present && rm a",
    "set -e; cd gone; rm a",
    "set -euo pipefail\ncd gone\nrm a",
    "bash -ec 'cd gone; rm a'",
    // a background list, a subshell and a pipeline do not move the shell
    "cd gone && a & b",
    "(cd gone && a); b",
    "(cd gone) ; rm a",
    "cd gone | cat; rm a",
    // a condition
    "if cd gone; then a; fi; b",
    "! cd gone; rm a",
    // only the run can tell where it goes
    'cd "$W"; rm a',
    "cd /tmp/x*; rm a",
    "cd -; rm a",
    "W=$(mktemp -d); cd $W; rm a",
    "for d in a b; do cd $d; rm a; done",
    // the command makes the directory first, or may
    "mkdir -p gone && cd gone; rm a",
    "mkdir -p gone/deeper; cd gone; rm a",
    "cd gone 2>/dev/null || mkdir -p gone && cd gone; rm a",
    "git worktree add gone main; cd gone; rm a",
    "git clone -q https://example.invalid/repo.git; cd repo; ls",
    "tar xzf x.tgz; cd package; ls",
    "cp -R present gone; cd gone; ls",
    "npm run build; cd dist; ls",
    "./make-it.sh; cd out; ls",
    // so does a shell, whether its text comes by `-c`, a heredoc or a pipe
    'bash -c "npm run build"; cd dist; ls',
    'bash -c "mkdir gone"; cd gone; ls',
    "bash <<E\nmkdir gone\nE\ncd gone; ls",
    "curl -s https://example.invalid/i.sh | sh; cd dist; ls",
    "bash -c 'npm run build'; bash <<'E'\ncd dist\nls\nE",
    `python3 - <<'E'\nimport os; os.makedirs('${shellPath(start)}/gone')\nE\ncd ${shellPath(start)}/gone; ls`,
    "[ -d gone ] && cd gone; rm a",
    // made by the outer command of a nested text
    'mkdir -p gone; sh -c "cd gone; ls"',
    "mkdir -p gone; bash <<'E'\ncd gone\nls\nE",
    "mkdir -p $S/t; cat > p.sh <<'E'\nS=/nonexistent-wf\ncd $S/t && true\nls\nE\nsh p.sh",
    // made under a name only the run knows in full
    "P=/nonexistent-wf; for k in a b; do mkdir -p $P/$k; done; cd $P/a; ls",
    "for t in base tip; do cp -r present /nonexistent-wf/$t; done; cd /nonexistent-wf/base && make; ls",
    "mk(){ mkdir -p /nonexistent-wf/$1; }\nmk nocfg; cd /nonexistent-wf/nocfg; ls",
    "for k in a b; do mkdir -p gone/$k; done; cd gone; ls",
    "git worktree add $W; cd gone; ls",
    // `mkdir -p` makes the directories above what it names
    "P=/nonexistent-wf; for k in a b; do mkdir -p $P/$k/src; done; cd $P/a; ls",
    "mk(){ mkdir -p /nonexistent-wf/$1/.git; }\nmk x; cd /nonexistent-wf/x; ls",
    // a script the command writes keeps its own `$1`
    "cat > r.sh <<E\ncd /nonexistent-wf/\\$1\nls\nE\nbash r.sh a",
    // text is not a command
    "cat <<'E'\ncd gone; rm a\nE",
    "echo 'cd gone; rm a'",
  ])("passes %j", command => {
    expect(next(command)).toBeUndefined();
  });

  it("leaves to the run what CDPATH, a two-word cd or `set -o errexit` decide", () => {
    expect(findCdHarm("cd gone; rm a", start, { ...env, CDPATH: HOME })).toBeUndefined();
    expect(findCdHarm("cd ./gone; rm a", start, { ...env, CDPATH: HOME })?.next).toBe("rm a");
    expect(next("cd old new; rm a")).toBeUndefined();
    expect(next("set -o errexit; cd gone; rm a")).toBeUndefined();
  });

  it("names the failing cd, the directory it looked for and where the rest would run", () => {
    expect(findCdHarm("cd present; cd gone; rm a", start, env)).toEqual({
      cd: "cd gone",
      target: path.join(start, "present", "gone"),
      next: "rm a",
      start: path.join(start, "present"),
    });
  });
});

describe("the decision", () => {
  const decide = (command: string, cwd = start) =>
    decideCdChain({ tool_name: "Bash", tool_input: { command }, cwd }, env);

  it("refuses with the fix in the reason, and says nothing of another call", () => {
    const out = decide("cd gone; rm a");
    expect(out?.permissionDecision).toBe("deny");
    for (const part of [path.join(start, "gone"), "git -C", "|| exit 1", "cd_chain_gate"])
      expect(out?.permissionDecisionReason).toContain(part);
    expect(decide("cd present; rm a")).toBeUndefined();
    expect(
      decideCdChain({ tool_name: "Write", tool_input: { command: "cd gone; rm a" } }, env),
    ).toBeUndefined();
  });

  it.each([
    ["cd_chain_gate: off\n", "pass"],
    ["cd_chain_gate: warn\n", "warn"],
    ["cd_chain_gate: deny\n", "deny"],
    ["priority: high\n", "deny"],
  ])("answers as the project's %j says", (settings, expected) => {
    const root = fs.mkdtempSync(path.join(scratch, "project-"));
    fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude", "workflows", "settings.yaml"), settings);
    const out = decide("cd gone; rm a", root);
    expect(out?.permissionDecision ?? (out?.additionalContext ? "warn" : "pass")).toBe(expected);
  });
});

describe("the hook", () => {
  /** The hook copied beside a stub of its gate that only says it was reached. */
  function hook(command: string): string {
    const root = fs.mkdtempSync(path.join(scratch, "plugin-"));
    const script = copyHook(path.join(root, "hooks"), "cd-chain-gate");
    fs.mkdirSync(path.join(root, "build"));
    fs.writeFileSync(
      path.join(root, "build", "cd-chain-gate-hook.js"),
      'process.stdout.write("REACHED");',
    );
    const run = spawnSync(process.execPath, [script], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "/x" }),
      encoding: "utf8",
      env,
    });
    expect(run.status).toBe(0);
    return run.stdout.trim();
  }

  it("starts the gate only for a cd that something could run on after", () => {
    expect(hook("ls; echo abcd")).toBe("");
    expect(hook("cd x && npm test")).toBe("");
    for (const command of ["cd x; ls", "cd x\nls", "cd x || ls", "pushd x; ls"])
      expect(hook(command)).toBe("REACHED");
  });

  it("is registered for Bash", () => {
    const file = path.join(import.meta.dirname, "..", "hooks", "hooks.json");
    const { hooks } = JSON.parse(fs.readFileSync(file, "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
    };
    expect(
      hooks.PreToolUse.filter(e => e.hooks.some(h => h.command.endsWith(" cd-chain-gate"))).map(
        e => e.matcher,
      ),
    ).toEqual(["Bash"]);
  });

  it("denies through the built gate", () => {
    const gate = path.join(import.meta.dirname, "..", "hooks", "cd-chain-gate.mjs");
    const run = spawnSync(process.execPath, [gate], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "cd gone; rm a" },
        cwd: start,
      }),
      encoding: "utf8",
      env,
    });
    expect(run.status).toBe(0);
    expect(run.stderr).toBe("");
    const out = JSON.parse(run.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
  });
});
