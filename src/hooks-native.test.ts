import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyHook } from "./test-helpers.js";

// ENG-WIN-HOOKS-NODE: the hooks with native fixtures only (node, no shell script), so each case runs on macOS,
// Linux and Windows alike.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-hooks-native-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** A fresh directory under the scratch dir. */
function dir(name: string): string {
  const d = fs.mkdtempSync(path.join(scratch, `${name}-`));
  return d;
}

/** This process's env with PATH (any case of the key) replaced. */
function withPath(p: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // no WF_* of a leased test run: the pool gate passes a command already under wf-run
  for (const [k, v] of Object.entries(process.env))
    if (k.toLowerCase() !== "path" && !k.startsWith("WF_")) env[k] = v;
  delete env.WORKFLOW_DIR;
  return { ...env, PATH: p, ...extra };
}

/** The registered hooks.json command for `event` that runs the hook script `name`. */
function registered(event: string, name: string): string {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks", "hooks.json"), "utf8")) as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  const command = config.hooks[event]
    .flatMap(g => g.hooks.map(h => h.command))
    .find(c => c.endsWith(`" ${name}`));
  if (!command) throw new Error(`no ${event} command for ${name}`);
  return command;
}

describe("SessionStart and SessionEnd key by the Claude Code process through the shell Claude Code uses", () => {
  /**
   * The launch forms of a registered command, each leaving a shell process between this process (standing in for
   * Claude Code) and node: cmd.exe and PowerShell on Windows, a sh that cannot replace itself elsewhere.
   */
  const launches: [string, (command: string) => [string, string[], boolean]][] = WIN
    ? [
        ["cmd.exe", c => [c, [], true]],
        [
          "powershell",
          c => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", c], false],
        ],
      ]
    : [["sh", c => ["/bin/sh", ["-c", `${c}; exit $?`], false]]];

  it.each(launches)("via %s", (_name, launch) => {
    const root = dir("owner");
    const env = withPath(process.env.PATH ?? process.env.Path ?? "", {
      CLAUDE_PLUGIN_ROOT: ROOT,
      HOME: path.join(root, "home"),
      USERPROFILE: path.join(root, "home"),
      STATE_DIR: path.join(root, "state"),
      CLAUDE_CONFIG_DIR: path.join(root, "config"),
      CLAUDE_SKILLS_DIR: path.join(root, "skills"),
    });
    for (const d of [env.HOME!, env.STATE_DIR!, env.CLAUDE_CONFIG_DIR!])
      fs.mkdirSync(d, { recursive: true });
    const run = (event: string, name: string, payload: object) => {
      const [file, args, shell] = launch(registered(event, name));
      const r = spawnSync(file, args, {
        shell,
        env,
        cwd: root,
        input: JSON.stringify({ hook_event_name: event, cwd: root, ...payload }) + "\n",
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      return r;
    };

    expect(
      run("SessionStart", "workflow-start", { source: "startup", session_id: "conv-1" }).stdout,
    ).toContain("mcp__plugin_workflow_wf__start");
    const marker = path.join(env.STATE_DIR!, `claude-session-${process.pid}`);
    expect(fs.readFileSync(marker, "utf8")).toBe("conv-1\n");
    expect(fs.existsSync(path.join(env.STATE_DIR!, `context-epoch-${process.pid}`))).toBe(true);

    const session = path.join(env.STATE_DIR!, "aaaa1111.json");
    fs.writeFileSync(
      session,
      JSON.stringify({
        session_id: "aaaa1111",
        stack: [{ workflow: "w", current_state: "s" }],
        active_frame: 0,
        history: [],
        context: { claude_code_pid: process.pid },
      }),
    );
    run("SessionEnd", "workflow-cleanup", { session_id: "conv-1", reason: "other" });
    const s = JSON.parse(fs.readFileSync(session, "utf8")) as {
      suspended_at?: string;
      claude_session_id?: string;
    };
    expect(s.suspended_at).toBeTruthy();
    expect(s.claude_session_id).toBe("conv-1");
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("tool and pool hooks with native fixtures", () => {
  const plugin = path.join(scratch, "plugin");
  const bin = path.join(scratch, "bin");
  const empty = path.join(scratch, "empty-bin");

  beforeAll(async () => {
    for (const name of ["tool-gate", "pool-gate"]) copyHook(path.join(plugin, "hooks"), name);
    fs.mkdirSync(path.join(plugin, "scripts"), { recursive: true });
    for (const f of ["language-tools.sh", "wf-run"])
      fs.copyFileSync(path.join(ROOT, "scripts", f), path.join(plugin, "scripts", f));
    fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
    await build({
      entryPoints: [
        path.join(ROOT, "src", "tool-gate-hook.ts"),
        path.join(ROOT, "src", "pool-gate-hook.ts"),
      ],
      bundle: true,
      platform: "node",
      format: "esm",
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      outdir: path.join(plugin, "build"),
      logLevel: "silent",
    });
    // The language tool is node itself under the tool's name: `hxq gate-hook` runs the script `gate-hook` of the
    // call's cwd (no shell script, no .cmd shim).
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(empty, { recursive: true });
    const tool = path.join(bin, WIN ? "hxq.exe" : "hxq");
    try {
      if (WIN) fs.linkSync(process.execPath, tool);
      else fs.symlinkSync(process.execPath, tool);
    } catch {
      fs.copyFileSync(process.execPath, tool);
    }
  });

  const DENY = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Use the language tool to read this file",
    },
  };

  /** A project whose `gate-hook` script answers per env: ANSWER on stdout, or RUN_STATUS with a stderr line. */
  function toolProject(): { cwd: string; received: string } {
    const cwd = dir("tool-proj");
    fs.writeFileSync(
      path.join(cwd, "gate-hook"),
      [
        'const fs = require("node:fs");',
        'if (process.argv.includes("--probe")) process.exit(Number(process.env.PROBE_STATUS || 0));',
        'fs.writeFileSync(process.env.RECEIVED, fs.readFileSync(0, "utf8"));',
        'if (process.env.RUN_STATUS) { process.stderr.write("tool error\\n"); process.exit(Number(process.env.RUN_STATUS)); }',
        'process.stdout.write(process.env.ANSWER || "");',
      ].join("\n"),
    );
    return { cwd, received: path.join(cwd, "received.json") };
  }

  function runTool(cwd: string, payload: string, extra: NodeJS.ProcessEnv, root = plugin) {
    return spawnSync(process.execPath, [path.join(root, "hooks", "tool-gate.mjs")], {
      cwd,
      env: withPath(bin, extra),
      input: payload,
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  it("the tool hook relays the tool's deny and hands it the original payload", () => {
    const { cwd, received } = toolProject();
    const payload = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "cat src/A.hx" },
      cwd,
    });
    const r = runTool(cwd, payload, { ANSWER: JSON.stringify(DENY), RECEIVED: received });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(DENY);
    expect(fs.readFileSync(received, "utf8")).toBe(payload);
  });

  it("a failing tool lets the call pass with one diagnostic", () => {
    const { cwd, received } = toolProject();
    const payload = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "cat src/A.hx" },
      cwd,
    });
    const r = runTool(cwd, payload, { RUN_STATUS: "7", RECEIVED: received });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("tool-gate: hxq gate-hook failed (tool error) — call passes this gate\n");
  });

  it("an unrelated payload starts no tool", () => {
    const { cwd, received } = toolProject();
    const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls -la" }, cwd });
    const r = runTool(cwd, payload, { ANSWER: JSON.stringify(DENY), RECEIVED: received });
    expect(r).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(fs.existsSync(received)).toBe(false);
  });

  it("a missing build lets the call pass with one diagnostic", () => {
    const bare = dir("bare-plugin");
    copyHook(path.join(bare, "hooks"), "tool-gate");
    fs.mkdirSync(path.join(bare, "scripts"));
    fs.copyFileSync(
      path.join(ROOT, "scripts", "language-tools.sh"),
      path.join(bare, "scripts", "language-tools.sh"),
    );
    const { cwd, received } = toolProject();
    const payload = JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "cat src/A.hx" },
      cwd,
    });
    const r = runTool(cwd, payload, { RECEIVED: received }, bare);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^tool-gate: .*missing \(npm run build\) — call passes as is\n$/);
  });

  /** A git project with this pool-gate.yaml, if any. */
  function poolProject(cfg?: object): string {
    const cwd = dir("pool-proj");
    fs.mkdirSync(path.join(cwd, ".git"));
    if (cfg) {
      fs.mkdirSync(path.join(cwd, ".claude", "workflows"), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, ".claude", "workflows", "pool-gate.yaml"),
        JSON.stringify(cfg),
      );
    }
    return cwd;
  }
  const CFG = {
    rules: [
      { match: "node -e", threads: "1-2" },
      { match: "npx vitest", deny: "watch mode" },
    ],
  };

  function runPool(cwd: string, command: string, extra: object = {}) {
    return spawnSync(process.execPath, [path.join(plugin, "hooks", "pool-gate.mjs")], {
      env: withPath(empty),
      input: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command, description: "d" },
        cwd,
        ...extra,
      }),
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  it("the pool hook routes a configured heavy command under wf-run, keeping the other input fields", () => {
    const r = runPool(poolProject(CFG), "node -e 1");
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as {
      hookSpecificOutput: {
        hookEventName: string;
        permissionDecision?: string;
        updatedInput: Record<string, string>;
      };
    };
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(out.hookSpecificOutput.updatedInput.description).toBe("d");
    const command = out.hookSpecificOutput.updatedInput.command;
    expect(command).toContain(path.join(plugin, "scripts", "wf-run"));
    expect(command).toContain("--threads 1-2");
    expect(command).toContain("node -e 1");
  });

  it("the pool hook refuses a denied command with its reason", () => {
    const r = runPool(poolProject(CFG), "npx vitest");
    expect(JSON.parse(r.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "pool-gate: watch mode",
      },
    });
  });

  it("in auto mode, with no allow to attach, the pool hook rewrites nothing: the command runs as is", () => {
    const r = runPool(poolProject(CFG), "node -e 1", { permission_mode: "auto" });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(
      "pool-gate: auto mode refuses a rewrite this gate cannot allow — the command runs as is, outside the pool\n",
    );
  });

  it("a project without pool-gate.yaml passes with no output", () => {
    expect(runPool(poolProject(), "node -e 1")).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
  });
});
