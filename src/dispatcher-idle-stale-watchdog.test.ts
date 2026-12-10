import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-REBIND-MIDFLOW-DRIVER-STOPS, defect 2 (no watchdog): a dispatcher agent idle at `collect` while every running
// task session goes stale is raised only by the next engine call, and with a silent dispatcher and silent drivers
// nothing calls. Time alone must wake it: the engine owes the dispatcher a wake (`wake_owed`, the key the plan pane
// turns into a SendMessage) with no tool call made.

const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const AGENT = "ae7ba885586291184";
const dirs: string[] = [];
const MIN = 60 * 1000;
const read = (...p: string[]) =>
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ...p), "utf8");

beforeEach(() => {
  process.env.WF_DISPATCHER = "1";
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "setInterval", "clearInterval", "clearTimeout"],
  });
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.WF_DISPATCHER;
  for (const d of dirs.splice(0)) cleanupDir(d);
});

async function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-watchdog-")));
  dirs.push(dir);
  const storage = new InMemoryStorage();
  const loader = new Loader(TEMPLATES, dir, null);
  const engine = new Engine(storage, loader, new Executor());
  const handlers = new Map<string, (a: object) => Promise<{ content: Array<{ text: string }> }>>();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h) } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const call = async (n: string, a: object) => (await handlers.get(n)!(a)).content[0].text;

  const queue = path.join(dir, "q.yaml");
  fs.writeFileSync(
    queue,
    `batch_size: 3\noverlap: files\ntasks:\n  - {id: T1, status: running, touches: [t.ts], repo: ${dir}, workflow: batch-task, difficulty: 3}\n`,
  );
  const d = /SESSION: (\w+)/.exec(
    await call("start", { workflow: "batch", cwd: dir, reply: "id" }),
  )![1];
  await call("context_set", { session_id: d, key: "queue_file", value: queue });
  await call("context_set", { session_id: d, key: "task_workflow", value: "batch-task" });
  await storage.update(d, cur => {
    cur!.stack[cur!.active_frame].current_state = "collect";
    return cur;
  });
  await call("link_agent", { session_id: d, agent_id: AGENT });
  const task = await engine.start("batch-task", AGENT, d, dir, undefined, { task: "T1" });
  await call("link_agent", { session_id: task.sessionId, agent_id: "worker1", role: "worker" });
  expect(storage.read(d)!.stack[0].current_state).toBe("collect");
  const owed = () => storage.read(d)!.context[WAKE_OWED_KEY];
  const wait = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) await vi.advanceTimersByTimeAsync(MIN);
  };
  return { engine, storage, call, dir, d, task, owed, wait };
}

describe("a dispatcher idle at collect with every running task session stale", () => {
  it("is woken by time alone, with no engine call", async () => {
    const { engine, d, task, owed, wait } = await setup();

    // three hours pass: no tool call, no status, nobody asks
    await wait(180);

    // the task session is well past its stale limit: the call that would show it is the one nobody makes
    expect(engine.staleLines(d, true).join("\n")).toContain(`STALE: session ${task.sessionId}`);
    // the watchdog: the engine owes the dispatcher a wake by now
    expect(
      owed(),
      "wake_owed on the idle dispatcher after 3h of stale running sessions",
    ).toBeTypeOf("string");
    expect(owed()).not.toBe("");
  });

  it("is not woken before the session has stood stale for stale_task_after", async () => {
    const { owed, wait } = await setup();
    await wait(45);
    expect(owed()).toBeUndefined();
    await wait(30);
    expect(owed()).toBeTypeOf("string");
  });

  it("is woken once per stale episode: the same silent session raises no second wake, a new episode does", async () => {
    const { call, task, owed, wait } = await setup();
    await wait(70);
    const first = owed();
    expect(first).toBeTypeOf("string");
    // the dispatcher answered with a status call, no transition: the key stands, and the same episode adds nothing
    await wait(60);
    expect(owed()).toBe(first);
    // the session moves, then goes quiet again: a new episode
    await call("context_set", { session_id: task.sessionId, key: "note", value: "x" });
    await wait(70);
    expect(owed()).not.toBe(first);
  });

  it("a fresh episode wakes again while the key of an earlier wake still stands", async () => {
    const { engine, call, dir, d, task, owed, wait } = await setup();
    await wait(35);
    const second = await engine.start("batch-task", AGENT, d, dir, undefined, { task: "T2" });
    await call("link_agent", { session_id: second.sessionId, agent_id: "worker2", role: "worker" });
    await wait(30);
    const first = owed();
    expect(first, "the first task's wake").toBeTypeOf("string");
    await wait(40);
    expect(owed(), "the later task's episode writes a new value").not.toBe(first);
    expect(task.sessionId).not.toBe(second.sessionId);
  });

  it("is not woken while the dispatcher is not at collect", async () => {
    const { storage, d, owed, wait } = await setup();
    await storage.update(d, cur => {
      cur!.stack[cur!.active_frame].current_state = "dispatch";
      return cur;
    });
    await wait(120);
    expect(owed()).toBeUndefined();
  });
});

describe("the texts that carry the two halves of the fix", () => {
  it("both driver files continue the flow on a rebind that finds no hand-back outstanding", () => {
    for (const f of ["templates/drivers/task-driver.md", "agents/driver.md"]) {
      const md = read(f);
      expect(md).toContain("Mid-flow, with no hand-back of yours outstanding");
      expect(md).toContain("the rebind is not a stop");
      expect(md).toContain("then `status({session_id: P})` and carry on from the state it shows");
    }
  });
  it("the dispatcher answers the watchdog's wake at collect by reading status", () => {
    const md = read("templates/drivers/dispatch-driver.md");
    expect(md).toContain("or a stale watchdog wake) → read `status({session_id: D})`");
    expect(md).toContain("`NEEDS-PARENT … reason=stale` lines");
  });
});
