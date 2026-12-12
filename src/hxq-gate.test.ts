import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  decideHxqGate,
  projectHasHx,
  SUBAGENT_LINE,
  type HxqGateDecision,
  type HxqTools,
} from "./hxq-gate.js";
import { parseShell } from "./hxq-shell.js";

// ENG-HXQ-READ-GATE-SHIP: in a project whose menu marks hx as `hxq OK`, a parseable .hx is never read with
// grep or a text viewer, by the main session or a sub-agent; the denial names the hxq command.
const SRC = import.meta.dirname;
const HOOKS = path.resolve(SRC, "..", "hooks");
// Payload cwd must not inherit TMPDIR: the hook scans the whole JSON for .hx.
const base = fs.realpathSync(fs.mkdtempSync("/tmp/wf-hxq-gate-"));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const P = path.join(base, "proj");
const LOGS = path.join(base, "proj-logs");
const ELSEWHERE = path.join(base, "elsewhere");
function put(root: string, rel: string, text = "x\n"): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}
function layout(): void {
  fs.mkdirSync(path.join(P, ".git"), { recursive: true });
  put(P, "src/A.hx", "class A {}\n");
  put(P, "src/B.hx", "class B {}\n");
  put(P, "src/Skip.hx", "SKIPPARSE\n");
  put(P, "src/note.txt");
  put(P, "docs/notes.md");
  put(P, "data/conf.json", "{}\n");
  put(P, "build.hxml");
  put(P, "src/A.hx.diff");
  put(LOGS, "keyon-diff.txt");
  put(LOGS, "arms.json", "{}\n");
  // inside the project root, so only the -logs rule can exempt them
  put(P, "out-logs/Dump.hx", "class Dump {}\n");
  put(P, "out-logs/rec.json", "{}\n");
  put(ELSEWHERE, "Scratch.hx", "class S {}\n");
}
beforeAll(layout);

const fake = (enabled = true): HxqTools => ({
  enabled: () => enabled,
  skipParse: file => fs.readFileSync(file, "utf8").includes("SKIPPARSE"),
});
const opts = (enabled = true) => ({ tools: fake(enabled), scratch: [ELSEWHERE] });
const bash = (command: string, enabled = true, cwd = P): HxqGateDecision | undefined =>
  decideHxqGate({ tool_name: "Bash", tool_input: { command }, cwd }, opts(enabled));
const denied = (command: string, why?: RegExp): void => {
  const d = bash(command);
  expect(d, command).toMatchObject({ kind: "deny" });
  if (why) expect((d as { reason: string }).reason, command).toMatch(why);
};
const passes = (command: string): void => expect(bash(command), command).toBeUndefined();

const HXQ_GREP = /hxq refs/;
const HXQ_SHOW = /hxq show/;
const HXQ_GET = /hxq get/;

describe("hxq gate: the grep family", () => {
  it.each([
    "grep -rn foo src",
    "grep -rn foo .",
    "grep -R foo",
    "grep --recursive foo src",
    "rg foo",
    "rg foo src",
    "rg foo src/A.hx",
    "ag foo src",
    "ack foo src",
    "grep foo src/A.hx",
    "egrep 'a|b' src/A.hx",
    "grep -n foo src/A.hx src/B.hx",
    "grep foo src/*.hx",
    "grep foo src/A.hx | head",
    "grep -e foo src/A.hx",
    "git grep foo -- src",
    "git -C . grep -n foo",
    "rtk grep foo src/A.hx",
    "/usr/bin/grep foo src/A.hx",
    "cd src && grep foo A.hx",
    "F=src/A.hx; grep foo $F",
    "bash -c 'grep foo src/A.hx'",
    'echo "$(grep foo src/A.hx)"',
    "echo `grep foo src/A.hx`",
    "ls; grep foo src/A.hx",
    "grep -rn foo --include='*.hx' src",
    "rg -g '*.hx' foo",
    "rg -t haxe foo",
  ])("denies %s and names hxq refs", cmd => denied(cmd, HXQ_GREP));

  it("passes a search that cannot reach a .hx", () => {
    for (const cmd of [
      "grep foo docs/notes.md",
      "grep -rn foo docs",
      "grep -rn foo --include='*.md' .",
      "grep -rn foo --include=*.md --include=*.txt src",
      "grep -rn foo --exclude='*.hx' --exclude='*.json' .",
      "grep -rn foo --exclude=*.hx src",
      "rg -g '*.md' foo",
      "rg -g '!*.hx' -g '!*.json' foo",
      "rg -t md foo",
      "rg -T haxe -T json foo",
      "rg --files src",
      "git grep foo -- ':!*.hx' ':!*.json'",
      "grep foo",
      "echo foo | grep foo",
      "grep foo /nonexistent/x.hx",
      "grep -E '\\.hx$' src/note.txt",
      "grep foo src/A.hx.diff",
      "grep foo build.hxml",
      `grep foo ${ELSEWHERE}/Scratch.hx`,
      `grep -rn foo ${ELSEWHERE}`,
      `grep -n foo ${LOGS}/keyon-diff.txt`,
      "echo 'grep foo src/A.hx'",
      "hxq rewrite 'we grep the tree' src/A.hx",
    ])
      passes(cmd);
  });

  it("closes the over-refusal: --include=*.md over a directory that holds JSON is not a JSON grep", () => {
    // the tree holds data/conf.json (and arms-style records): what the grep reads decides
    expect(bash("grep -rn foo --include='*.md' .")).toBeUndefined();
    expect(bash("grep -rn foo --include='*.md' data docs")).toBeUndefined();
    expect(bash("rg -g '*.md' foo data")).toBeUndefined();
    expect(bash("rg -t md foo data")).toBeUndefined();
    denied("grep -rn foo data", HXQ_GET);
    denied("grep -rn foo --include='*.json' .", HXQ_GET);
    denied("rg -t json foo", HXQ_GET);
  });

  it("a grep over scratch output in a -logs directory is not a JSON grep, with a { or [ in the pattern", () => {
    for (const cmd of [
      `grep -n '{' ${LOGS}/keyon-diff.txt`,
      `grep -n '[' ${LOGS}/keyon-diff.txt`,
      `grep -n '{' ${LOGS}/arms.json`,
      `grep -rn '{' ${LOGS}`,
      `cd ${LOGS} && grep -n '[' keyon-diff.txt`,
    ])
      passes(cmd);
  });

  it("a -logs directory inside the project is scratch for .hx and JSON alike", () => {
    for (const cmd of [
      "grep foo out-logs/Dump.hx",
      "cat out-logs/Dump.hx",
      "sed -n 1p out-logs/Dump.hx",
      "grep foo out-logs/rec.json",
      "grep -rn foo out-logs",
      "cd out-logs && grep foo Dump.hx rec.json",
    ])
      passes(cmd);
  });

  it("denies a grep over a project JSON document and names hxq get", () => {
    for (const cmd of [
      "grep foo data/conf.json",
      "grep -n foo data/*.json",
      "rg foo data/conf.json",
      "cd data && grep foo conf.json",
    ])
      denied(cmd, HXQ_GET);
  });
});

describe("hxq gate: the viewers", () => {
  it.each([
    "sed -n 1,20p src/A.hx",
    "sed -n '5p' src/A.hx",
    "cat src/A.hx",
    "cat -n src/A.hx",
    "head -5 src/A.hx",
    "tail -n 20 src/A.hx",
    "awk 'NR>=3 && NR<=9 {print}' src/A.hx",
    "nl src/A.hx",
    "less src/A.hx",
    "bat src/A.hx",
    "rtk read src/A.hx",
    "cat < src/A.hx",
    "cat src/A.hx | head",
    "cat src/*.hx",
    "cat src/A.hx:12",
    "ls && cat src/A.hx",
    "sed -n 1p src/A.hx; echo done",
    "cd src && cat A.hx",
    "F=src/A.hx; sed -n 1p $F",
    "for f in src/A.hx src/B.hx; do sed -n 1p $f; done",
    "for f in src/*.hx; do cat $f; done",
    'ls src/A.hx | while read f; do cat "$f"; done',
    'while read f; do sed -n 1p "$f"; done < src/A.hx',
    "sh -c 'cat src/A.hx'",
    "echo $(cat src/A.hx)",
  ])("denies %s and names hxq show", cmd => denied(cmd, HXQ_SHOW));

  it("denies locate-then-view in one call, and names the one-call replacement", () => {
    for (const cmd of [
      "find src -name '*.hx' -exec cat {} \\;",
      "find src -name '*.hx' -exec sed -n 1,5p {} +",
      "find src -name '*.hx' | xargs cat",
      "find . -name A.hx | xargs head -5",
      "find src -name '*.hx' | xargs grep foo",
    ])
      denied(cmd, /hxq refs|find <dir> -name/);
    denied("find src -name '*.hx' -exec cat {} \\;", /find … -exec/);
    denied("echo src/A.hx | xargs cat", HXQ_SHOW);
  });

  it("passes what reads no parseable project .hx", () => {
    for (const cmd of [
      "cat docs/notes.md",
      "git diff src/A.hx | head",
      "git -C . show HEAD:src/A.hx | sed -n 1,5p",
      "git log -p src/A.hx | head -40",
      "find src -name '*.hx' | head",
      "ls src/*.hx | head",
      "find src -name '*.hx'",
      `cat ${ELSEWHERE}/Scratch.hx`,
      `cat ${LOGS}/keyon-diff.txt`,
      "cat src/A.hx.diff",
      "cat build.hxml",
      "sed -n 1p src/note.txt",
      "cat src/Missing.hx",
      "cat > src/New.hx <<'EOF'\nclass New {}\nEOF",
      "cat <<EOF\nsed -n 1p src/A.hx\nEOF",
      "echo 'cat src/A.hx'",
      "hxq show src/A.hx --range 1:5",
      "hxq show src/A.hx --select 'FnMember:x'",
      "for f in docs/notes.md; do cat $f; done",
      "ls src | head",
    ])
      passes(cmd);
  });

  it("nudges toward --limit after an hxq stage, and drops the pipe for the bounded ops", () => {
    const list = bash("hxq refs Foo src/A.hx | head -5");
    expect(list).toMatchObject({ kind: "warn" });
    expect((list as { reason: string }).reason).toMatch(/--limit N/);
    const bounded = bash("hxq ast src/A.hx | tail -20");
    expect(bounded).toMatchObject({ kind: "warn" });
    expect((bounded as { reason: string }).reason).toMatch(/--depth N/);
    expect(bash("hxq refs Foo src | grep Bar")).toBeUndefined();
  });
});

describe("hxq gate: the escapes", () => {
  it("# HXQ_OK:prose excuses a grep string search and nothing else", () => {
    passes("grep -n 'some text' src/A.hx # HXQ_OK:prose");
    passes("grep -rn 'some text' src # HXQ_OK:prose");
    passes("grep -n foo data/conf.json # HXQ_OK:prose");
    denied("sed -n 1,5p src/A.hx # HXQ_OK:prose", /HXQ_OK:prose.*does not excuse/);
    denied("cat src/A.hx # HXQ_OK:prose", /does not excuse/);
  });

  it("# HXQ_OK passes only when every named .hx is a genuine skip-parse", () => {
    passes("grep foo src/Skip.hx # HXQ_OK");
    passes("cat src/Skip.hx # HXQ_OK");
    denied("grep foo src/A.hx # HXQ_OK", /HXQ_OK. is verified/);
    denied("grep foo src/A.hx src/Skip.hx # HXQ_OK", /verified/);
    denied("grep -rn foo src # HXQ_OK", /verified/);
    denied("grep foo src/*.hx # HXQ_OK", /verified/);
    denied("find src -name '*.hx' -exec cat {} \\; # HXQ_OK", /verified/);
  });

  it("a comment inside the command is not a command", () => {
    passes("echo ok # grep foo src/A.hx");
  });
});

describe("hxq gate: the Grep tool", () => {
  const grep = (input: Record<string, unknown>, enabled = true) =>
    decideHxqGate({ tool_name: "Grep", tool_input: input, cwd: P }, opts(enabled));

  it("denies a search that reaches a project .hx", () => {
    for (const input of [
      { pattern: "foo", path: "src" },
      { pattern: "foo", path: path.join(P, "src/A.hx") },
      { pattern: "foo", glob: "*.hx" },
      { pattern: "foo", glob: "**/*.hx", path: "src" },
      { pattern: "foo" },
    ])
      expect(grep(input), JSON.stringify(input)).toMatchObject({ kind: "deny" });
    expect((grep({ pattern: "foo", path: "src" }) as { reason: string }).reason).toMatch(HXQ_GREP);
  });

  it("passes one that cannot", () => {
    for (const input of [
      { pattern: "foo", path: "docs" },
      { pattern: "foo", glob: "*.md" },
      { pattern: "foo", path: "src", glob: "*.txt" },
      { pattern: "foo", type: "md" },
      { pattern: "foo", path: ELSEWHERE },
      { pattern: "foo HXQ_OK:prose", path: "src" },
    ])
      expect(grep(input), JSON.stringify(input)).toBeUndefined();
  });

  it("honours the verified escape for a concrete skip-parse file only", () => {
    expect(grep({ pattern: "foo HXQ_OK", path: "src/Skip.hx" })).toBeUndefined();
    expect(grep({ pattern: "foo HXQ_OK", path: "src/A.hx" })).toMatchObject({ kind: "deny" });
    expect(grep({ pattern: "foo HXQ_OK", path: "src" })).toMatchObject({ kind: "deny" });
  });
});

describe("hxq gate: only where hxq works", () => {
  it("a project without hxq or without .hx files is unaffected, whatever the command", () => {
    for (const cmd of [
      "grep -rn foo src",
      "cat src/A.hx",
      "sed -n 1p src/A.hx",
      "grep foo data/conf.json",
      "find src -name '*.hx' | xargs cat",
      "hxq refs Foo src/A.hx | head",
    ])
      expect(bash(cmd, false), cmd).toBeUndefined();
    expect(
      decideHxqGate(
        { tool_name: "Grep", tool_input: { pattern: "x", path: "src" }, cwd: P },
        opts(false),
      ),
    ).toBeUndefined();
  });

  it("an ordinary call of any other tool or command is untouched", () => {
    expect(
      decideHxqGate({ tool_name: "Read", tool_input: { file_path: "src/A.hx" }, cwd: P }, opts()),
    ).toBeUndefined();
    expect(decideHxqGate({ tool_name: "Bash", tool_input: {}, cwd: P }, opts())).toBeUndefined();
    passes("ls -la && git status");
  });

  it("projectHasHx reads the menu's own question: does the tree hold a .hx", () => {
    expect(projectHasHx(P)).toBe(true);
    expect(projectHasHx(path.join(P, "docs"))).toBe(false);
  });
});

describe("hxq gate: SubagentStart", () => {
  const start = (enabled: boolean) =>
    decideHxqGate({ hook_event_name: "SubagentStart", cwd: P, agent_type: "Plan" }, opts(enabled));

  it("tells a sub-agent that .hx is read through hxq, naming the skill", () => {
    expect(start(true)).toEqual({ kind: "context", text: SUBAGENT_LINE });
    expect(SUBAGENT_LINE).toMatch(/load Skill hxq first/);
  });

  it("says nothing where hxq does not work", () => {
    expect(start(false)).toBeUndefined();
  });
});

describe("hxq gate: a linked worktree", () => {
  it("counts the main checkout's JSON as project, and reads relative paths from its own tree", () => {
    const main = path.join(base, "main");
    const wt = path.join(base, "wt");
    fs.mkdirSync(path.join(main, ".git", "worktrees", "wt"), { recursive: true });
    put(main, "data/conf.json", "{}\n");
    put(wt, "src/A.hx", "class A {}\n");
    fs.writeFileSync(
      path.join(wt, ".git"),
      `gitdir: ${path.join(main, ".git", "worktrees", "wt")}\n`,
    );
    expect(bash(`grep foo ${main}/data/conf.json`, true, wt)).toMatchObject({ kind: "deny" });
    expect(bash("cat src/A.hx", true, wt)).toMatchObject({ kind: "deny" });
  });
});

describe("hxq gate: the shell reader", () => {
  it("cuts statements and stages at the shell's own operators, never inside quotes", () => {
    const [a, b] = parseShell("grep 'a;b' x | head -1 && cat y # tail");
    expect(a).toHaveLength(2);
    expect(a[0].words).toEqual(["grep", "a;b", "x"]);
    expect(b[0].words).toEqual(["cat", "y"]);
  });

  it("lifts $( ), backticks and heredocs out of the words", () => {
    const [s] = parseShell("cat <<EOF > out\nsed -n 1p A.hx\nEOF\n");
    expect(s[0].words).toEqual(["cat"]);
    const [t] = parseShell('echo "$(grep x A.hx)" `cat B.hx` 2>&1');
    expect(t[0].words).toEqual(["echo", "", ""]);
    expect(t[0].subs).toEqual(["grep x A.hx", "cat B.hx"]);
  });
});

describe("hxq gate: the hook script", () => {
  const plugin = path.join(base, "plugin");
  const script = path.join(plugin, "hooks", "hxq-gate.sh");
  const bin = path.join(base, "fakebin");
  const sandbox = path.join(base, "e2e");
  const E = path.join(sandbox, "proj");
  const pathWith = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  const pathWithout = [process.execPath, "/usr/bin", "/bin"]
    .map(p => (p === process.execPath ? path.dirname(p) : p))
    .join(path.delimiter);

  beforeAll(async () => {
    fs.mkdirSync(path.join(plugin, "hooks"), { recursive: true });
    fs.copyFileSync(path.join(HOOKS, "hxq-gate.sh"), script);
    fs.chmodSync(script, 0o755);
    fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
    await build({
      entryPoints: [path.join(SRC, "hxq-gate-hook.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node18",
      banner: {
        js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
      },
      outfile: path.join(plugin, "build", "hxq-gate-hook.js"),
      logLevel: "silent",
    });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, "hxq"),
      [
        "#!/bin/sh",
        "case $1 in",
        "  probe) exit 0 ;;",
        '  ast) if grep -q SKIPPARSE "$2"; then echo "parse error: expected }"; else echo "(module)"; fi ;;',
        "esac",
        "",
      ].join("\n"),
    );
    fs.chmodSync(path.join(bin, "hxq"), 0o755);
    put(E, "src/A.hx", "class A {}\n");
    put(E, "src/Skip.hx", "SKIPPARSE\n");
    put(E, "docs/n.md");
    spawnSync("git", ["init", "-q"], { cwd: E });
  });

  const run = (payload: object, envPath = pathWith, hook = script) =>
    spawnSync("sh", [hook], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, PATH: envPath, HXQ_QUIET: "" },
    });
  const bashPayload = (command: string, hook_event_name = "PreToolUse") => ({
    hook_event_name,
    tool_name: "Bash",
    tool_input: { command },
    cwd: E,
  });

  it("answers a deny the harness reads, for the main session and a sub-agent alike", () => {
    for (const extra of [{}, { agent_type: "Plan", agent_id: "a1" }]) {
      const r = run({ ...bashPayload("grep -rn foo src"), ...extra });
      expect(r.status).toBe(0);
      const out = JSON.parse(r.stdout) as {
        hookSpecificOutput: {
          hookEventName: string;
          permissionDecision: string;
          permissionDecisionReason: string;
        };
      };
      expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
      expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(HXQ_GREP);
    }
  });

  it("verifies # HXQ_OK with the real hxq ast probe", () => {
    expect(run(bashPayload("grep foo src/Skip.hx # HXQ_OK")).stdout).toBe("");
    expect(run(bashPayload("grep foo src/A.hx # HXQ_OK")).stdout).toContain("verified");
  });

  it("nudges with additionalContext, never a deny", () => {
    const r = run(bashPayload("hxq refs Foo src/A.hx | head -3"));
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.additionalContext).toMatch(/hxq gate WARNING \(allowed\)/);
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
  });

  it("adds the context line at SubagentStart", () => {
    const r = run({ hook_event_name: "SubagentStart", agent_type: "Plan", cwd: E });
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput).toEqual({
      hookEventName: "SubagentStart",
      additionalContext: SUBAGENT_LINE,
    });
  });

  it("denies the Grep tool", () => {
    const r = run({
      hook_event_name: "PreToolUse",
      tool_name: "Grep",
      tool_input: { pattern: "x", path: "src" },
      cwd: E,
    });
    expect(r.stdout).toContain('"deny"');
  });

  it("passes a command that names no .hx or grep word without starting node", () => {
    const bare = path.join(base, "bare-plugin", "hooks");
    fs.mkdirSync(bare, { recursive: true });
    fs.copyFileSync(path.join(HOOKS, "hxq-gate.sh"), path.join(bare, "hxq-gate.sh"));
    const r = run(bashPayload("ls -la && git status"), pathWith, path.join(bare, "hxq-gate.sh"));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  it("a machine without hxq is unaffected, with no output at all", () => {
    const r = run(bashPayload("grep -rn foo src"), pathWithout);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  it("with no build, the call passes with one stderr line", () => {
    const bare = path.join(base, "nobuild-plugin", "hooks");
    fs.mkdirSync(bare, { recursive: true });
    fs.copyFileSync(path.join(HOOKS, "hxq-gate.sh"), path.join(bare, "hxq-gate.sh"));
    const r = run(bashPayload("grep -rn foo src"), pathWith, path.join(bare, "hxq-gate.sh"));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^hxq-gate: .* missing \(npm run build\) — call passes as is\n$/);
  });

  it("a project with no .hx file is unaffected", () => {
    const none = path.join(sandbox, "plain");
    put(none, "src/a.ts");
    spawnSync("git", ["init", "-q"], { cwd: none });
    const r = run({ ...bashPayload("grep -rn foo src"), cwd: none });
    expect(r.stdout).toBe("");
  });
});

describe("hxq gate: the declarations", () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(HOOKS, "hooks.json"), "utf8")) as {
    hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
  };
  const gate = (event: string) =>
    hooks.hooks[event]?.filter(e => e.hooks.some(h => h.command.endsWith("/hooks/hxq-gate.sh")));

  it("hooks.json runs the gate on Bash, on the Grep tool and at SubagentStart", () => {
    expect(gate("PreToolUse")?.map(e => e.matcher)).toEqual(["Bash", "Grep"]);
    expect(gate("SubagentStart")).toHaveLength(1);
    fs.accessSync(path.join(HOOKS, "hxq-gate.sh"), fs.constants.X_OK);
  });
});
