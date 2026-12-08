import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { markQueue } from "./queue.js";
import { Storage } from "./storage.js";
import { cleanupDir, createFixtureDir } from "./test-helpers.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

async function freedSlot(crashAfterDispatch = false) {
  vi.spyOn(os, "uptime").mockReturnValue(1000);
  const command = `"${path.resolve("scripts/wf-queue")}" "$QUEUE" --explain`;
  const dir = createFixtureDir({
    disp: {
      initial: "collect",
      states: {
        collect: { prompt: "collect", transitions: { slot_free: "pick" } },
        pick: {
          type: "exec",
          command,
          env: { QUEUE: "{{context.queue_file}}" },
          cases: { "0": "dispatch", "10": "collect" },
          default: "error",
        },
        dispatch: { prompt: "dispatch", transitions: { dispatched: "collect" } },
        error: { prompt: "error", transitions: { end: "finished" } },
        finished: { terminal: true, outcome: "complete" },
      },
    },
    task: {
      initial: "work",
      states: {
        work: { prompt: "work", transitions: { done: "finished" } },
        finished: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(dir);
  const queue = path.join(dir, "queue.txt");
  fs.writeFileSync(
    queue,
    `batch_size: 1\ntasks:\n  - {id: A, status: running, difficulty: 3, workflow: task, repo: ${dir}}\n  - {id: B, status: pending, difficulty: 3, workflow: task, repo: ${dir}}\n`,
  );
  const stateDir = path.join(dir, "state");
  const storage = new Storage(stateDir);
  const engine = new Engine(storage, new Loader(null, dir, null), new Executor());
  const dispatcher = (
    await engine.start("disp", undefined, undefined, dir, undefined, { queue_file: queue })
  ).sessionId;
  const child = (await engine.start("task", undefined, dispatcher, dir, undefined, { task: "A" }))
    .sessionId;
  await engine.setContext(dispatcher, "tasks", `A=${child}`);
  await markQueue(queue, "A", "done");
  const crash = new Error("simulated crash after persisting dispatch");
  if (crashAfterDispatch) {
    const stopAfterDispatch = (id: string) => {
      if (id !== dispatcher) return;
      const current = storage.read(id);
      if (current?.stack[current.active_frame]?.current_state === "dispatch") throw crash;
    };
    const write = storage.write.bind(storage);
    const update = storage.update.bind(storage);
    vi.spyOn(storage, "write").mockImplementation(async (id, state) => {
      stopAfterDispatch(id);
      return write(id, state);
    });
    vi.spyOn(storage, "update").mockImplementation(async (id, change) => {
      stopAfterDispatch(id);
      return update(id, change);
    });
  }
  try {
    await engine.transition(child, "done");
  } catch (error) {
    if (error !== crash) throw error;
  }
  const state = new Storage(stateDir, { eventLog: false }).read(dispatcher)!;
  const tasks = (
    parse(fs.readFileSync(queue, "utf8")) as { tasks: { id: string; status: string }[] }
  ).tasks;
  expect(tasks.find(t => t.id === "B")?.status).toBe("running");
  expect(state.stack[state.active_frame].current_state).toBe("dispatch");
  expect(storage.readAll().filter(s => s.stack.length > 0 && s.context.task === "B")).toHaveLength(
    0,
  );
  console.log(
    `freed slot: B=${tasks.find(t => t.id === "B")?.status}, dispatcher=dispatch, tasks=${JSON.stringify(state.context.tasks)}, wake_owed=${JSON.stringify(state.context.wake_owed)}`,
  );
  return { engine, dispatcher, state, storage, dir };
}

it("owes a wake when a freed slot pick admits a line", async () => {
  const { state } = await freedSlot();
  expect(state.context.wake_owed).toBeTruthy();
});

it("persists the wake with dispatch even if the next write cannot run", async () => {
  const { state } = await freedSlot(true);
  expect(state.context.wake_owed).toBeTruthy();
});

it("refuses dispatched while an admitted line has no task session", async () => {
  const { engine, dispatcher, storage } = await freedSlot();
  let error: unknown;
  try {
    await engine.transition(dispatcher, "dispatched", undefined, { tasks: "" });
  } catch (e) {
    error = e;
  }
  const state = storage.read(dispatcher)!;
  const message = error instanceof Error ? error.message : "";
  console.log(
    `empty dispatched: ${message || "accepted"}, dispatcher=${state.stack[state.active_frame].current_state}`,
  );
  expect(message).toMatch(/B/);
  expect(message).toMatch(/start/i);
});

it("accepts dispatched once the admitted line has an active session", async () => {
  const { engine, dispatcher, storage, dir } = await freedSlot();
  await expect(
    engine.transition(dispatcher, "dispatched", undefined, { tasks: "changed" }),
  ).rejects.toThrow(/B/);
  expect(storage.read(dispatcher)!.context.tasks).toBe("");
  const child = await engine.start("task", undefined, dispatcher, dir, undefined, { task: "B" });
  await engine.transition(dispatcher, "dispatched", undefined, { tasks: `B=${child.sessionId}` });
  expect(storage.read(dispatcher)!.stack[0].current_state).toBe("collect");
});
