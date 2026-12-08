import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { buildApp } from "./dashboard.js";
import { Engine } from "./engine.js";
import type { ActionResult } from "./types.js";
import type { Storage } from "./storage.js";
import { cleanupDir, createTestEngine } from "./test-helpers.js";
import { registerTools } from "./tools.js";

it("sessions, status and the dashboard API show the current wait and hide it after retry", async () => {
  const { engine, storage, loader, executor, dir } = createTestEngine({
    task: {
      initial: "start",
      states: {
        start: { prompt: "Start", transitions: { wait: "codex_wait" } },
        codex_wait: {
          type: "exec",
          command: "exit 1",
          on_success: "codex_run_wait",
          on_error: "end",
        },
        codex_run_wait: { prompt: "Running", transitions: { done: "end" } },
        end: { terminal: true, outcome: "complete" },
      },
    },
  });
  const handlers = new Map<string, (args: object) => Promise<{ content: { text: string }[] }>>();
  const mcp = {
    registerTool: (name: string, _cfg: unknown, handler: never) => handlers.set(name, handler),
  };
  const uptime = vi.spyOn(os, "uptime").mockReturnValue(3600);
  const restarted = new Engine(storage, loader, executor);
  const adoption = vi.spyOn(restarted, "adoptOrphanedExec");
  let finishWait!: (result: ActionResult) => void;
  const wait = new Promise<ActionResult>(resolve => {
    finishWait = resolve;
  });
  const adoptRun = vi.spyOn(executor, "adopt").mockReturnValue(wait);
  registerTools(mcp as never, restarted, {} as never, loader, storage);
  const server = buildApp(storage as unknown as Storage, loader).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const { sessionId } = await engine.start("task", undefined, undefined, dir);
    const line =
      "codex limit wait: execute — first 2100-01-01T14:25:00.000Z, second reset not reported; retry 2100-01-01T14:25:00.000Z";
    const saved = storage.read(sessionId)!;
    await storage.write(sessionId, {
      ...saved,
      stack: [{ ...saved.stack[0], current_state: "codex_wait" }],
      context: {
        ...saved.context,
        codex_limit_wait: line,
        codex_retry_at: "2100-01-01T14:25:00.000Z",
      },
      running_exec: {
        frame: 0,
        state: "codex_wait",
        pgid: 0,
        boot_ms: 0,
        started_at: new Date().toISOString(),
        rc: path.join(dir, "wait.rc"),
        out: path.join(dir, "wait.out"),
        err: path.join(dir, "wait.err"),
      },
    });
    const status = async () =>
      (await handlers.get("status")!({ session_id: sessionId, full: true })).content[0].text;
    const sessions = async () => (await handlers.get("sessions")!({ all: true })).content[0].text;
    const dashboard = async () =>
      (await (await fetch(`http://127.0.0.1:${port}/api/sessions`)).json()) as {
        codexWait?: string;
      }[];
    expect(await sessions()).toContain(line);
    expect((await dashboard())[0].codexWait).toBe(line);
    let firstStatus: string | undefined;
    const firstCall = status().then(text => {
      firstStatus = text;
    });
    try {
      await vi.waitFor(() => {
        expect(adoptRun).toHaveBeenCalledOnce();
        expect(firstStatus).toContain(line);
      });
      expect(await status()).toContain(line);
      expect(adoption).toHaveBeenCalledOnce();
    } finally {
      finishWait({ type: "exec", success: true, exit_code: 0, stdout: "", stderr: "" });
      await firstCall;
      await adoption.mock.results[0]?.value;
    }
    expect(await status()).not.toContain(line);
    expect(await sessions()).not.toContain(line);
    expect((await dashboard())[0].codexWait).toBeUndefined();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    uptime.mockRestore();
    cleanupDir(dir);
  }
});
