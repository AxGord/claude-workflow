import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { runsHook } from "./test-helpers.js";

type HookConfig = { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
const config = () => JSON.parse(fs.readFileSync("hooks/hooks.json", "utf8")) as HookConfig;

it("passes quietly when a registered Bash tool gate is missing from the installed plugin", () => {
  const { hooks } = config();
  const bashHooks = hooks.PreToolUse.find(entry => entry.matcher === "Bash")!.hooks;
  const gate = bashHooks.find(hook => runsHook(hook.command, "tool-gate"))!;
  expect(gate).toBeDefined();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-plugin-cache-"));
  try {
    const result = spawnSync(gate.command, {
      shell: true,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root },
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "true" } }),
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("runs a present registered hook and preserves its exit status", () => {
  const { hooks } = config();
  const bashHooks = hooks.PreToolUse.find(entry => entry.matcher === "Bash")!.hooks;
  const gate = bashHooks.find(hook => runsHook(hook.command, "tool-gate"))!;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-plugin-cache-"));
  try {
    fs.mkdirSync(path.join(root, "hooks"));
    const script = path.join(root, "hooks", "tool-gate.mjs");
    fs.writeFileSync(script, 'process.stdout.write("ran"); process.exitCode = 2;\n');
    const result = spawnSync(gate.command, {
      shell: true,
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: root },
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("ran");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("passes quietly for every registered command when its script is absent", () => {
  const { hooks } = config();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-plugin-cache-"));
  try {
    for (const rows of Object.values(hooks)) {
      for (const row of rows) {
        for (const hook of row.hooks) {
          const result = spawnSync(hook.command, {
            shell: true,
            env: { ...process.env, CLAUDE_PLUGIN_ROOT: root },
            encoding: "utf8",
          });
          expect(result.status, hook.command).toBe(0);
          expect(result.stderr, hook.command).toBe("");
        }
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
