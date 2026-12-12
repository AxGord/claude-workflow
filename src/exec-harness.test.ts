import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { runExecState } from "./exec-harness.js";
import { runValidateExec } from "./validate-cli.js";

let dir: string;
let bin: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-harness-test-"));
  bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function fake(name: string, command: string): void {
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${command}\n`, { mode: 0o700 });
}

describe("exec-state harness", () => {
  it("uses the wrapper and rendered fixture env to walk an exec success then a nonzero case", async () => {
    const work = path.join(dir, "work");
    fs.mkdirSync(work);
    fake("choose", 'printf "%s\\n" "$PAYLOAD"; printf "%s\\n" "${WF_SESSION_ID}:$TAG" >&2');
    fake("mv", 'printf "%s\\n" "$1" "$2" >> wrapper.trace; exec /bin/mv "$@"');

    const file = path.join(dir, "test.yaml");
    fs.writeFileSync(
      file,
      YAML.stringify({
        name: "test",
        initial: "prepare",
        states: {
          prepare: {
            type: "exec",
            cwd: "{{context.relative}}",
            env: { PAYLOAD: "{{context.payload}}" },
            command: "choose",
            context_set: { picked: "{{stdout_lines.0}}" },
            on_success: "decide",
            on_error: "failed",
          },
          decide: {
            type: "exec",
            cwd: "{{context.relative}}",
            env: { PAYLOAD: "{{context.picked}}" },
            command: "choose; exit 17",
            context_set: { picked: "overwritten" },
            cases: { 0: "unexpected", 17: "retry" },
            default: "failed",
          },
          retry: {
            type: "exec",
            command: "touch unwanted",
            on_success: "failed",
            on_error: "failed",
          },
          unexpected: { terminal: true },
          failed: { terminal: true },
        },
      }),
    );
    const fixture = path.join(dir, "fixture.json");
    const payload = "keep 'quotes'; $(touch unexpected) `literal`";
    const start = { payload, relative: "work", picked: "old" };
    const env = { WORKFLOW_DIR: path.join(dir, "absent") };
    const run = async (state: string, context: Record<string, string>) => {
      fs.writeFileSync(
        fixture,
        JSON.stringify({ bin: "bin", env: { TAG: "fake" }, vars: { context } }),
      );
      const { lines, code } = await runValidateExec([file, state, "--fixture", fixture], env, dir);
      expect(code, lines.join("\n")).toBe(0);
      return JSON.parse(lines[0]) as Awaited<ReturnType<typeof runExecState>>;
    };

    const prepared = await run("prepare", start);
    expect(prepared).toMatchObject({
      target: "decide",
      result: { exit_code: 0, stdout: `${payload}\n`, stderr: "fixture:fake\n" },
      context_set: { picked: payload },
    });
    const decided = await run(prepared.target!, { ...start, ...prepared.context_set });
    expect(decided).toMatchObject({
      target: "retry",
      result: { exit_code: 17, stdout: `${payload}\n` },
      context_set: {},
    });
    expect(Object.keys(decided.context_set)).toEqual([]);
    const trace = fs.readFileSync(path.join(work, "wrapper.trace"), "utf8").trim().split("\n");
    expect(trace).toHaveLength(4);
    for (const index of [0, 2]) {
      expect(trace[index]).toBe(`${trace[index + 1]}.tmp`);
      expect(trace[index + 1]).toMatch(/\.rc$/);
      expect(fs.existsSync(path.dirname(trace[index + 1]))).toBe(false);
    }
    expect(fs.readdirSync(work)).toEqual(["wrapper.trace"]);
    expect(fs.existsSync(path.join(dir, "unwanted"))).toBe(false);
  });

  it("reports 124 and the timeout route when the wrapper and fake command receive TERM", async () => {
    fake(
      "fake-codex",
      'trap \'printf "term\\n" >&2; exit 0\' TERM; printf "started\\n"; sleep 8; exit 99',
    );
    const outcome = await runExecState(
      {
        type: "exec",
        command: "fake-codex",
        timeout: 2000,
        on_timeout: "timed_out",
        cases: { 0: "finished", 143: "signal_exit" },
        default: "failed",
        context_set: { report: "{{stdout}}" },
      },
      { cwd: dir, bin },
    );
    expect(outcome).toMatchObject({
      target: "timed_out",
      result: { exit_code: 124, success: false, stdout: "started\n", error: "Process timed out" },
      context_set: {},
    });
    expect(outcome.result.stderr).toMatch(/^term$/m);
    expect(outcome.context_set).toEqual({});
  });

  it("refuses a background exec before running its command", async () => {
    await expect(
      runExecState({ type: "exec", background: true, command: "touch unwanted" }, { cwd: dir }),
    ).rejects.toThrow("requires a single foreground exec");
    expect(fs.existsSync(path.join(dir, "unwanted"))).toBe(false);
  });
});
