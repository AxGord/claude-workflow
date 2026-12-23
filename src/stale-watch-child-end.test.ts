// ENG-STALE-WATCH-FIRES-AT-CHILD-END: a task session at a spawn state makes no engine call while its child (the
// worker session) runs. The child's end must not turn that wait into a stale hand-back before the driver has acted on
// the worker's report. A worker agent linked to the task itself counts for as long as the state may be silent.
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { handbacksOf } from "./handback.js";
import { Loader } from "./loader.js";
import { addQueueLine, markQueue } from "./queue.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { TrustStore } from "./trust.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const root = resolve(__dirname, "..");
const DISPATCHER = "ad111111111111111";
const T0 = Date.parse("2026-12-23T02:00:00.000Z");
const HOUR = 3600 * 1000;
/** The child's run: past the spawn state's 30 min stale_after and the queue's default task limit. */
const CHILD_RUN = 4 * HOUR;
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "wf-stale-child-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(scratch);
});

const PIPELINE = `name: pipeline
description: a task pipeline that waits for its worker
initial: work_spawn
states:
  work_spawn:
    prompt: Spawn one worker and wait for its report.
    transitions:
      worker_done: done
  done:
    prompt: Done.
    terminal: true
`;

const WORKER = `name: worker
description: the worker's own session
initial: work
states:
  work:
    prompt: Do the work.
    transitions:
      finished: done
  done:
    prompt: Done.
    terminal: true
`;

/** A dispatcher at `collect` over `header`'s queue and its task session at `work_spawn`, both written at `T0`. */
async function waitingTask(header = "", context: Record<string, unknown> = {}) {
  const project = join(scratch, "workflows");
  mkdirSync(project);
  writeFileSync(join(project, "pipeline.yaml"), PIPELINE);
  writeFileSync(join(project, "worker.yaml"), WORKER);
  const storage = new InMemoryStorage();
  const loader = new Loader(
    join(root, "templates"),
    join(scratch, "global"),
    project,
    new TrustStore(join(scratch, "trusted-workflows.json")),
  );
  const engine = new Engine(storage, loader, new Executor());

  const queue = join(scratch, "queue.yaml");
  writeFileSync(queue, `batch_size: 2\n${header}tasks: []\n`);
  await addQueueLine(queue, {
    id: "T1",
    status: "pending",
    difficulty: 3,
    touches: ["src/engine.ts"],
    text: "the line",
  });
  await markQueue(queue, "T1", "running", undefined, { force: "test" });

  const disp = await engine.start("batch");
  const dcur = storage.read(disp.sessionId)!;
  dcur.stack[dcur.active_frame].current_state = "collect";
  dcur.context.queue_file = queue;
  dcur.context.task_workflow = "pipeline";
  await storage.write(disp.sessionId, dcur);
  await engine.linkAgent(disp.sessionId, DISPATCHER, "driver");

  const task = await engine.start("pipeline", DISPATCHER, disp.sessionId, scratch, undefined, {
    task: "T1",
    queue_file: queue,
    ...context,
  });
  await engine.linkAgent(task.sessionId, "a1111111111111111", "driver");

  /** The stale hand-backs the watcher has recorded for the task, after a pass `later` ms after `T0 + CHILD_RUN`. */
  const staleHandbacks = async (later: number) => {
    vi.setSystemTime(T0 + CHILD_RUN + later);
    await engine.watchdogPass(Date.now());
    return handbacksOf(storage.read(disp.sessionId)!.context)
      .map(h => h.text)
      .filter(t => t.includes(`session=${task.sessionId} reason=stale`));
  };
  return { engine, storage, task: task.sessionId, staleHandbacks };
}

/** `waitingTask` whose child session ran `CHILD_RUN` and has just ended. */
async function childJustEnded() {
  const f = await waitingTask();
  const child = await f.engine.start("worker", undefined, f.task, scratch);
  await f.engine.linkAgent(child.sessionId, "a2222222222222222", "worker");

  vi.setSystemTime(T0 + CHILD_RUN);
  await f.engine.transition(child.sessionId, "finished");
  expect(f.storage.read(child.sessionId)!.stack).toHaveLength(0);
  expect(f.storage.read(f.task)!.stack[0].current_state).toBe("work_spawn");
  return f;
}

it("the end of a long child raises no stale NEEDS-PARENT for the parent that waited on it", async () => {
  const f = await childJustEnded();
  // the worker's report is on its way to the driver: a few seconds, no engine call on the parent yet
  expect(await f.staleHandbacks(5000)).toEqual([]);
});

it("a parent that then sees no call for stale_after still raises one, timed from the child's end", async () => {
  const f = await childJustEnded();
  const ended = new Date(T0 + CHILD_RUN).toISOString();
  expect(await f.staleHandbacks(2 * HOUR)).toEqual([
    expect.stringContaining(`no engine call since ${ended} state=work_spawn`),
  ]);
});

/** A task whose linked worker agent wrote last `silent` ms ago, past the queue's 10 min task limit. */
async function linkedWorkerSilent(silent: number) {
  const wt = join(scratch, "wt");
  mkdirSync(wt);
  writeFileSync(join(wt, "out.txt"), "the report\n");
  const f = await waitingTask("stale_task_after: 10\n", { wt });
  await f.engine.linkAgent(f.task, "a2222222222222222", "worker");
  const last = new Date(T0 + CHILD_RUN - silent);
  utimesSync(join(wt, "out.txt"), last, last);
  utimesSync(wt, last, last);
  return f;
}

it("a linked worker heard within stale_after counts, though past the task limit", async () => {
  const f = await linkedWorkerSilent(20 * 60 * 1000);
  expect(await f.staleHandbacks(0)).toEqual([]);
});

it("a linked worker silent for longer than stale_after does not", async () => {
  const f = await linkedWorkerSilent(40 * 60 * 1000);
  expect(await f.staleHandbacks(0)).toEqual([expect.stringContaining("state=work_spawn")]);
});
