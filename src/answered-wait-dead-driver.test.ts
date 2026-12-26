import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine, MAIN_WAKE_OWED_KEY, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { addQueueLine, markQueue, pickQueue, readQueue } from "./queue.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, createFixtureDir } from "./test-helpers.js";

// ENG-ANSWERED-WAIT-DEAD-DRIVER: an owner-answered wait sat for hours behind a driver that had ended, while the
// stale sweep read the worker's earlier writes as "wait". The workflow module's send now says whether the driver got
// the wake; a driver that did not, or that got it and did nothing, is `driver gone: re-spawn`, never `wait`.

const MIN = 60 * 1000;
const DRIVER = "a1d00000000000001";
const WORKER = "a2e00000000000002";
const DISPATCHER = "a9d00000000000009";
const OWNER = "main-conversation";
const dirs: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const WORKFLOWS = {
  campaign: {
    initial: "collect",
    states: {
      collect: { prompt: "collect", transitions: { done: "end" } },
      end: { terminal: true, outcome: "complete" },
    },
  },
  task: {
    initial: "work",
    driver: { model: "haiku", effort: "medium", prompt_ref: "task-driver" },
    states: {
      work: { prompt: "work", transitions: { done: "hold" } },
      hold: {
        prompt: "owner review",
        human: { question: "Proceed?" },
        transitions: { go: "apply" },
      },
      apply: { prompt: "apply", transitions: { done: "end" } },
      end: { terminal: true, outcome: "complete" },
    },
  },
};

/** A dispatched task at its human wait: its driver and worker linked, its worktree written five minutes ago. */
async function waiting(options: { dispatcher?: boolean; atWork?: boolean } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-answered-dead-")));
  dirs.push(dir);
  spawnSync("git", ["init", "-q", dir]);
  const queue = path.join(dir, "queue.yaml");
  fs.writeFileSync(queue, "batch_size: 1\ntasks: []\n");
  await addQueueLine(queue, { id: "A", status: "pending", difficulty: 3, text: "work" });
  await markQueue(queue, "A", "running", undefined, { force: "test" });

  const stateDir = path.join(dir, "state");
  const storage = new Storage(stateDir, { eventLog: false });
  const loaderDir = createFixtureDir(WORKFLOWS);
  dirs.push(loaderDir);
  const engine = new Engine(storage, new Loader(null, loaderDir, null), new Executor());

  // The task's worktree: its only write is the worker's, five minutes before the answer.
  const wt = path.join(dir, "wt");
  fs.mkdirSync(wt);
  const written = path.join(wt, "result.txt");
  fs.writeFileSync(written, "done\n");

  const campaign = await engine.start("campaign", undefined, undefined, dir, undefined, {
    queue_file: queue,
    task_workflow: "task",
  });
  if (options.dispatcher) {
    await storage.update(
      campaign.sessionId,
      s => s && { ...s, context: { ...s.context, dispatcher_call: "Agent(…)" } },
    );
    await engine.linkAgent(campaign.sessionId, DISPATCHER, "driver");
  }
  const task = await engine.start("task", undefined, campaign.sessionId, dir, undefined, {
    task: "A",
    queue_file: queue,
    wt,
  });
  const session = task.sessionId;
  await storage.update(session, s => s && { ...s, claude_session_id: OWNER });
  await engine.linkAgent(session, DRIVER, "driver");
  await engine.linkAgent(session, WORKER, "worker");
  if (!options.atWork) await engine.transition(session, "done");

  const workerLast = new Date(Date.now() - 5 * MIN);
  fs.utimesSync(written, workerLast, workerLast);
  fs.utimesSync(wt, workerLast, workerLast);

  const staleLine = (): string | undefined =>
    engine
      .staleLines(campaign.sessionId, true)
      .find(l => l.startsWith(`STALE: session ${session} `));
  /** One `<action>-driver-wake` call of the module, for the wait's recorded answer. */
  const wake = (action: string, ...rest: string[]): Promise<string> => {
    const at = storage.read(session)!.human_wait!.answer!.at;
    const key = `driver:${at}`;
    return cliReport([`${action}-driver-wake`, stateDir, OWNER, session, key, ...rest]);
  };
  return { engine, storage, queue, wt, session, campaign: campaign.sessionId, staleLine, wake };
}

/** An agent's transcript, last written `agoMs` ago; `ended` closes its turn. */
function transcript(agent: string, agoMs: number, ended: boolean): void {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR!, "projects", "p", "c", "subagents");
  fs.mkdirSync(projects, { recursive: true });
  const file = path.join(projects, `agent-${agent}.jsonl`);
  const at = new Date(Date.now() - agoMs);
  const message = ended
    ? { id: "m1", stop_reason: "end_turn", content: [{ type: "text", text: "DONE" }] }
    : { id: "m1", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] };
  fs.writeFileSync(
    file,
    `${JSON.stringify({ type: "assistant", timestamp: at.toISOString(), message })}\n`,
  );
  fs.utimesSync(file, at, at);
  dirs.push(file);
}

it("an answered wait whose driver never moves is not masked by a worker's earlier activity", async () => {
  const { engine, storage, queue, session, staleLine } = await waiting();

  // The owner answers and the pick resumes the line; the driver has ended and takes no step.
  await engine.answer(session, "go", "proceed");
  expect((await pickQueue(queue)).admitted[0]?.resume).toBe(session);
  expect(readQueue(queue).lines[0]?.status).toBe("running");
  expect(storage.read(session)!.stack[0].current_state).toBe("hold");

  // Past the state's own 30-minute limit, with nothing done since the answer.
  vi.setSystemTime(Date.now() + 35 * MIN);

  const line = staleLine();
  expect(line).toBeDefined();
  expect(line).not.toMatch(/: wait$/);
  expect(line).toMatch(/re-spawn.*driver_call/);
});

it("a wake the host refuses is a re-spawn verdict and a dispatcher wake at once", async () => {
  const { engine, storage, queue, session, campaign, staleLine, wake } = await waiting({
    dispatcher: true,
  });
  const recorded = await engine.answer(session, "go", "proceed");
  expect(recorded.note).toContain(`driver ${DRIVER}: the workflow module`);
  await pickQueue(queue);
  await storage.update(campaign, s => {
    if (!s) return s;
    const context = { ...s.context };
    delete context[WAKE_OWED_KEY];
    return { ...s, context };
  });

  const token = await wake("claim");
  expect(await wake("prepare", token)).toBe(`ok\n${DRIVER}`);
  await wake("refuse", token, "no live teammate of this session has the address");

  expect(staleLine()).toContain(
    `— driver gone: re-spawn from driver_call (answered ${storage.read(session)!.human_wait!.answer!.at}; the wake to ${DRIVER} was refused: no live teammate`,
  );
  expect(String(storage.read(campaign)!.context[WAKE_OWED_KEY])).toMatch(/^answer:/);
  expect(await wake("claim")).toBe("");
  // a new driver linked to the task ends the verdict
  await engine.linkAgent(session, "a3f00000000000003", "driver");
  expect(staleLine() ?? "").not.toContain("driver gone");
});

it("a refused wake with no dispatcher agent is owed to the main conversation", async () => {
  const { engine, storage, queue, session, campaign, wake } = await waiting();
  await engine.answer(session, "go", "proceed");
  await pickQueue(queue);
  const token = await wake("claim");
  await wake("prepare", token);
  await wake("refuse", token, "gone");
  const owed = storage.read(campaign)!.context[MAIN_WAKE_OWED_KEY] as { message: string };
  expect(owed.message).toContain(session);
});

it("an agent the user stopped is asked about before a re-spawn", async () => {
  const { engine, queue, session, staleLine, wake } = await waiting();
  await engine.answer(session, "go", "proceed");
  await pickQueue(queue);
  const token = await wake("claim");
  await wake("prepare", token);
  await wake("refuse", token, "stopped by the user: stays stopped until the user asks");
  expect(staleLine()).toContain(`${DRIVER} was stopped by the user: ask them before a re-spawn`);
});

it("a delivered wake leaves a live driver alone until the backstop, then re-spawns it", async () => {
  const { engine, storage, queue, session, campaign, staleLine, wake } = await waiting({
    dispatcher: true,
  });
  await engine.answer(session, "go", "proceed");
  await pickQueue(queue);
  vi.setSystemTime(Date.now() + 2 * MIN);
  const token = await wake("claim");
  await wake("prepare", token);
  await wake("confirm", token);
  expect(storage.read(session)!.human_wait!.answer!.driver).toEqual({
    agent: DRIVER,
    delivered_at: new Date().toISOString(),
  });
  expect(await wake("claim")).toBe("");

  vi.setSystemTime(Date.now() + 29 * MIN);
  expect(staleLine()).toBeUndefined();
  vi.setSystemTime(Date.now() + 2 * MIN);
  expect(staleLine()).toContain("driver gone: re-spawn from driver_call");
  expect(staleLine()).toContain("after its wake was delivered");
  await storage.update(campaign, s => {
    if (!s) return s;
    const context = { ...s.context };
    delete context[WAKE_OWED_KEY];
    return { ...s, context };
  });
  expect(await engine.watchdogPass(Date.now())).toContain(campaign);
  expect(storage.read(campaign)!.context[WAKE_OWED_KEY]).toBeTruthy();
});

it("a driver at work is not gone, and the worker's writes before the answer mask nothing", async () => {
  const { engine, queue, session, staleLine } = await waiting();
  vi.setSystemTime(Date.now() + 1 * MIN);
  await engine.answer(session, "go", "proceed");
  await pickQueue(queue);
  vi.setSystemTime(Date.now() + 35 * MIN);
  transcript(DRIVER, 1 * MIN, false);
  const line = staleLine();
  expect(line).toContain("no engine call for");
  expect(line).not.toContain("driver gone");
  expect(line).not.toContain("worker active");
});

it("a line waiting for a slot sends no wake, and its driver's clock starts when it resumes", async () => {
  const { engine, queue, session, staleLine, wake } = await waiting();
  await addQueueLine(queue, { id: "B", status: "pending", difficulty: 3, text: "other" });
  await markQueue(queue, "B", "running", undefined, { force: "test" });
  await engine.answer(session, "go", "proceed");
  expect(readQueue(queue).lines[0]?.status).toBe("awaiting");
  expect(await wake("claim")).toBe("");
  vi.setSystemTime(Date.now() + 120 * MIN);
  expect(staleLine()).toBeUndefined();

  await markQueue(queue, "B", "released");
  await markQueue(queue, "B", "shelved");
  expect((await pickQueue(queue)).admitted[0]?.resume).toBe(session);
  expect(readQueue(queue).lines[0]?.meta.resumed).toBe(new Date().toISOString());
  expect(staleLine() ?? "").not.toContain("driver gone");
  expect(await wake("claim")).not.toBe("");
  vi.setSystemTime(Date.now() + 31 * MIN);
  expect(staleLine()).toContain("driver gone");
});

it("a worker that handed back masks no silent driver", async () => {
  const { staleLine } = await waiting({ atWork: true });
  // the ordinary stale verdict of a working state, past its window with no engine call
  vi.setSystemTime(Date.now() + 40 * MIN);
  transcript(WORKER, 5 * MIN, false);
  expect(staleLine()).toMatch(/worker active .*: wait$/);
  transcript(WORKER, 4 * MIN, true);
  const line = staleLine();
  expect(line).not.toContain("worker active");
  expect(line).toContain(`${WORKER} handed back and the driver took no step`);
});
