import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { pickSummaryWindow, pickWindowText } from "./queue.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-WINDOW-REFILL-BY-MODULE: a window raised while a dispatcher agent stands at `collect` is
// taken by the module itself (the `refill` transition, no agent), and the `Last pick:` block of
// status at collect says when it was computed and that the header changed since.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = path.join(ROOT, "templates");
const AGENT = "ae7ba885586291184";
const dirs: string[] = [];
beforeEach(() => {
  process.env.WF_DISPATCHER = "1";
});
afterEach(() => {
  delete process.env.WF_DISPATCHER;
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const task = (id: string, status: string, touches: string): string =>
  `  - {id: ${id}, status: ${status}, touches: [${touches}], repo: REPO, workflow: batch-task, difficulty: 3}\n`;

function mount() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-refill-")));
  dirs.push(dir);
  const storage = new InMemoryStorage();
  const loader = new Loader(TEMPLATES, dir, null);
  const engine = new Engine(storage, loader, new Executor());
  const handlers = new Map<
    string,
    (a: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  registerTools(
    {
      registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h),
    } as never,
    engine,
    {} as never,
    new Loader(TEMPLATES, dir, null),
    storage,
  );
  const call = async (name: string, args: object) => {
    const r = await handlers.get(name)!(args);
    return { isError: r.isError, text: r.content[0].text };
  };
  const queue = path.join(dir, "q.yaml");
  const write = (size: number, tasks: string) =>
    fs.writeFileSync(
      queue,
      `batch_size: ${size}\noverlap: files\ntasks:\n${tasks}`.replaceAll("REPO", dir),
    );
  return { dir, queue, call, write, storage, engine };
}

/** The anyparse run: batch_size 2 with two lines running, the dispatcher agent idle at `collect`. */
async function runWithFullWindow() {
  const m = mount();
  m.write(
    2,
    task("RUN1", "running", "r1.ts") +
      task("RUN2", "running", "r2.ts") +
      task("A", "pending", "a.ts") +
      task("B", "pending", "b.ts"),
  );
  const s = await m.call("start", {
    workflow: "batch",
    cwd: m.dir,
    reply: "id",
  });
  const id = /SESSION: (\w+)/.exec(s.text)![1];
  await m.call("context_set", {
    session_id: id,
    key: "queue_file",
    value: m.queue,
  });
  await m.call("context_set", {
    session_id: id,
    key: "task_workflow",
    value: "batch-task",
  });
  await m.call("transition", { session_id: id, transition: "continue" });
  await m.call("transition", { session_id: id, transition: "ready" });
  await m.call("link_agent", { session_id: id, agent_id: AGENT });
  return { ...m, id };
}

const stateOf = (m: { storage: InMemoryStorage }, id: string): string => {
  const s = m.storage.read(id)!;
  return s.stack[s.active_frame].current_state;
};

describe("a window raised while the dispatcher agent stands at collect", () => {
  it("is refilled by the module itself: no agent wake is owed, the session leaves collect", async () => {
    const m = await runWithFullWindow();
    expect(stateOf(m, m.id)).toBe("collect");
    // the user raises batch_size 2 -> 4 in the plan pane: header write, then the pane's window wake
    await m.call("queue_header", {
      file: m.queue,
      batch_size: 4,
      reason: "wider",
    });
    const outcomes = await m.engine.pickOnQueueWrite(m.queue, true, true, "raised", true);
    const owed = m.storage.read(m.id)!.context.wake_owed;
    const wake = typeof owed === "string" ? owed : "";
    expect(
      { state: stateOf(m, m.id), outcomes: outcomes.map(o => o.kind) },
      "the engine must take `refill` at collect itself, not owe the agent a `window-refill` wake",
    ).toEqual({ state: "dispatch", outcomes: ["picked"] });
    // the window raise takes `refill`, never `slot_free` (the two carry different parent-answer guards)
    expect(m.storage.read(m.id)!.history).toContainEqual(
      expect.objectContaining({ from: "collect", to: "pick", via: "refill" }),
    );
    // the agent is woken only because the pick admitted lines: a plain dispatch wake, never `window-refill:`
    expect(wake).not.toBe("");
    expect(wake.startsWith("window-refill:")).toBe(false);
    const running = fs.readFileSync(m.queue, "utf8");
    expect(running).toMatch(/id: A, status: running/u);
    expect(running).toMatch(/id: B, status: running/u);
  });

  it("a window raise that admits nothing stays at collect and wakes nobody", async () => {
    const m = await runWithFullWindow();
    // the window stays full (2 of 2 run): the pane's wake finds nothing to admit
    const outcomes = await m.engine.pickOnQueueWrite(m.queue, true, true, "raised", true);
    expect(outcomes).toEqual([]);
    expect(stateOf(m, m.id)).toBe("collect");
    expect(m.storage.read(m.id)!.context.wake_owed ?? "").toBe("");
  });

  it("the Last pick label names its time and window and is not stale while the header stands", async () => {
    const m = await runWithFullWindow();
    const text = (await m.call("status", { session_id: m.id })).text;
    expect(text).toMatch(/\(computed \d{4}-\d\d-\d\dT[\d:.]+Z under batch_size 2\)/u);
    expect(text).not.toContain("stale:");
  });

  it("after pick → dispatch → collect the label carries the time of the pick that produced the summary", async () => {
    const m = mount();
    m.write(1, task("A", "pending", "a.ts"));
    const s = await m.call("start", { workflow: "batch", cwd: m.dir, reply: "id" });
    const id = /SESSION: (\w+)/.exec(s.text)![1];
    await m.call("context_set", { session_id: id, key: "queue_file", value: m.queue });
    await m.call("context_set", { session_id: id, key: "task_workflow", value: "batch-task" });
    await m.call("transition", { session_id: id, transition: "continue" });
    await m.call("transition", { session_id: id, transition: "ready" });
    expect(stateOf(m, id)).toBe("dispatch");
    // the admitted line's own task session, as the dispatcher starts it before `dispatched`
    await m.call("link_agent", { session_id: id, agent_id: AGENT });
    const child = await m.call("start", {
      workflow: "batch-task",
      actor: AGENT,
      parent_session_id: id,
      cwd: m.dir,
      context: { task: "A", queue_file: m.queue },
    });
    expect(child.isError, child.text).toBeUndefined();
    const moved = await m.call("transition", { session_id: id, transition: "dispatched" });
    expect(stateOf(m, id), moved.text).toBe("collect");
    const pickedAt = m.storage
      .read(id)!
      .history.find(h => h.event === "action" && h.from === "pick")?.at;
    expect(pickedAt).toBeTruthy();
    const text = (await m.call("status", { session_id: id })).text;
    expect(text).toContain(`(computed ${pickedAt} under batch_size 1)`);
    expect(text).not.toContain("unknown time");
  });

  it("pickSummaryWindow reads back the window formatPickSummary wrote, reserve included", () => {
    const head = (batch: number, reserve: number | undefined): string =>
      `queue /q.yaml: ${pickWindowText(batch, reserve)}, running 0, pending 0, admitted 0`;
    expect(pickSummaryWindow(head(2, undefined))).toEqual({
      batchSize: 2,
      reserveSlots: 0,
    });
    expect(pickSummaryWindow(head(3, 1))).toEqual({
      batchSize: 3,
      reserveSlots: 1,
    });
    expect(pickSummaryWindow("exit 10: not a pick summary")).toBeUndefined();
  });

  it("status at collect marks the Last pick block stale once the header changed after it", async () => {
    const m = await runWithFullWindow();
    const before = (await m.call("status", { session_id: m.id })).text;
    expect(before).toContain("Last pick:");
    await m.call("queue_header", {
      file: m.queue,
      batch_size: 4,
      reason: "wider",
    });
    const after = (await m.call("status", { session_id: m.id })).text;
    expect(after, `status after the raise:\n${after}`).toContain("stale: header changed since");
  });
});
