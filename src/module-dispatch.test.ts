import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MODULE_DISPATCHER_ID, dispatcherMode } from "./driver.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { parseAdmittedRows } from "./queue.js";
import { agentsOf, measureSpend } from "./spend.js";
import { InMemoryStorage, cleanupDir, createFixtureDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-MODULE-DISPATCH: with WF_DISPATCHER=module a batch run has no dispatcher agent. The engine links the workflow
// module when main hands the session over, answers what is due as data (`status` key `module_dispatch`), and the
// module's pass (hooks/module-dispatch.ts) starts the admitted lines, spawns and links their drivers, frees slots,
// relays parent answers and wakes drivers, through the same workflow tools an agent would call. These run the real
// tools and the real pass; only the host's spawn and send are fakes.

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const STOPPED =
  'Agent "a0746a564761f3c5c" was stopped and was not resumed. Treat its work as cancelled; only start a new agent for it if the user explicitly asks.';

type Pass = typeof import("../hooks/module-dispatch.ts");
const pass = (): Promise<Pass> => import("../hooks/module-dispatch.ts");
const textOf = (v: unknown): string => (typeof v === "string" ? v : "");

const dirs: string[] = [];
beforeEach(() => {
  process.env.WF_DISPATCHER = "module";
});
afterEach(() => {
  delete process.env.WF_DISPATCHER;
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const TASK_WF = {
  mtask: {
    initial: "claim",
    driver: { model: "sonnet", effort: "high", prompt_ref: "task-driver" },
    states: {
      claim: { prompt: "claim", transitions: { go: "work" } },
      work: { prompt: "work", transitions: { done: "done", fail: "failed", wait: "ask" } },
      ask: { human: { question: "which way?" }, transitions: { go: "done" } },
      done: { terminal: true, outcome: "complete" },
      failed: { terminal: true, outcome: "fail" },
    },
  },
};

function mount() {
  const dir = fs.realpathSync(createFixtureDir(TASK_WF));
  dirs.push(dir);
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, new Loader(TEMPLATES, dir, null), new Executor());
  const handlers = new Map<
    string,
    (a: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h) } as never,
    engine,
    {} as never,
    new Loader(TEMPLATES, dir, null),
    storage,
  );
  const tool = async (name: string, args: object): Promise<string> => {
    const r = await handlers.get(name)!(args);
    if (r.isError) throw new Error(r.content[0].text);
    return r.content[0].text;
  };
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const spawned: { prompt: string; subagentType: string; model: string; agentId: string }[] = [];
  const sent: { agent: string; text: string }[] = [];
  let refuse: ((agent: string) => string | undefined) | undefined;
  let n = 0;
  const io = {
    call: (name: string, args: Record<string, unknown>) => {
      calls.push({ tool: name, args });
      return tool(name, args);
    },
    spawn: (spec: { prompt: string; subagentType: string; model: string }) => {
      const agentId = `a${(0xabc000 + ++n).toString(16)}0000000000`;
      spawned.push({ ...spec, agentId });
      return Promise.resolve({ agentId });
    },
    send: (agent: string, text: string) => {
      sent.push({ agent, text });
      const reason = refuse?.(agent);
      return Promise.resolve(
        reason === undefined ? { isDelivered: true } : { isDelivered: false, reason },
      );
    },
    now: () => Date.now(),
    log: () => undefined,
  };
  const queue = path.join(dir, "q.yaml");
  fs.writeFileSync(
    queue,
    "batch_size: 2\noverlap: files\ntasks:\n" +
      `  - {id: A, status: pending, touches: [a.ts], repo: ${dir}, workflow: mtask, difficulty: 3}\n` +
      `  - {id: B, status: pending, touches: [b.ts], repo: ${dir}, workflow: mtask, difficulty: 4}\n`,
  );
  return {
    dir,
    queue,
    storage,
    engine,
    tool,
    io,
    calls,
    spawned,
    sent,
    refuse: (f: typeof refuse) => {
      refuse = f;
    },
  };
}

type Mount = ReturnType<typeof mount>;
const stateOf = (m: Mount, id: string): string => {
  const s = m.storage.read(id)!;
  return s.stack.length > 0 ? s.stack[s.active_frame].current_state : "(ended)";
};
const childrenOf = (m: Mount, id: string) =>
  m.storage.readAll().filter(s => s.parent_session_id === id);

/** main's part: start `batch`, name the queue, leave plan_queue — the engine links the module there. */
async function handOver(m: Mount): Promise<{ id: string; started: string; left: string }> {
  const started = await m.tool("start", { workflow: "batch", cwd: m.dir, reply: "id" });
  const id = /SESSION: (\w+)/.exec(started)![1];
  await m.tool("context_set", { session_id: id, key: "queue_file", value: m.queue });
  await m.tool("context_set", { session_id: id, key: "task_workflow", value: "mtask" });
  await m.tool("transition", { session_id: id, transition: "continue" });
  const left = await m.tool("transition", { session_id: id, transition: "ready" });
  return { id, started, left };
}

describe("module mode of the bundled batch (WF_DISPATCHER=module)", () => {
  it("reads the mode off the opt-in variable: module, the agent, or off", () => {
    const d = { model: "haiku", effort: "low", prompt_ref: "dispatch-driver", env: "X" };
    expect(dispatcherMode(d, { X: "module" })).toBe("module");
    expect(dispatcherMode(d, { X: " Module " })).toBe("module");
    expect(dispatcherMode(d, { X: "1" })).toBe("agent");
    expect(dispatcherMode(d, { X: "off" })).toBeUndefined();
    expect(dispatcherMode({ ...d, env: undefined }, {})).toBe("agent");
  });

  it("start names no dispatcher agent, and leaving plan_queue links the module", async () => {
    const m = mount();
    const { id, started, left } = await handOver(m);
    expect(started).toContain("DISPATCH MODULE (WF_DISPATCHER=module)");
    expect(started).not.toContain("subagent_type");
    expect(left).toContain("DISPATCH MODULE");
    expect(stateOf(m, id)).toBe("dispatch");
    expect(m.storage.read(id)!.agent_id).toBe(MODULE_DISPATCHER_ID);
  });

  it("one pass starts every admitted line, spawns and links each driver, and takes dispatched", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { modulePass, moduleMemory } = await pass();
    const moves = await modulePass(m.io, id, moduleMemory());
    expect(moves).toEqual(["dispatched"]);
    expect(stateOf(m, id)).toBe("collect");
    const kids = childrenOf(m, id);
    expect(kids.map(k => k.context.task).sort()).toEqual(["A", "B"]);
    expect(kids.every(k => k.history[0].actor === MODULE_DISPATCHER_ID)).toBe(true);
    expect(kids.map(k => k.context.difficulty).sort()).toEqual(["3", "4"]);
    // each driver from the task's own driver block, told who spawned it
    expect(m.spawned).toHaveLength(2);
    for (const s of m.spawned) {
      expect(s.subagentType).toBe("workflow:driver");
      expect(s.model).toBe("sonnet");
      expect(s.prompt).toContain(`SPAWNER_DISPATCHER=${MODULE_DISPATCHER_ID}`);
    }
    const tasks = String(m.storage.read(id)!.context.tasks);
    for (const k of kids) {
      expect(m.spawned.map(s => s.agentId)).toContain(k.agent_id);
      expect(tasks).toContain(`${textOf(k.context.task)}=${k.session_id} driver=${k.agent_id}`);
    }
    expect(m.storage.read(kids[0].session_id)!.context.dispatcher_agent).toBe(MODULE_DISPATCHER_ID);
    // a second pass has nothing to do: no second start, no second spawn
    expect(await modulePass(m.io, id, moduleMemory())).toEqual([]);
    expect(childrenOf(m, id)).toHaveLength(2);
    expect(m.spawned).toHaveLength(2);
  });

  it("frees the slot of a task that ended failed, by slot_free with the rest of tasks", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { modulePass, moduleMemory } = await pass();
    await modulePass(m.io, id, moduleMemory());
    const [a, b] = childrenOf(m, id).sort((x, y) =>
      String(x.context.task).localeCompare(String(y.context.task)),
    );
    await m.tool("transition", { session_id: a.session_id, transition: "go" });
    await m.tool("transition", { session_id: a.session_id, transition: "fail" });
    expect(stateOf(m, a.session_id)).toBe("(ended)");
    const moves = await modulePass(m.io, id, moduleMemory());
    expect(moves[0]).toBe("slot_free");
    const tasks = textOf(m.storage.read(id)!.context.tasks);
    expect(tasks).not.toContain(a.session_id);
    expect(tasks).toContain(b.session_id);
    expect(m.storage.read(id)!.history).toContainEqual(
      expect.objectContaining({ from: "collect", via: "slot_free", actor: MODULE_DISPATCHER_ID }),
    );
  });

  it("frees the slot of a task at a human wait, and wakes its driver when the answer resumes it", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { modulePass, moduleMemory } = await pass();
    await modulePass(m.io, id, moduleMemory());
    const a = childrenOf(m, id).find(k => k.context.task === "A")!;
    await m.tool("transition", { session_id: a.session_id, transition: "go" });
    await m.tool("transition", { session_id: a.session_id, transition: "wait" });
    expect(await modulePass(m.io, id, moduleMemory())).toContain("slot_free");
    expect(textOf(m.storage.read(id)!.context.tasks)).not.toContain(a.session_id);
    expect(fs.readFileSync(m.queue, "utf8")).toMatch(/id: A, status: awaiting/u);
    await m.tool("answer", { session_id: a.session_id, route: "go", text: "the left one" });
    const moves = await modulePass(m.io, id, moduleMemory());
    expect(moves).toContain("dispatched");
    expect(String(m.storage.read(id)!.context.tasks)).toContain(
      `A=${a.session_id} driver=${a.agent_id}`,
    );
    const wake = m.sent.find(s => s.agent === a.agent_id);
    expect(wake?.text).toContain("its owner answered its human wait");
    expect(m.spawned).toHaveLength(2);
  });

  it("relays a recorded parent answer to the driver word for word, then clears it", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { modulePass, moduleMemory } = await pass();
    await modulePass(m.io, id, moduleMemory());
    const a = childrenOf(m, id).find(k => k.context.task === "A")!;
    await m.tool("context_set", { session_id: a.session_id, key: "parent_answer", value: "go" });
    await modulePass(m.io, id, moduleMemory());
    expect(m.sent).toContainEqual({
      agent: a.agent_id,
      text: "MAIN DECISION (quoted, the main conversation's own word): task=A: go",
    });
    expect(m.storage.read(a.session_id)!.context.parent_answer).toBe("");
  });

  it("never respawns a driver the user stopped: the refusal becomes a hand-back for main", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { modulePass, moduleMemory } = await pass();
    await modulePass(m.io, id, moduleMemory());
    const a = childrenOf(m, id).find(k => k.context.task === "A")!;
    m.refuse(agent => (agent === a.agent_id ? STOPPED : undefined));
    await m.tool("context_set", { session_id: a.session_id, key: "parent_answer", value: "go" });
    await modulePass(m.io, id, moduleMemory());
    expect(m.spawned).toHaveLength(2);
    expect(m.storage.read(a.session_id)!.context.parent_answer).toBe("go");
    const handbacks = JSON.stringify(m.storage.read(id)!.context.handbacks ?? []);
    expect(handbacks).toContain(
      `task=A session=${a.session_id} reason=driver ${a.agent_id} was stopped by the user`,
    );
  });

  it("spawns a gone driver again once; the second time hands it to main", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { wakeDrivers, modulePass, moduleMemory } = await pass();
    await modulePass(m.io, id, moduleMemory());
    m.refuse(() => "Agent was not resumed, and your message was not delivered.");
    // a restart: the host lists none of the drivers
    expect(
      await wakeDrivers(m.io, id, moduleMemory(), () => "absent", "continuing after a restart"),
    ).toBe(0);
    expect(m.spawned).toHaveLength(4);
    expect(String(m.storage.read(id)!.context.drivers_respawned).split(" ").sort()).toEqual([
      "A",
      "B",
    ]);
    const kids = childrenOf(m, id);
    const tasks = String(m.storage.read(id)!.context.tasks);
    for (const k of kids) expect(tasks).toContain(`driver=${k.agent_id}`);
    await wakeDrivers(m.io, id, moduleMemory(), () => "absent", "continuing after a restart");
    expect(m.spawned).toHaveLength(4);
    expect(JSON.stringify(m.storage.read(id)!.context.handbacks ?? [])).toContain(
      "reason=driver gone twice",
    );
  });

  it("wakes each unlisted driver once after a restart, and a listed one not at all", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { wakeDrivers, modulePass, moduleMemory } = await pass();
    await modulePass(m.io, id, moduleMemory());
    const [a] = childrenOf(m, id).filter(k => k.context.task === "A");
    const memory = moduleMemory();
    const statusOf = (agent: string): "absent" | "live" =>
      agent === a.agent_id ? "absent" : "live";
    expect(await wakeDrivers(m.io, id, memory, statusOf, "continuing after a restart")).toBe(1);
    expect(await wakeDrivers(m.io, id, memory, statusOf, "continuing after a restart")).toBe(0);
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0].agent).toBe(a.agent_id);
    expect(m.sent[0].text).toContain(`status({ session_id: '${a.session_id}' })`);
  });

  it("pings the driver of a stale task once per episode, as the dispatcher agent did on the watchdog's wake", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { modulePass, moduleMemory, staleText } = await pass();
    await modulePass(m.io, id, moduleMemory());
    const later = Date.now() + 3 * 3600_000;
    const plan = m.engine.moduleDispatchPlan(id, later);
    const kids = childrenOf(m, id);
    expect(plan.stale.map(s => s.session).sort()).toEqual(kids.map(k => k.session_id).sort());
    // the pass reads the plan as the watchdog sees it hours later
    const io = {
      ...m.io,
      call: (name: string, args: Record<string, unknown>) =>
        name === "status" && args.key === "module_dispatch"
          ? Promise.resolve(JSON.stringify(m.engine.moduleDispatchPlan(id, later)))
          : m.io.call(name, args),
    };
    const memory = moduleMemory();
    await modulePass(io, id, memory);
    await modulePass(io, id, memory);
    for (const k of kids)
      expect(m.sent.filter(s => s.agent === k.agent_id)).toEqual([
        { agent: k.agent_id, text: staleText(k.session_id, false) },
      ]);
    expect(m.spawned).toHaveLength(2);
  });

  it("never counts the workflow module as an agent of a task's spend", async () => {
    const m = mount();
    const { id } = await handOver(m);
    const { modulePass, moduleMemory } = await pass();
    await modulePass(m.io, id, moduleMemory());
    const a = childrenOf(m, id).find(k => k.context.task === "A")!;
    expect(a.context.dispatcher_agent).toBe(MODULE_DISPATCHER_ID);
    expect(agentsOf([m.storage.read(a.session_id)!])).toEqual([a.agent_id]);
    const spend = measureSpend(
      [m.storage.read(a.session_id)!],
      a.started_at,
      new Date().toISOString(),
      m.dir,
    );
    expect(spend?.agents).toBe(1);
    expect(spend?.unmeasured ?? []).not.toContain(MODULE_DISPATCHER_ID);
  });

  it("the module id is refused outside module mode, and as a start actor of an agent's session", async () => {
    const m = mount();
    process.env.WF_DISPATCHER = "1";
    const started = await m.tool("start", { workflow: "batch", cwd: m.dir, reply: "id" });
    expect(started).toContain("subagent_type");
    const id = /SESSION: (\w+)/.exec(started)![1];
    await expect(
      m.tool("link_agent", { session_id: id, agent_id: MODULE_DISPATCHER_ID, role: "driver" }),
    ).rejects.toThrow(/module mode/);
    await m.tool("link_agent", { session_id: id, agent_id: "ae7ba885586291184", role: "driver" });
    await expect(
      m.tool("start", {
        workflow: "mtask",
        parent_session_id: id,
        cwd: m.dir,
        actor: MODULE_DISPATCHER_ID,
        context: { task: "A" },
        reply: "id",
      }),
    ).rejects.toThrow(/Only the linked dispatcher/);
  });

  it("reads the admitted rows back as the pick printed them", () => {
    expect(
      parseAdmittedRows(
        "A\t-\t-\t/r\tmtask\t3\tfeature\nnote: x\nB\tsonnet\thigh\t/r\t-\t-\tbug\tresume=1234abcd\tdriver=a1234567890\treserve\texecutor=codex\n",
      ),
    ).toEqual([
      {
        id: "A",
        model: "-",
        effort: "-",
        repo: "/r",
        workflow: "mtask",
        difficulty: "3",
        kind: "feature",
      },
      {
        id: "B",
        model: "sonnet",
        effort: "high",
        repo: "/r",
        workflow: "-",
        difficulty: "-",
        kind: "bug",
        resume: "1234abcd",
        driver: "a1234567890",
        reserve: true,
        executor: "codex",
      },
    ]);
  });
});
