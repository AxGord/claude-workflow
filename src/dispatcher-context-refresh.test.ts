import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SPAWN_DEPTH_ENV } from "./driver.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir, createFixtureDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";
import { DispatcherObjectSchema } from "./types.js";

// ENG-DISPATCHER-COMPACT-NOT-ROTATE: the engine never replaces a dispatcher agent (it auto-compacts); a dead or
// broken one is replaced by hand, and the engine then lists the drivers the fresh one rebinds.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f: string): string => fs.readFileSync(path.join(ROOT, f), "utf8");
const MIN = 60_000;
const OLD = "a1000000000000001";
const FRESH = "a2000000000000002";
const DRIVER = "a3000000000000003";

describe("the dispatcher: block's retired refresh key", () => {
  const base = { model: "haiku", effort: "low", prompt_ref: "dispatch-driver" };
  it("a workflow written for an earlier release still loads: the key is accepted and ignored", () => {
    expect(DispatcherObjectSchema.safeParse({ ...base, refresh: false }).success).toBe(true);
    expect(
      DispatcherObjectSchema.safeParse({
        ...base,
        refresh: { idle_minutes: 30, context_tokens: 100000 },
      }).success,
    ).toBe(true);
    expect(DispatcherObjectSchema.safeParse({ ...base, other: 1 }).success).toBe(false);
  });
  it("bundled batch declares none and renders the rebind list in collect", () => {
    const empty = createFixtureDir({});
    try {
      const batch = new Loader(path.join(ROOT, "templates"), empty, null).get("batch");
      expect(batch?.dispatcher).not.toHaveProperty("refresh");
      expect(batch?.states.collect.prompt).toContain("{{rebind}}");
      expect(batch?.states.collect.prompt).not.toContain("{{refresh}}");
    } finally {
      cleanupDir(empty);
    }
  });
});

describe("the engine never replaces a dispatcher; a manual replacement is rebound", () => {
  let cfg: string;
  let savedCfg: string | undefined;
  const dirs: string[] = [];
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    cfg = fs.mkdtempSync(path.join(os.tmpdir(), "wf-refresh-cfg-"));
    savedCfg = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = cfg;
    for (const k of ["WF_T_DISP", SPAWN_DEPTH_ENV]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.WF_T_DISP = "1";
  });
  afterEach(() => {
    if (savedCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedCfg;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    cleanupDir(cfg);
    for (const d of dirs.splice(0)) cleanupDir(d);
  });

  /** The agent's transcript: one turn of `context` tokens. */
  const transcript = (agent: string, context: number): void => {
    const subs = path.join(cfg, "projects", "p", "conv", "subagents");
    fs.mkdirSync(subs, { recursive: true });
    fs.writeFileSync(
      path.join(subs, `agent-${agent}.jsonl`),
      JSON.stringify({
        type: "assistant",
        message: {
          id: `m-${agent}`,
          model: "claude-haiku-4-5",
          usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: context - 1 },
        },
      }) + "\n",
    );
  };

  const workflows = (collectPrompt = "collect\n{{rebind}}", dispatcherExtra: object = {}) => ({
    disp: {
      initial: "plan",
      dispatcher: {
        model: "haiku",
        effort: "low",
        prompt_ref: "dispatch-driver",
        env: "WF_T_DISP",
        after: "plan",
        ...dispatcherExtra,
      },
      states: {
        plan: { prompt: "plan", transitions: { ready: "collect" } },
        collect: {
          prompt: collectPrompt,
          full_on_revisit: true,
          transitions: { slot_free: "collect", refill: "collect", end: "fin" },
        },
        fin: { terminal: true, outcome: "complete" },
      },
    },
    task: {
      initial: "claim",
      states: {
        claim: { prompt: "claim", transitions: { go: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
  });

  async function dispatcher(o: { context: number; extra?: object }) {
    const dir = createFixtureDir(workflows("collect\n{{rebind}}", o.extra));
    dirs.push(dir);
    const storage = new InMemoryStorage();
    const loader = new Loader(null, dir, null);
    const engine = new Engine(storage, loader, new Executor());
    const d = (await engine.start("disp")).sessionId;
    await engine.linkAgent(d, OLD, "driver");
    transcript(OLD, o.context);
    /** The wake: the session's previous engine call was `idleMin` minutes ago, then one move into collect. */
    const wake = async (idleMin: number) => {
      await storage.update(d, cur =>
        cur ? { ...cur, updated_at: new Date(Date.now() - idleMin * MIN).toISOString() } : cur,
      );
      const at = storage.read(d)!.stack[0].current_state;
      return engine.transition(d, at === "plan" ? "ready" : "refill");
    };
    return { engine, storage, loader, d, wake };
  }

  it("no context size and no idle time ever shows REFRESH-DUE or a rebind", async () => {
    for (const [context, idle] of [
      [20_000, 1],
      [250_000, 5],
      [250_000, 120],
      [900_000, 600],
    ] as const) {
      const { wake, engine, d, storage } = await dispatcher({ context });
      const status = await wake(idle);
      expect(status.prompt).toBe("collect\nnone");
      expect(engine.getStatus(d).prompt).not.toContain("REFRESH");
      expect(engine.rebindingLines(d)).toEqual([]);
      const rec = storage.read(d)!;
      expect(rec).not.toHaveProperty("dispatcher_refresh");
      expect(rec).not.toHaveProperty("wake");
    }
  });

  it("a workflow that still declares `refresh:` replaces nothing either", async () => {
    const { wake, engine, d } = await dispatcher({
      context: 900_000,
      extra: { refresh: { idle_minutes: 1, context_tokens: 1 } },
    });
    expect((await wake(600)).prompt).toBe("collect\nnone");
    expect(engine.rebindingLines(d)).toEqual([]);
  });

  it("linking the same dispatcher again is no replacement", async () => {
    const { engine, storage, d } = await dispatcher({ context: 20_000 });
    await engine.linkAgent(d, OLD, "driver");
    expect(storage.read(d)!.context.dispatcher_replaced).toBeUndefined();
    expect(engine.rebindingLines(d)).toEqual([]);
  });

  it("linking a different dispatcher records the old one, and the REBIND list names each live driver until it records the rebind", async () => {
    const { engine, storage, d, wake } = await dispatcher({ context: 20_000 });
    const task = await engine.start("task", OLD, d, undefined, undefined, { task: "T1" });
    await wake(1);
    await engine.setContext(
      d,
      "tasks",
      `T1=${task.sessionId} driver=${DRIVER} T2=${"0".repeat(8)} driver=-`,
    );
    await engine.linkAgent(d, FRESH, "driver");
    expect(storage.read(d)!.context.dispatcher_replaced).toBe(OLD);
    const lines = engine.rebindingLines(d);
    expect(lines[0]).toContain(`REBIND: you (${FRESH}) replace dispatcher ${OLD}`);
    expect(lines[0]).toContain(
      `DISPATCHER CHANGED: your dispatcher is now ${FRESH}; nothing to do.`,
    );
    expect(lines[0]).toContain(
      "When main's message said the run was restarted, send NO message: only the context_set",
    );
    expect(lines.slice(1)).toEqual([
      `REBIND-TASK: task=T1 session=${task.sessionId} driver=${DRIVER}`,
    ]);
    expect(engine.getStatus(d).prompt).toContain("REBIND-TASK");
    await engine.setContext(d, "dispatcher_rebound", FRESH);
    expect(engine.rebindingLines(d)).toEqual([]);
    expect(engine.getStatus(d).prompt).toContain("collect\nnone");
    // a second replacement is rebound in its turn
    const THIRD = "a4000000000000004";
    await engine.linkAgent(d, THIRD, "driver");
    expect(storage.read(d)!.context.dispatcher_replaced).toBe(FRESH);
    expect(engine.rebindingLines(d)[0]).toContain(
      `REBIND: you (${THIRD}) replace dispatcher ${FRESH}`,
    );
  });

  it("a worker linked to the dispatcher session is no replacement", async () => {
    const { engine, d } = await dispatcher({ context: 20_000 });
    await engine.linkAgent(d, FRESH, "worker");
    expect(engine.rebindingLines(d)).toEqual([]);
  });

  it("after a replacement a task's answer still names the right driver: it rides the `tasks` key, not the agent", async () => {
    const { engine, storage, d } = await dispatcher({ context: 20_000 });
    const task = await engine.start("task", OLD, d, undefined, undefined, { task: "T1" });
    await engine.setContext(d, "tasks", `T1=${task.sessionId} driver=${DRIVER}`);
    await engine.linkAgent(d, FRESH, "driver");
    await engine.setContext(task.sessionId, "parent_answer", "route=go");
    expect(engine.parentAnswerLines(d)).toEqual([
      `PARENT-ANSWER: task=T1 session=${task.sessionId} driver=${DRIVER}: route=go`,
    ]);
    // the task session now names the fresh dispatcher, which its driver checks a relayed decision against
    expect(storage.read(task.sessionId)!.context.dispatcher_agent).toBe(FRESH);
  });

  it("a reply whose prompt lacks {{rebind}} (a heir's own collect) still carries the lines", async () => {
    const dir = createFixtureDir(workflows("an heir's collect"));
    dirs.push(dir);
    const storage = new InMemoryStorage();
    const loader = new Loader(null, dir, null);
    const engine = new Engine(storage, loader, new Executor());
    const handlers = new Map<
      string,
      (a: object) => Promise<{ content: Array<{ text: string }> }>
    >();
    const server = { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h) };
    registerTools(server as never, engine, {} as never, loader, storage);
    const call = async (n: string, a: object) => (await handlers.get(n)!(a)).content[0].text;
    const d = /SESSION: (\w+)/.exec(await call("start", { workflow: "disp", reply: "id" }))![1];
    await engine.linkAgent(d, OLD, "driver");
    transcript(OLD, 900_000);
    const reply = await call("transition", { session_id: d, transition: "ready" });
    expect(reply).toContain("an heir's collect");
    // the colon: the DRIVER block names the worktree path, which may carry the word
    expect(reply).not.toContain("REBIND:");
    expect(reply).not.toContain("REFRESH");
    await engine.linkAgent(d, FRESH, "driver");
    expect(await call("status", { session_id: d })).toContain(
      `REBIND: you (${FRESH}) replace dispatcher ${OLD}`,
    );
  });
});

describe("the instructions no rotation rests on", () => {
  const rules = read("templates/drivers/dispatch-driver.md");
  /** Every shipped text a dispatcher, a driver or main reads about it. */
  const shipped = [
    "templates/drivers/dispatch-driver.md",
    "templates/drivers/task-driver.md",
    "templates/batch.yaml",
    "templates/skills/wf-yaml-authoring/SKILL.md",
    "agents/driver.md",
    "agents/dispatcher.md",
    "docs/queue.md",
    "src/driver.ts",
    "src/engine.ts",
    "src/refresh.ts",
    "src/tools.ts",
    "src/types.ts",
  ];

  it("no shipped text still triggers or names an automatic rotation", () => {
    for (const f of shipped) {
      const text = read(f);
      for (const word of [
        "REFRESH-DUE",
        "REFRESH session=",
        "refresh_handed",
        "rotate=due",
        "cold wake",
        "{{refresh}}",
        "dispatcher_refresh",
        "decideRefresh",
      ])
        expect(text, `${f} names ${word}`).not.toContain(word);
    }
  });
  it("the dispatcher re-reads its instructions and its call after a context summary", () => {
    expect(rules).toContain("After a context summary");
    expect(rules).toContain('status({session_id: D, key: "dispatcher_call"})');
    expect(rules).toContain("TRIAL OVERRIDES");
    expect(rules).toContain("the engine records them, you send main nothing");
  });
  it("what the dispatcher kept only in its transcript is in context keys, and the hand-back bookkeeping is the engine's", () => {
    // ENG-HANDBACK-ENGINE-RECORD: the reminders and handed marks the dispatcher kept are the engine's records now
    expect(rules).not.toContain('key: "stale_reminded"');
    expect(rules).not.toContain('key: "asks_reminded"');
    expect(rules).not.toContain('key: "lessons_handed"');
    expect(rules).toContain("`drivers_respawned`");
    expect(rules).not.toContain("do not repeat it on later wakes unless the idle time doubled");
    expect(rules).not.toContain("lands_done");
    expect(rules).not.toContain("lessons_lands");
  });
  it("the one manual replacement path is documented: REBIND, dispatcher_rebound, RETIRE", () => {
    expect(rules).toContain('key: "dispatcher_rebound"');
    expect(rules).toContain("`REBIND-TASK: task=<ID> session=<P> driver=<id>`");
    expect(rules).toContain("## Replacement");
    expect(rules).toContain("`RETIRE new=<agent id>`");
  });
  it("a REBIND after a restart's Continue sends no DISPATCHER CHANGED: it would end the woken driver mid-work", () => {
    expect(rules).toContain("came with main's message that the run was restarted");
    expect(rules).toContain("send NO `DISPATCHER CHANGED`");
    expect(rules).toContain("Only record `dispatcher_rebound`");
    expect(rules).toContain(
      "A `REBIND:` line in the same reply is answered with `dispatcher_rebound` only",
    );
  });
  it("both driver files route reports once according to the actual spawner", () => {
    for (const f of ["templates/drivers/task-driver.md", "agents/driver.md"]) {
      const md = read(f);
      expect(md).toContain("`DISPATCHER CHANGED: your dispatcher is now <id>; nothing to do.`");
      const probe = md.split("A message `DISPATCHER CHANGED:")[1].split("## Last message")[0];
      const midFlow = probe.split("Mid-flow,")[1].split("Otherwise")[0];
      expect(midFlow).toContain("differs from `SPAWNER_DISPATCHER`");
      expect(midFlow).toContain("deliver the REBOUND by one `SubagentHandback`");
      expect(midFlow).toContain("call `status({session_id: P})`");
      expect(probe).toContain("never repeat that earlier line");
      const delivery = md.split("## Delivering reports")[1];
      expect(delivery).toContain('status({session_id: P, key: "dispatcher_agent"})');
      expect(delivery).toContain("linked id equals `SPAWNER_DISPATCHER`");
      expect(delivery).toContain("ONE `SubagentHandback`, never SendMessage");
      expect(delivery).toContain(
        "linked id differs from `SPAWNER_DISPATCHER`, SendMessage that id",
      );
      expect(delivery).toContain("apply these same rules to the new id once");
      expect(delivery).toContain("never deliver the same report again by either method");
      expect(delivery).toContain("`SPAWNER_DISPATCHER` is absent or lost");
    }
  });
  it("the dispatcher identifies itself on every driver spawn and re-spawn", () => {
    expect(rules).toContain("For every driver spawn or re-spawn");
    expect(rules).toContain("SPAWNER_DISPATCHER=<your linked agent id>");
    expect(rules).toContain("including on a re-spawn of an older task");
  });
  it("the DRIVER block lists the supported messages", () => {
    const driver = read("src/driver.ts");
    expect(driver).toContain("The dispatcher sends you no message");
    expect(driver).toContain("The ENGINE records every hand-back below when it arises");
    expect(driver).toContain("CODEX-WAIT task=<ID>");
    expect(driver).not.toContain("REFRESH");
  });
});
