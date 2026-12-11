import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { Engine, MAIN_WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Pool } from "./pool.js";
import { isPidAlive } from "./process.js";
import { render } from "./template.js";
import { cleanupDir, createTestEngine } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const workflow = parse(
  fs.readFileSync(new URL("../.claude/workflows/engine-task.yaml", import.meta.url), "utf8"),
) as { states: { codex_wait: { command: string; env: Record<string, string> } } };

it.each([
  {
    name: "probes twice before the reported reset when one account omits its reset",
    secondReportsReset: false,
    firstResetHours: 96,
    expectedProbes: ["limited", "OK"],
  },
  {
    name: "waits for the earliest reset without probing when every account reports a reset",
    secondReportsReset: true,
    firstResetHours: 1,
    expectedProbes: [],
  },
  {
    name: "uses the reset before the first probe",
    secondReportsReset: false,
    firstResetHours: 0.25,
    expectedProbes: [],
  },
])("$name", ({ secondReportsReset, firstResetHours, expectedProbes }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-wait-probes-"));
  try {
    const { command, env } = workflow.states.codex_wait;
    const started = Date.now();
    const reset = new Date(started + firstResetHours * 3600000).toISOString();
    const secondReset = secondReportsReset
      ? new Date(started + 2 * 3600000).toISOString()
      : "reset not reported";
    const wt = path.join(root, "worktree");
    const vars = {
      session_id: "wait-test",
      context: {
        wt,
        codex_chain: [
          { account: "w1", model: "codex:gpt-test", effort: "medium" },
          { account: "w2", model: "codex:gpt-test", effort: "medium" },
        ],
        codex_retry_at: reset,
        codex_limit_wait: `codex limit wait: execute — w1 ${reset}, w2 ${secondReset}; retry ${reset}`,
      },
    };
    fs.mkdirSync(wt);
    fs.mkdirSync(`${wt}-logs`);
    fs.mkdirSync(path.join(root, "scripts"));
    // Record requested sleeps without waiting. The first probe stays limited and the second recovers.
    fs.writeFileSync(
      path.join(root, "scripts/wf-codex"),
      `#!/bin/sh
if [ "$1" = --wait-reset ]; then
  printf 'wait %s\\n' "$2" >&2
  exit 0
fi
if [ "$1" != --chain ] || [ "$2" != "$CHAIN" ]; then exit 2; fi
if [ "$3" != --probe-until ] || [ "$4" != "$RESET" ]; then exit 2; fi
if [ ! -e "$MARKER" ]; then
  touch "$MARKER" || exit 1
  echo 'probe w2 limited' >&2
  exit 76
fi
echo 'probe w2 OK' >&2
exit 0
`,
      { mode: 0o755 },
    );
    const result = spawnSync("sh", ["-c", command], {
      cwd: wt,
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        WF_PLUGIN_ROOT: root,
        MARKER: path.join(root, "first-probe"),
        ...Object.fromEntries(
          Object.entries(env).map(([name, value]) => [name, render(value, vars)]),
        ),
      },
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    const calls = result.stderr.trim().split("\n");
    const probes = calls
      .filter(call => call.startsWith("probe w2 "))
      .map(call => call.slice("probe w2 ".length));
    expect(probes, `wf-codex calls:\n${result.stderr}`).toEqual(expectedProbes);
    if (expectedProbes.length === 0) {
      expect(calls).toEqual([`wait ${reset}`]);
    } else {
      expect(calls).toEqual([
        expect.stringMatching(/^wait /),
        "probe w2 limited",
        expect.stringMatching(/^wait /),
        "probe w2 OK",
      ]);
      const firstProbeAt = Date.parse(calls[0].slice("wait ".length));
      const secondProbeAt = Date.parse(calls[2].slice("wait ".length));
      expect(firstProbeAt - started).toBeGreaterThanOrEqual(30 * 60000);
      expect(firstProbeAt - started).toBeLessThan(31 * 60000);
      expect(secondProbeAt).toBeLessThan(Date.parse(reset));
    }
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

it.each(["retry", "abort", "retry outside a wait"])(
  "handles %s for the Codex sleeper",
  async action => {
    const { dir, storage, loader } = createTestEngine({
      task: {
        initial: "start",
        states: {
          start: { prompt: "Start", transitions: { wait: "codex_wait" } },
          codex_wait: {
            type: "exec",
            command: 'echo "$$" > sleeper.pid; exec sleep 15',
            on_success: "retry_chain",
            on_error: "blocked",
            context_set: { codex_retry_at: "", codex_limit_wait: "" },
          },
          retry_chain: { prompt: "Retry the chain", transitions: { done: "end" } },
          blocked: { prompt: "Blocked", transitions: { done: "end" } },
          end: { terminal: true },
        },
      },
    });
    const executor = new Executor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
    const engine = new Engine(storage, loader, executor);
    type Reply = { content: { text: string }[]; isError?: boolean };
    const handlers = new Map<string, (args: object) => Promise<Reply>>();
    registerTools(
      {
        registerTool: (name: string, _cfg: unknown, handler: never) => handlers.set(name, handler),
      } as never,
      engine,
      {} as never,
      loader,
      storage,
    );
    const uptime = vi.spyOn(os, "uptime").mockReturnValue(3600);
    const reset = new Date(Date.now() + 4 * 86400000).toISOString();
    const { sessionId } = await engine.start("task", undefined, undefined, dir, undefined, {
      task: "T1",
    });
    const answer = () =>
      handlers.get("context_set")!({ session_id: sessionId, key: "parent_answer", value: "retry" });
    const aborted = () =>
      handlers.get("abort")!({ session_id: sessionId, caller_session_id: sessionId });
    let running: Promise<unknown> | undefined;
    try {
      if (action === "retry outside a wait") {
        const refused = await answer();
        expect(refused.isError).toBe(true);
        expect(refused.content[0].text).toContain("retry refused");
        return;
      }
      await engine.setContext(sessionId, "codex_retry_at", reset);
      await engine.setContext(
        sessionId,
        "codex_limit_wait",
        `codex limit wait: execute — w1 ${reset}; retry ${reset}`,
      );
      running = engine.serializeSession(sessionId, () => engine.transition(sessionId, "wait"));
      void running.catch(() => undefined);
      const pidFile = path.join(dir, "sleeper.pid");
      await vi.waitFor(() => {
        expect(storage.read(sessionId)?.running_exec?.state).toBe("codex_wait");
        expect(fs.existsSync(pidFile)).toBe(true);
      });
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      expect(isPidAlive(pid)).toBe(true);
      if (action === "retry") {
        expect((await answer()).content[0].text).toContain("retry requested");
        expect(await running).toMatchObject({ currentStateName: "retry_chain" });
        expect(storage.read(sessionId)?.history.at(-1)).toMatchObject({
          from: "codex_wait",
          to: "retry_chain",
          detail: "parent requested Codex retry",
        });
        expect(storage.read(sessionId)?.context.parent_answer).toBeUndefined();
      } else {
        expect((await aborted()).content[0].text).toContain("aborted");
        await expect(running).rejects.toThrow("ended while its action state ran");
        expect(storage.read(sessionId)?.outcome).toBe("abandoned");
      }
      expect(storage.read(sessionId)?.running_exec).toBeUndefined();
      await vi.waitFor(() => expect(isPidAlive(pid)).toBe(false));
    } finally {
      if (storage.read(sessionId)?.stack.length) await engine.abort(sessionId);
      await running?.catch(() => undefined);
      uptime.mockRestore();
      cleanupDir(dir);
    }
  },
);

it("wakes the dispatcher for a long wait once and stops listing it after handoff", async () => {
  const { dir, storage, loader, engine, executor } = createTestEngine({
    batch: {
      initial: "collect",
      states: {
        collect: { prompt: "{{stale_sessions}}", transitions: { done: "end" } },
        end: { terminal: true },
      },
    },
    task: {
      initial: "start",
      states: {
        start: { prompt: "Start", transitions: { wait: "codex_wait" } },
        codex_wait: { type: "exec", command: "true", on_success: "end", on_error: "end" },
        end: { terminal: true },
      },
    },
  });
  try {
    const dispatcher = (await engine.start("batch", undefined, undefined, dir)).sessionId;
    const task = (await engine.start("task", undefined, dispatcher, dir, undefined, { task: "T1" }))
      .sessionId;
    const now = Date.now();
    const reset = new Date(now + 4 * 86400000).toISOString();
    const line = `codex limit wait: execute — w1 ${reset}, w2 reset not reported; retry ${reset}`;
    await storage.update(task, session => ({
      ...session!,
      stack: [
        { ...session!.stack[0], current_state: "codex_wait", state_visits: { codex_wait: 1 } },
      ],
      context: { ...session!.context, codex_retry_at: reset, codex_limit_wait: line },
    }));
    expect(await engine.watchdogPass(Date.parse(reset) - 3600000)).toEqual([]);
    expect(await engine.watchdogPass(now)).toEqual([dispatcher]);
    expect(storage.read(dispatcher)?.context[MAIN_WAKE_OWED_KEY]).toBeDefined();
    const notice = `${task}-0-1`;
    expect(engine.getStatus(dispatcher).prompt).toContain(
      `CODEX-WAIT task=T1 session=${task} notice=${notice}: ${line}`,
    );
    expect(await engine.watchdogPass(now + 60000)).toEqual([]);
    await engine.setContext(dispatcher, "codex_waits_handed", notice);
    const restarted = new Engine(storage, loader, executor);
    expect(restarted.getStatus(dispatcher).prompt).not.toContain("CODEX-WAIT");
    expect(await restarted.watchdogPass(now + 120000)).toEqual([]);
    expect(storage.read(task)?.stack[0].current_state).toBe("codex_wait");
  } finally {
    cleanupDir(dir);
  }
});
