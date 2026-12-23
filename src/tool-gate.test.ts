import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { barePath, shellPath } from "./test-posix-shell.js";
import { runsHook } from "./test-helpers.js";

const root = fileURLToPath(new URL("../", import.meta.url));
// The payload contains the fixture cwd. Keep it independent of TMPDIR (which can include ".hx"); Windows has no /tmp.
const tmp = fs.mkdtempSync(
  path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "wf-tools-"),
);
const built = path.join(tmp, "built");
const fixtures: string[] = [];

beforeAll(async () => {
  await build({
    entryPoints: [
      path.join(root, "src/tool-gate-hook.ts"),
      path.join(root, "src/codex-gate-hook.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    outdir: built,
    logLevel: "silent",
  });
});

afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DENY = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "Use the language tool to read this file",
  },
};

const CONTEXT = {
  hookSpecificOutput: {
    hookEventName: "SubagentStart",
    additionalContext: "Load the language skill",
  },
};

function fixture() {
  const project = fs.mkdtempSync(path.join(tmp, "project-"));
  fixtures.push(project);
  const bin = path.join(project, "tools on PATH");
  fs.mkdirSync(bin);
  const trace = path.join(project, "trace");
  const received = path.join(project, "payload");
  const env = {
    PATH: barePath(bin),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CEILING_DIRECTORIES: tmp,
    TRACE: trace,
    RECEIVED: received,
    STATE_DIR: path.join(project, "state"),
    WORKFLOW_DIR: path.join(project, "workflows"),
    HOME: project,
  };
  const plugin = path.join(project, "plugin");
  fs.mkdirSync(path.join(plugin, "build"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
  for (const file of [
    "hooks/tool-gate.mjs",
    "hooks/codex-gate.mjs",
    "hooks/hook-lib.mjs",
    "scripts/language-tools.sh",
    "scripts/scan-project.sh",
  ]) {
    fs.mkdirSync(path.dirname(path.join(plugin, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(plugin, file));
  }
  for (const file of ["tool-gate-hook.js", "codex-gate-hook.js"])
    fs.copyFileSync(path.join(built, file), path.join(plugin, "build", file));

  function script(name: string, body: string) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  function tool(name = "apq") {
    script(
      name,
      [
        'printf "%s %s %s\\n" "${0##*/}" "$1" "$2" >> "$TRACE"',
        'case "$1:$2" in',
        '  gate-hook:--probe) echo "probe noise" >&2; exit "${PROBE_STATUS:-0}" ;;',
        // the menu's probe names no file, so it must name the language, as apq requires
        "  probe:--lang) exit 0 ;;",
        '  gate-hook:) /bin/cat > "$RECEIVED"',
        '    printf "%s" "$ANSWER"',
        '    if [ -n "$RUN_STATUS" ]; then printf "tool error\\nmore details\\n" >&2; fi',
        '    exit "${RUN_STATUS:-0}" ;;',
        "esac",
        "exit 1",
      ].join("\n"),
    );
  }
  function runHook(payload: string, extra: NodeJS.ProcessEnv = {}, hook = "tool-gate.mjs") {
    return spawnSync(process.execPath, [path.join(plugin, "hooks", hook)], {
      cwd: project,
      env: { ...env, ...extra },
      encoding: "utf8",
      input: payload,
      timeout: 10000,
    });
  }
  const payload = (command: string) => ({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    cwd: project,
  });
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  return { bin, env, payload, plugin, project, received, runHook, script, tool, trace };
}

describe("tool read gate", () => {
  it("relays a deny and sends the original payload to the tool", () => {
    const f = fixture();
    f.tool();
    const input = JSON.stringify(f.payload("cat src/A.hx"), null, 2) + "\n";
    const result = f.runHook(input, { ANSWER: JSON.stringify(DENY) });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(DENY);
    expect(fs.readFileSync(f.received, "utf8")).toBe(input);
  });

  it.each(["", "{}"])("relays a pass (%j)", answer => {
    const f = fixture();
    f.tool();
    const input = JSON.stringify(f.payload("rg target src"));
    const result = f.runHook(input, { ANSWER: answer });
    expect(result).toMatchObject({ status: 0, stdout: answer ? "{}\n" : "", stderr: "" });
    expect(fs.readFileSync(f.received, "utf8")).toBe(input);
  });

  it.each([
    { ANSWER: JSON.stringify(DENY), RUN_STATUS: "7" },
    { ANSWER: "malformed output", RUN_STATUS: "0" },
  ])("lets a failed delegate pass with one diagnostic (%j)", extra => {
    const f = fixture();
    f.tool();
    const result = f.runHook(JSON.stringify(f.payload("grep target src")), extra);
    expect(result).toMatchObject({ status: 0, stdout: "" });
    expect(result.stderr).toMatch(/^tool-gate: apq gate-hook failed .*call passes this gate\n$/);
  });

  it.each(["tool-gate.mjs", "codex-gate.mjs"])("discards a delegate rewrite in %s", hook => {
    const f = fixture();
    f.tool();
    const answer = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { command: "cat src/B.hx" },
      },
    };
    const result = f.runHook(
      JSON.stringify(f.payload("cat src/A.hx")),
      {
        ANSWER: JSON.stringify(answer),
      },
      hook,
    );
    expect(result).toMatchObject({
      status: 0,
      stdout: "",
      stderr:
        "tool-gate: apq gate-hook failed (updatedInput is not supported) — call passes this gate\n",
    });
  });

  it.each(["tool-gate.mjs", "codex-gate.mjs"])(
    "reports a stderr-only delegate failure in %s",
    hook => {
      const f = fixture();
      f.tool();
      const result = f.runHook(
        JSON.stringify(f.payload("grep target src")),
        { RUN_STATUS: "0" },
        hook,
      );
      expect(result).toMatchObject({
        status: 0,
        stdout: "",
        stderr: "tool-gate: apq gate-hook failed (tool error) — call passes this gate\n",
      });
    },
  );

  it("returns immediately without an installed or capable tool", () => {
    const f = fixture();
    const trap = 'echo "unexpected subprocess" >> "$TRACE"; exit 1';
    fs.unlinkSync(path.join(f.bin, "node"));
    f.script("node", trap);
    const input = JSON.stringify(f.payload("grep target src"));
    expect(f.runHook(input)).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(fs.existsSync(f.trace)).toBe(false);
    f.tool();
    expect(f.runHook(input, { PROBE_STATUS: "1" })).toMatchObject({
      status: 0,
      stdout: "",
      stderr: "",
    });
    expect(fs.readFileSync(f.trace, "utf8")).toBe("apq gate-hook --probe\n");
  });

  it("spawns nothing for unrelated payloads even when TMPDIR contains .hx", () => {
    const f = fixture();
    f.tool();
    const trap = 'echo "unexpected subprocess" >> "$TRACE"; exit 1';
    fs.unlinkSync(path.join(f.bin, "node"));
    for (const name of ["node", "cat", "dirname", "grep"]) f.script(name, trap);
    const tmpdir = path.join(f.project, "cache.hx");
    fs.mkdirSync(tmpdir);
    const result = f.runHook(JSON.stringify(f.payload("ls -la && git status")), {
      PATH: f.bin,
      TMPDIR: tmpdir,
    });
    expect(result).toMatchObject({ status: 0, stdout: "", stderr: "" });
    expect(fs.existsSync(f.trace)).toBe(false);
  });

  it("dispatches the Grep tool and SubagentStart without a named extension", () => {
    const f = fixture();
    f.tool();
    const grep = { ...f.payload(""), tool_name: "Grep", tool_input: { pattern: "x", path: "src" } };
    const subagent = { hook_event_name: "SubagentStart", cwd: f.project };
    for (const [payload, answer] of [
      [grep, DENY],
      [subagent, CONTEXT],
    ]) {
      expect(
        JSON.parse(f.runHook(JSON.stringify(payload), { ANSWER: JSON.stringify(answer) }).stdout),
      ).toEqual(answer);
    }
  });

  it("uses the registered extensions and keeps a deny alongside other tool answers", () => {
    const f = fixture();
    const menu = path.join(f.plugin, "scripts/language-tools.sh");
    fs.writeFileSync(
      menu,
      fs
        .readFileSync(menu, "utf8")
        .replace(/^language_tools='([^']*)'/m, "language_tools='$1 dsl:reader-cli'"),
    );
    f.tool();
    const note = {
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "Reader suggestion" },
    };
    f.script(
      "reader-cli",
      [
        '[ "$1" = gate-hook ] || exit 1',
        '[ "$2" = --probe ] && exit 0',
        '/bin/cat > "$RECEIVED"',
        `printf '%s' '${JSON.stringify(note)}'`,
      ].join("\n"),
    );
    const result = f.runHook(JSON.stringify(f.payload("cat src/main.dsl")), {
      ANSWER: JSON.stringify(DENY),
    });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      hookSpecificOutput: { ...DENY.hookSpecificOutput, additionalContext: "Reader suggestion" },
    });
  });

  it("passes with one diagnostic when the hook build is missing", () => {
    const f = fixture();
    f.tool();
    fs.unlinkSync(path.join(f.plugin, "build/tool-gate-hook.js"));
    const result = f.runHook(JSON.stringify(f.payload("cat A.hx")));
    expect(result).toMatchObject({ status: 0, stdout: "" });
    expect(result.stderr).toMatch(/^tool-gate: .*missing \(npm run build\) — call passes as is\n$/);
  });

  it("routes Codex Bash through the same gate", () => {
    const f = fixture();
    f.tool();
    const input = JSON.stringify(f.payload("cat A.hx"));
    const result = f.runHook(input, { ANSWER: JSON.stringify(DENY) }, "codex-gate.mjs");
    expect(result).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual(DENY);
  });

  it("registers the hook for Bash, Grep and SubagentStart", () => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(root, "hooks/hooks.json"), "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
    };
    const linked = (event: string) =>
      hooks[event].filter(row => row.hooks.some(hook => runsHook(hook.command, "tool-gate")));
    expect(linked("PreToolUse").map(row => row.matcher)).toEqual(["Bash", "Grep"]);
    expect(linked("SubagentStart")).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "hooks/tool-gate.mjs"))).toBe(true);
  });
});

it("advertises a capable gate in the language menu and keeps the skill availability marker", () => {
  const f = fixture();
  f.tool();
  const source = path.join(f.project, "src");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "A.hx"), "class A {}\n");
  const scan = (probeStatus: string) =>
    spawnSync(shellPath(), [path.join(f.plugin, "scripts/scan-project.sh"), source], {
      env: { ...f.env, PROBE_STATUS: probeStatus },
      encoding: "utf8",
    });
  expect(scan("0")).toMatchObject({
    status: 0,
    stdout: "hx: 1 files (gate: apq gate-hook) (apq OK)\n",
  });
  expect(scan("1")).toMatchObject({ status: 0, stdout: "hx: 1 files (apq OK)\n" });
  fs.unlinkSync(path.join(f.bin, "apq"));
  expect(scan("0")).toMatchObject({ status: 0, stdout: "hx: 1 files (apq missing)\n" });
});
