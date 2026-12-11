import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Engine, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
let dir = "";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  if (dir) cleanupDir(dir);
});

it("wakes an idle dispatcher exactly once when a held command becomes true", async () => {
  vi.stubEnv("WF_DISPATCHER", "1");
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "setInterval", "clearInterval", "clearTimeout"],
  });
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-hold-wake-")));
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, new Loader(templates, dir, null), new Executor());
  const dispatcher = await engine.start("batch");
  const queue = path.join(dir, "queue.yaml");
  fs.writeFileSync(queue, `batch_size: 2\ntasks:\n  - {id: T1, status: running}\n`);
  await storage.update(dispatcher.sessionId, session => {
    session!.stack[session!.active_frame].current_state = "collect";
    session!.context.queue_file = queue;
    return session;
  });
  await engine.linkAgent(dispatcher.sessionId, "ad111111111111111", "driver");
  const task = await engine.start(
    "batch-task",
    "ad111111111111111",
    dispatcher.sessionId,
    dir,
    undefined,
    { task: "T1" },
  );
  await storage.update(task.sessionId, session => {
    session!.stack[session!.active_frame].current_state = "blocked";
    return session;
  });
  const flag = path.join(dir, "ready");
  await engine.setContext(
    task.sessionId,
    "parent_answer",
    `hold deadline=3h until_cmd: test -e ${flag}`,
  );
  await engine.setContext(task.sessionId, "parent_answer", "");
  // The dispatcher has already received the original answer and is idle at collect.
  await storage.update(dispatcher.sessionId, session => {
    delete session!.context[WAKE_OWED_KEY];
    return session;
  });
  engine.armWatchdog();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(storage.read(dispatcher.sessionId)!.context[WAKE_OWED_KEY]).toBeUndefined();

  fs.writeFileSync(flag, "");
  // No agent or engine call occurs while the condition becomes true.
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  const wake = storage.read(dispatcher.sessionId)!.context[WAKE_OWED_KEY];
  expect(wake, "the satisfied hold must wake the dispatcher without an agent call").toBeTypeOf(
    "string",
  );
  expect(wake).not.toBe("");
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(storage.read(dispatcher.sessionId)!.context[WAKE_OWED_KEY]).toBe(wake);
  expect(engine.getStatus(dispatcher.sessionId).prompt).toContain("reason=hold condition met");
});

it("wakes main once when an agentless dispatcher's hold expires", async () => {
  vi.stubEnv("WF_DISPATCHER", "0");
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "setInterval", "clearInterval", "clearTimeout"],
  });
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-hold-main-")));
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, new Loader(templates, dir, null), new Executor());
  const dispatcher = await engine.start("batch");
  await storage.update(dispatcher.sessionId, session => {
    session!.stack[session!.active_frame].current_state = "collect";
    return session;
  });
  const task = await engine.start("batch-task", undefined, dispatcher.sessionId, dir, undefined, {
    task: "T1",
  });
  await storage.update(task.sessionId, session => {
    session!.stack[session!.active_frame].current_state = "blocked";
    return session;
  });
  await engine.setContext(task.sessionId, "parent_answer", "hold deadline=1m until_cmd: false");
  await engine.setContext(task.sessionId, "parent_answer", "");
  engine.armWatchdog();
  await vi.advanceTimersByTimeAsync(180_000);
  const wake = storage.read(dispatcher.sessionId)!.context.main_wake_owed;
  expect((wake as { message: string }).message).toContain("status(");
  await vi.advanceTimersByTimeAsync(180_000);
  expect(storage.read(dispatcher.sessionId)!.context.main_wake_owed).toEqual(wake);
});
