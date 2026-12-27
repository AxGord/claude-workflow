// ENG-WINDOW-ZERO-WITH-RESERVE-IS-A-PAUSE: lines held only by window 0 are a pause whatever the reserve is,
// and a raise (or an urgent line for the reserve) makes a paused dispatcher go on by itself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { QUEUE_EXIT, formatPickSummary, planPick, readQueue } from "./queue.js";
import { Storage } from "./storage.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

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

const task = (id: string, priority = "high"): string =>
  `  - {id: ${id}, status: pending, priority: ${priority}, touches: [${id}.ts], repo: REPO, workflow: batch-task, difficulty: 3}\n`;

function mount(stateDir?: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-window-zero-")));
  dirs.push(dir);
  const storage = stateDir ? new Storage(stateDir) : new InMemoryStorage();
  const loader = new Loader(TEMPLATES, dir, null);
  const engine = new Engine(storage, loader, new Executor());
  type Handler = (a: object) => Promise<{ isError?: boolean; content: { text: string }[] }>;
  const handlers = new Map<string, Handler>();
  registerTools(
    {
      registerTool: (n: string, _c: unknown, h: Handler) => handlers.set(n, h),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const call = async (name: string, args: object): Promise<string> => {
    const r = await handlers.get(name)!(args);
    expect(r.isError, r.content[0].text).toBeUndefined();
    return r.content[0].text;
  };
  const queue = path.join(dir, "q.yaml");
  const write = (window: number, reserve: number, tasks: string): void =>
    fs.writeFileSync(
      queue,
      `batch_size: ${window}\nreserve_slots: ${reserve}\noverlap: files\ntasks:${tasks ? `\n${tasks}` : " []\n"}`.replaceAll(
        "REPO",
        dir,
      ),
    );
  /** A batch session moved past plan_queue and its first pick; `agent` links a dispatcher agent. */
  const session = async (agent: boolean): Promise<string> => {
    const s = await call("start", { workflow: "batch", cwd: dir, reply: "id" });
    const id = /SESSION: (\w+)/.exec(s)![1];
    await call("context_set", {
      session_id: id,
      key: "queue_file",
      value: queue,
    });
    await call("context_set", {
      session_id: id,
      key: "task_workflow",
      value: "batch-task",
    });
    await call("transition", { session_id: id, transition: "continue" });
    await call("transition", { session_id: id, transition: "ready" });
    if (agent) await call("link_agent", { session_id: id, agent_id: AGENT });
    return id;
  };
  const state = (id: string): string => {
    const s = storage.read(id)!;
    return s.stack[s.active_frame].current_state;
  };
  const context = (id: string) => storage.read(id)!.context;
  const moves = (id: string): string[] => storage.read(id)!.history.map(h => h.via ?? "");
  const running = (): string[] =>
    readQueue(queue)
      .lines.filter(l => l.status === "running")
      .map(l => l.id);
  return { queue, write, call, session, state, context, moves, running, engine, storage };
}

describe("the pick at the end of a run: a line held only by window 0 is a pause", () => {
  const pick = (window: number, reserve: number, tasks = task("H")) => {
    const m = mount();
    m.write(window, reserve, tasks);
    return planPick(readQueue(m.queue));
  };

  it.each([
    [0, 0, QUEUE_EXIT.PAUSED],
    [0, 2, QUEUE_EXIT.PAUSED],
    [1, 0, QUEUE_EXIT.ADMITTED],
    [1, 2, QUEUE_EXIT.ADMITTED],
  ])("window %i, reserve %i, one pending high line: exit %i", (window, reserve, code) => {
    expect(pick(window, reserve).code).toBe(code);
  });

  it("does not say the queue is done", () => {
    const text = formatPickSummary({ ...pick(0, 2), dryRun: true }, true);
    expect(text).not.toContain("the queue is done");
  });

  it("control: a line an open window would not admit either is still the end of the run", () => {
    const parked = task("P").replace("difficulty: 3", "difficulty: 3, parked: true");
    expect(pick(0, 2, parked).code).toBe(QUEUE_EXIT.DONE);
  });
});

describe("a dispatcher goes on by itself", () => {
  it("window 0 with a reserve stands at paused, not cross_check", async () => {
    const m = mount();
    m.write(0, 2, task("H"));
    const id = await m.session(true);
    expect(m.state(id)).toBe("paused");
  });

  it("at paused: a window raise by queue_header moves it to dispatch and owes its wake", async () => {
    const m = mount();
    m.write(0, 0, task("H"));
    const id = await m.session(true);
    expect(m.state(id)).toBe("paused");
    await m.call("queue_header", {
      file: m.queue,
      batch_size: 2,
      reason: "lifted",
    });
    expect(m.state(id)).toBe("dispatch");
    expect(m.context(id).wake_owed).toBeDefined();
  });

  it("at paused, no agent linked: a window raise owes main the wake", async () => {
    const m = mount();
    m.write(0, 0, task("H"));
    const id = await m.session(false);
    expect(m.state(id)).toBe("paused");
    await m.call("queue_header", {
      file: m.queue,
      batch_size: 2,
      reason: "lifted",
    });
    expect(m.context(id).main_wake_owed).toBeDefined();
  });

  it("at paused with a reserve: an added urgent line moves it to dispatch and owes its wake", async () => {
    const m = mount();
    m.write(0, 0, task("H"));
    const id = await m.session(true);
    expect(m.state(id)).toBe("paused");
    await m.call("queue_header", { file: m.queue, reserve_slots: 2 });
    await m.call("queue_add", {
      file: m.queue,
      task: {
        id: "U",
        priority: "urgent",
        touches: ["U.ts"],
        repo: path.dirname(m.queue),
        workflow: "batch-task",
        difficulty: 3,
        text: "x",
      },
    });
    expect(m.state(id)).toBe("dispatch");
    expect(m.context(id).wake_owed).toBeDefined();
  });

  it("at cross_check: a window raise is not silent, and does not cut the review short", async () => {
    const m = mount();
    m.write(1, 0, "");
    const id = await m.session(true);
    expect(m.state(id)).toBe("cross_check");
    m.write(0, 0, task("H"));
    const reply = await m.call("queue_header", {
      file: m.queue,
      batch_size: 2,
      reason: "lifted",
    });
    expect(m.state(id)).toBe("cross_check");
    const told = [
      ...(reply.includes(`dispatcher session ${id}`) ? ["note"] : []),
      ...["wake_owed", "main_wake_owed"].filter(k => m.context(id)[k] !== undefined),
    ];
    expect(told).not.toEqual([]);
  });
});

/** A batch session that ran its queue out and stands at cross_check, then got two high lines under window 0. */
async function reviewing(agent = true) {
  const m = mount();
  m.write(1, 0, "");
  const id = await m.session(agent);
  expect(m.state(id)).toBe("cross_check");
  m.write(0, 0, task("H") + task("G"));
  const raise = (size: number) =>
    m.call("queue_header", { file: m.queue, batch_size: size, reason: "lifted" });
  return { ...m, id, raise };
}

describe("a raise at cross_check is owed until report", () => {
  it.each([true, false])(
    "`done` reaches report and the engine takes `refill` (agent linked: %s)",
    async agent => {
      const m = await reviewing(agent);
      const reply = await m.raise(2);
      expect(reply).toContain("takes `refill` when the session reaches report");
      await m.call("transition", { session_id: m.id, transition: "done" });
      expect(m.state(m.id)).toBe("dispatch");
      expect(m.running()).toEqual(["H", "G"]);
      // only a linked dispatcher has to be woken: main drives the other one and holds the reply
      expect(Boolean(m.context(m.id).wake_owed)).toBe(agent);
    },
  );

  it("main taking `refill` itself leaves nothing owed", async () => {
    const m = await reviewing();
    await m.raise(2);
    await m.call("transition", { session_id: m.id, transition: "refill" });
    expect(m.state(m.id)).toBe("dispatch");
    expect(m.context(m.id).refill_owed).toBe("");
  });

  it("a window cut back before `done` leaves the run at report", async () => {
    const m = await reviewing();
    await m.raise(2);
    await m.raise(0);
    await m.call("transition", { session_id: m.id, transition: "done" });
    expect(m.state(m.id)).toBe("report");
    expect(m.context(m.id).refill_owed).toBe("");
  });

  it("control: with no queue change `done` stays at report", async () => {
    const m = mount();
    m.write(1, 0, "");
    const id = await m.session(true);
    await m.call("transition", { session_id: id, transition: "done" });
    expect(m.state(id)).toBe("report");
  });
});

describe("a lifted pause, the rest of the ways", () => {
  const paused = async (agent = true, stateDir?: string) => {
    const m = mount(stateDir);
    m.write(0, 0, task("H") + task("G"));
    const id = await m.session(agent);
    expect(m.state(id)).toBe("paused");
    const raise = (size: number) =>
      m.call("queue_header", { file: m.queue, batch_size: size, reason: "lifted" });
    return { ...m, id, raise };
  };

  it("two raises in a row admit nothing twice", async () => {
    const m = await paused();
    await m.raise(2);
    await m.raise(3);
    expect(m.state(m.id)).toBe("dispatch");
    expect(m.running()).toEqual(["H", "G"]);
    expect(m.moves(m.id).filter(v => v === "retry")).toHaveLength(1);
  });

  it("a reserve raise that admits nothing keeps the pause; one that admits an urgent line lifts it", async () => {
    const m = await paused();
    await m.call("queue_header", { file: m.queue, reserve_slots: 1 });
    expect(m.state(m.id)).toBe("paused");
    await m.call("queue_edit", { file: m.queue, id: "G", set: { priority: "urgent" } });
    expect(m.state(m.id)).toBe("dispatch");
    expect(m.running()).toEqual(["G"]);
  });

  it("retires the undelivered HANDOVER of the pause it lifts", async () => {
    const m = await paused();
    await m.engine.recordDueHandbacks(m.id, true);
    const handovers = () =>
      ((m.context(m.id).handbacks ?? []) as { id: string }[]).filter(h =>
        h.id.startsWith(`HANDOVER:${m.id}:paused:`),
      );
    expect(handovers()).toHaveLength(1);
    await m.raise(2);
    expect(handovers()).toEqual([]);
  });

  it("an agentless session owes main the wake that names `retry`", async () => {
    const m = await paused(false);
    await m.raise(2);
    expect(m.state(m.id)).toBe("paused");
    expect(JSON.stringify(m.context(m.id).main_wake_owed)).toContain('transition: \\"retry\\"');
  });

  it("a raise by the pane (wf-queue) takes `retry` and asks no `retry` of anybody", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "wf-window-zero-state-"));
    dirs.push(state);
    const m = await paused(true, state);
    const out: string[] = [];
    const argv = process.argv;
    process.env.STATE_DIR = state;
    vi.spyOn(process.stdout, "write").mockImplementation(c => (out.push(String(c)), true));
    try {
      process.argv = ["node", "wf-queue", m.queue, "--batch-size", "2", "--reason", "lifted"];
      process.exitCode = undefined;
      vi.resetModules();
      await import("./queue-cli.js");
      for (let i = 0; i < 1000 && process.exitCode === undefined; i++)
        await new Promise(r => setTimeout(r, 10));
      expect(process.exitCode).toBe(0);
    } finally {
      vi.restoreAllMocks();
      process.argv = argv;
      process.exitCode = undefined;
      delete process.env.STATE_DIR;
    }
    expect(out.join("")).toContain("the plan pane sends its owed wake");
    expect(out.join("")).not.toContain('message: "retry"');
    expect(m.state(m.id)).toBe("dispatch");
    expect(m.context(m.id).wake_owed).toBeDefined();
    expect(m.running()).toEqual(["H", "G"]);
  });
});
