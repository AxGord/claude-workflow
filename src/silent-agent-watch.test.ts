import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { foldTurn } from "./agent-watch.js";
import { Engine, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { handbacksOf } from "./handback.js";
import { Loader } from "./loader.js";
import { agentWatchAfter, readQueue } from "./queue.js";
import { judgeAgent, watchLimits } from "./stale.js";
import { InMemoryStorage, cleanupDir, createTestLoader } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

// ENG-SILENT-AGENT-WATCH: a linked agent that gave no sign (a permission prompt nobody answers), or whose last line never
// reached its driver, leaves the step standing for hours. The watchdog pings the driver first, and only an agent still
// silent after that is the parent's; a lost line is handed to the driver.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = path.join(ROOT, "templates");
const AGENT = "ae7ba885586291184";
const DRIVER = "a1111111111111111";
const MIN = 60 * 1000;
const dirs: string[] = [];
afterEach(() => {
  delete process.env.WF_DISPATCHER;
  for (const d of dirs.splice(0)) cleanupDir(d);
});

/** A task workflow whose `work` state sets its own limits, and whose `quiet` state turns the watch off. */
const WATCHED_WF = `name: watched
initial: work
driver: { model: haiku, effort: low, prompt_ref: task-driver }
states:
  work:
    ping_after: 300
    parent_after: 120
    prompt: work
    transitions: { done: end }
  end:
    prompt: end
    terminal: true
`;

let agents = 0;
/** A fresh agent id: every test's transcripts share one projects folder. */
const agentId = (): string => `ab${String(++agents).padStart(15, "0")}`;

const transcriptPath = (agent: string): string =>
  path.join(
    process.env.CLAUDE_CONFIG_DIR!,
    "projects",
    "watch",
    "conversation",
    "subagents",
    `agent-${agent}.jsonl`,
  );

type Row = Record<string, unknown>;
const stamp = (at: number): string => new Date(at).toISOString();
const say = (at: number, text: string, stop: string | null = "end_turn"): Row => ({
  type: "assistant",
  timestamp: stamp(at),
  message: { stop_reason: stop, content: [{ type: "text", text }] },
});
const use = (at: number, name: string, input: object = {}): Row => ({
  type: "assistant",
  timestamp: stamp(at),
  message: { stop_reason: "tool_use", content: [{ type: "tool_use", name, input }] },
});
const result = (at: number): Row => ({
  type: "user",
  timestamp: stamp(at),
  message: { content: [{ type: "tool_result", content: "ok" }] },
});
/** A message another agent sent it. */
const told = (at: number, text: string): Row => ({
  type: "user",
  timestamp: stamp(at),
  isMeta: true,
  origin: { kind: "coordinator" },
  message: { content: text },
});
const enforce = (at: number): Row => ({
  type: "user",
  timestamp: stamp(at),
  isMeta: true,
  rowSource: "harness",
  message: { content: "[handback-send-enforce] Your report has not been delivered." },
});

/** Append rows to an agent's transcript; its mtime is now, as after any write of the host's. */
function write(agent: string, ...rows: Row[]): void {
  const file = transcriptPath(agent);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map(r => JSON.stringify(r) + "\n").join(""));
}

interface Setup {
  readonly header?: string;
  readonly workflow?: string;
  readonly state?: string;
  readonly driver?: boolean;
}

const LIMITS = "agent_ping_after: 20\nagent_parent_after: 10\n";

async function campaign(opts: Setup = {}) {
  process.env.WF_DISPATCHER = "1";
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-agent-watch-")));
  dirs.push(dir);
  const workflows = path.join(dir, ".claude", "workflows");
  fs.mkdirSync(workflows, { recursive: true });
  fs.writeFileSync(path.join(workflows, "watched.yaml"), WATCHED_WF);
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, new Loader(TEMPLATES, dir, null), new Executor());
  // not in `dir`: the loader reads every yaml file there as a workflow
  const queue = path.join(dir, "batch", "queue.yaml");
  fs.mkdirSync(path.dirname(queue));
  fs.writeFileSync(
    queue,
    `batch_size: 2\n${opts.header ?? LIMITS}tasks:\n  - {id: T1, status: running}\n`,
  );
  const d = (await engine.start("batch")).sessionId;
  await storage.update(d, cur => {
    cur!.stack[cur!.active_frame].current_state = "collect";
    cur!.context.queue_file = queue;
    cur!.context.task_workflow = opts.workflow ?? "batch-task";
    return cur;
  });
  await engine.linkAgent(d, AGENT, "driver");
  const wt = path.join(dir, "wt");
  fs.mkdirSync(wt);
  const task = (
    await engine.start(opts.workflow ?? "batch-task", AGENT, d, dir, undefined, {
      task: "T1",
      wt,
    })
  ).sessionId;
  if (opts.driver !== false) await engine.linkAgent(task, DRIVER, "driver");
  await storage.update(task, cur => {
    cur!.stack[cur!.active_frame].current_state = opts.state ?? "work";
    return cur;
  });
  // files of the worktree made now would read as a sign of life: the clock of each test starts after them
  const base = Date.now() + 1000;
  const quietTree = (): void => fs.utimesSync(wt, new Date(base - MIN), new Date(base - MIN));
  quietTree();
  const link = async (role = "worker", session = task): Promise<string> => {
    const id = agentId();
    await engine.linkAgent(session, id, role);
    return id;
  };
  const lines = (at: number): string => engine.staleLines(d, true, at).join("\n");
  /** One watchdog pass at `base + minutes`; true when it owed the dispatcher a new wake. */
  const pass = async (minutes: number): Promise<boolean> => {
    await storage.update(d, cur => ({
      ...cur!,
      context: { ...cur!.context, [WAKE_OWED_KEY]: "" },
    }));
    await engine.watchdogPass(base + minutes * MIN);
    return storage.read(d)!.context[WAKE_OWED_KEY] !== "";
  };
  const records = (): string[] =>
    handbacksOf(storage.read(d)!.context)
      .filter(h => h.id.startsWith("NEEDS-PARENT:"))
      .map(h => h.text);
  const watch = (minutes: number) => engine.moduleDispatchPlan(d, base + minutes * MIN).watch;
  return { dir, wt, queue, storage, engine, d, task, base, link, lines, pass, records, watch };
}

describe("a silent linked agent", () => {
  it("is pinged through its driver once, and only one still silent after that is the parent's, once", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, use(c.base, "Bash"), result(c.base));

    expect(await c.pass(19)).toBe(false);
    expect(c.lines(c.base + 19 * MIN)).not.toContain("AGENT-PING");

    expect(await c.pass(21)).toBe(true);
    const pinged = c.lines(c.base + 22 * MIN);
    expect(pinged).toContain(
      `AGENT-PING task=T1 session=${c.task} driver=${DRIVER} agent=${worker} role=worker`,
    );
    expect(pinged).toContain("Driver ping: no step and no new file of yours for");
    expect(c.watch(22)).toEqual([expect.objectContaining({ task: "T1", driver: DRIVER })]);
    expect(c.records()).toEqual([]);

    // the ping reaching the agent is no sign of life of its own
    write(worker, told(c.base + 23 * MIN, "Driver ping: carry on"));
    const written = new Date(c.base + 23 * MIN);
    fs.utimesSync(transcriptPath(worker), written, written);
    expect(await c.pass(25)).toBe(false);
    expect(c.lines(c.base + 25 * MIN)).toContain("AGENT-PING");

    await c.pass(32);
    await c.pass(45);
    expect(c.records()).toHaveLength(1);
    expect(c.records()[0]).toContain(`reason=agent-stalled agent=${worker}`);
    expect(c.records()[0]).toContain(`driver=${DRIVER}`);
    expect(c.watch(45)).toEqual([]);
    // the watch decides about this session: the hour of `stale_task_after` adds no second notice
    await c.pass(120);
    expect(c.records()).toHaveLength(1);
    expect(c.lines(c.base + 120 * MIN)).not.toContain("reason=stale");
  });

  it("starts anew after a step of its own, and pings again for the next silence", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, use(c.base, "Bash"));
    await c.pass(21);
    const first = c.watch(22)[0].key;
    write(worker, result(c.base + 23 * MIN));
    expect(c.lines(c.base + 24 * MIN)).not.toContain("AGENT-PING");
    await c.pass(35);
    expect(c.records()).toEqual([]);
    expect(await c.pass(44)).toBe(true);
    expect(c.watch(45)[0].key).not.toBe(first);
  });

  it("starts anew after a new file in the task's folders", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, use(c.base, "Bash"));
    await c.pass(21);
    const file = path.join(c.wt, "progress.txt");
    fs.writeFileSync(file, "x\n");
    const at = new Date(c.base + 23 * MIN);
    fs.utimesSync(file, at, at);
    expect(c.lines(c.base + 24 * MIN)).not.toContain("AGENT-PING");
    await c.pass(33);
    expect(c.records()).toEqual([]);
  });

  it("is watched whatever its role: a tester, an investigator, a worker driving its own session", async () => {
    const c = await campaign();
    const tester = await c.link("tester");
    const investigator = await c.link("investigator");
    const own = agentId();
    const w = (await c.engine.start("subagent", undefined, c.task, c.dir)).sessionId;
    await c.engine.linkAgent(w, own);
    await c.pass(21);
    const lines = c.lines(c.base + 22 * MIN);
    expect(lines).toContain(`agent=${tester} role=tester`);
    expect(lines).toContain(`agent=${investigator} role=investigator`);
    expect(lines).toContain(`agent=${own} role=worker`);
    expect(lines).not.toContain(`agent=${DRIVER} role=`);
  });

  it("is not pinged while the session waits for the parent's answer", async () => {
    const c = await campaign();
    await c.link();
    await c.engine.setContext(c.task, "ask_parent", "which way?");
    expect(await c.pass(25)).toBe(false);
    expect(c.lines(c.base + 25 * MIN)).not.toContain("AGENT-PING");
  });

  it("is the parent's to message when the task has no driver agent", async () => {
    const c = await campaign({ driver: false });
    const worker = await c.link();
    await c.pass(21);
    await c.pass(22);
    expect(c.records()).toHaveLength(1);
    expect(c.records()[0]).toContain(`reason=agent-ping agent=${worker}`);
    expect(c.watch(22)).toEqual([]);
  });

  it("takes the limits of its state over the header's, without any header limit", async () => {
    const c = await campaign({ header: "", workflow: "watched" });
    await c.link();
    expect(await c.pass(4)).toBe(false);
    expect(await c.pass(6)).toBe(true);
    await c.pass(9);
    expect(c.records()[0]).toContain("reason=agent-stalled");
  });
});

describe("an agent whose last line never reached its driver", () => {
  const handBack = (at: number, message: string): Row[] => [
    use(at, "SubagentHandback", { message }),
    result(at + 1),
    enforce(at + 2),
    say(at + 3, "DELIVERED T1"),
  ];

  it("has that line handed to the driver, quoted, after the time a notification takes", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, ...handBack(c.base, "DONE abc123 report=/tmp/r.md\nmore"));
    expect(await c.pass(1)).toBe(false);
    expect(c.lines(c.base + MIN)).not.toContain("AGENT-LINE");

    expect(await c.pass(3)).toBe(true);
    const line = c.lines(c.base + 3 * MIN);
    expect(line).toContain(`AGENT-LINE task=T1 session=${c.task} driver=${DRIVER} agent=${worker}`);
    expect(line).toContain('Its last line, quoted: "DONE abc123 report=/tmp/r.md"');
    expect(c.watch(3)).toHaveLength(1);
    // once: the next pass owes no second wake
    expect(await c.pass(4)).toBe(false);
    // and a finished agent is never pinged for silence
    await c.pass(25);
    expect(c.lines(c.base + 25 * MIN)).not.toContain("AGENT-PING");
  });

  it("is not handed over when the driver acted on the notification", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, say(c.base - 500, "DONE abc123"));
    await c.storage.update(c.task, cur => ({
      ...cur!,
      history: [
        ...cur!.history,
        { frame: 0, event: "context_set", at: stamp(c.base), detail: "tokens_worker" },
      ],
    }));
    expect(await c.pass(3)).toBe(false);
    expect(c.lines(c.base + 3 * MIN)).not.toContain("AGENT-LINE");
  });

  it("is not a line of an earlier visit of the state", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, say(c.base - 10 * MIN, "DONE old-round"));
    expect(await c.pass(3)).toBe(false);
    expect(c.lines(c.base + 3 * MIN)).not.toContain("AGENT-LINE");
    // it owes this round's answer: silent from its link on
    await c.pass(21);
    expect(c.lines(c.base + 22 * MIN)).toContain("AGENT-PING");
  });

  it("is not a turn that a later message opened again", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, say(c.base, "DONE abc123"), told(c.base + 1, "one more thing"));
    await c.pass(3);
    expect(c.lines(c.base + 3 * MIN)).not.toContain("AGENT-LINE");
  });
});

describe("with no ping limit set", () => {
  it("keeps the stale rule of before: no ping, no line, the parent told after stale_task_after", async () => {
    const c = await campaign({ header: "" });
    const worker = await c.link();
    write(worker, say(c.base, "DONE abc123"));
    expect(await c.pass(25)).toBe(false);
    expect(c.lines(c.base + 25 * MIN)).not.toMatch(/AGENT-/);
    expect(c.records()).toEqual([]);
    const late = c.base + 130 * MIN;
    fs.utimesSync(transcriptPath(worker), new Date(c.base), new Date(c.base));
    expect(c.lines(late)).toContain("reason=stale");
  });
});

describe("the module of module mode", () => {
  it("sends the driver each watch message once", async () => {
    const c = await campaign();
    const worker = await c.link();
    write(worker, use(c.base, "Bash"));
    await c.pass(21);
    const { modulePass, moduleMemory } = await import("../hooks/module-dispatch.ts");
    const sent: { agent: string; text: string }[] = [];
    const io = {
      call: (name: string) =>
        Promise.resolve(
          name === "status"
            ? JSON.stringify({
                ...c.engine.moduleDispatchPlan(c.d, c.base + 22 * MIN),
                mode: "module",
                linked: "workflow-module",
                spawn: [],
              })
            : "",
        ),
      spawn: () => Promise.resolve({ deny: "no" }),
      send: (agent: string, text: string) => {
        sent.push({ agent, text });
        return Promise.resolve({ isDelivered: true });
      },
      now: () => Date.now(),
      log: () => undefined,
    };
    const memory = moduleMemory();
    await modulePass(io, c.d, memory);
    await modulePass(io, c.d, memory);
    expect(sent).toHaveLength(1);
    expect(sent[0].agent).toBe(DRIVER);
    expect(sent[0].text).toContain(`your agent ${worker} (worker)`);
  });
});

describe("the pure halves of the watch", () => {
  const row = (r: Row): string => JSON.stringify(r);

  it("counts an agent's own steps only: a message, a harness prompt and an API error are none", () => {
    const turn = foldTurn(
      [
        use(1000, "Bash"),
        result(2000),
        told(3000, "ping"),
        enforce(4000),
        { ...say(5000, "You've hit your limit", "stop_sequence"), isApiErrorMessage: true },
      ].map(row),
    );
    expect(turn.stepAt).toBe(2000);
    expect(turn.ended).toBeUndefined();
  });

  it("reads a finished turn and a hand-back as the end, and a later call as none", () => {
    expect(foldTurn([say(1000, "BLOCKED why")].map(row)).ended).toEqual({
      at: 1000,
      text: "BLOCKED why",
    });
    expect(foldTurn([say(1000, "BLOCKED why"), use(2000, "Bash")].map(row)).ended).toBeUndefined();
    expect(
      foldTurn([use(1000, "SubagentHandback", { message: "DONE x" })].map(row)).ended?.text,
    ).toBe("DONE x");
  });

  it("limits: state over header, a parent default, off without a ping limit", () => {
    const state = (s: object) => s as StateDefinition;
    expect(watchLimits(state({}), {})).toBeUndefined();
    expect(watchLimits(state({}), { parent: 60 })).toBeUndefined();
    expect(watchLimits(state({}), { ping: 1200 })).toEqual({ ping: 1200, parent: 600 });
    expect(watchLimits(state({ ping_after: 30, parent_after: 5 }), { ping: 1200 })).toEqual({
      ping: 30,
      parent: 5,
    });
    expect(watchLimits(state({ ping_after: 0 }), { ping: 1200 })).toBeUndefined();
    expect(watchLimits(state({ stale_after: 0 }), { ping: 1200 })).toBeUndefined();
    expect(watchLimits(state({ terminal: true }), { ping: 1200 })).toBeUndefined();
    const limits = { ping: 10, parent: 5 };
    const facts = { sign: 0, taken: false, delivered: true };
    expect(judgeAgent(facts, undefined, limits, 0, 60_000)).toBe("done");
  });

  it("refuses a header limit that is no whole number of minutes", async () => {
    const c = await campaign({ header: "agent_ping_after: soon\n" });
    expect(() => agentWatchAfter(readQueue(c.queue))).toThrow("agent_ping_after");
  });

  it("refuses the limits on a state that never reads them", () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    const { loader, dir } = createTestLoader({
      bad: {
        initial: "a",
        states: {
          a: { prompt: "a", transitions: { go: "b" } },
          b: { prompt: "b", terminal: true, ping_after: 5, parent_after: 5 },
        },
      },
    });
    dirs.push(dir);
    vi.restoreAllMocks();
    expect(loader.get("bad")).toBeUndefined();
    expect(errors.join("\n")).toContain('state "b" ping_after is never read on a terminal state');
    expect(errors.join("\n")).toContain('state "b" parent_after is never read on a terminal state');
  });

  it("both driver files and the dispatcher's say what a watch message is", () => {
    for (const f of ["templates/drivers/task-driver.md", "agents/driver.md"])
      expect(fs.readFileSync(path.join(ROOT, f), "utf8")).toContain("A `Watchdog` message");
    expect(fs.readFileSync(path.join(TEMPLATES, "drivers/dispatch-driver.md"), "utf8")).toContain(
      "`AGENT-PING` / `AGENT-LINE`",
    );
  });
});
