import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-QUEUE-ADD-WAKES-DISPATCHER: a queue write that makes a line admissible fills the free slot of the dispatcher
// agent's session by itself, so the parent sends no `lines added`.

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

const line = (id: string, dir: string) => ({
  id,
  status: "pending",
  difficulty: 3,
  touches: [`${id}.ts`],
  repo: dir,
  text: "x",
});

function mount() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-qwake-")));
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
  const session = async (agent: boolean): Promise<string> => {
    const s = await call("start", { workflow: "batch", cwd: dir, reply: "id" });
    const id = /SESSION: (\w+)/.exec(s.text)![1];
    await call("context_set", { session_id: id, key: "queue_file", value: queue });
    await call("context_set", { session_id: id, key: "task_workflow", value: "batch-task" });
    await call("transition", { session_id: id, transition: "continue" });
    await call("transition", { session_id: id, transition: "ready" });
    if (agent) await call("link_agent", { session_id: id, agent_id: AGENT });
    return id;
  };
  const stateOf = (id: string): string => {
    const s = storage.read(id)!;
    return s.stack[s.active_frame].current_state;
  };
  const running = (): string[] =>
    (parse(fs.readFileSync(queue, "utf8")) as { tasks: { id: string; status: string }[] }).tasks
      .filter(t => t.status === "running")
      .map(t => t.id);
  const startRunning = async (id: string) => {
    for (const task of running())
      await engine.start("batch-task", AGENT, id, dir, undefined, { task, difficulty: 3 });
  };
  return { dir, queue, call, write, session, storage, stateOf, running, startRunning };
}

describe("a queue write wakes the dispatcher that holds the queue", () => {
  it("queue_add at collect with a free slot admits the line with no transition call", async () => {
    const { call, write, session, queue, dir, storage, stateOf, running } = mount();
    write(3, task("RUN", "running", "r.ts"));
    const id = await session(true);
    expect(stateOf(id)).toBe("collect");
    const moves = storage.read(id)!.history.length;

    const r = await call("queue_add", { file: queue, task: line("A", dir) });

    expect(r.isError).toBeUndefined();
    expect(r.text).toContain(`the engine ran the pick for dispatcher session ${id}`);
    expect(r.text).not.toContain("tell its dispatcher");
    expect(r.text).toContain("no owning Claude Code conversation ID");
    expect(r.text).toContain(`SendMessage({ to: "${AGENT}", message: "dispatch" })`);
    expect(r.text).not.toContain("send it nothing");
    expect(stateOf(id)).toBe("dispatch");
    expect(running()).toContain("A");
    expect(storage.read(id)!.history.length).toBeGreaterThan(moves);
    expect(storage.read(id)!.context[WAKE_OWED_KEY]).toBeTypeOf("string");
    expect(storage.read(id)!.context[WAKE_OWED_KEY]).not.toBe("");
  });

  it("queue_add_batch takes the same pick", async () => {
    const { call, write, session, queue, dir, stateOf, running } = mount();
    write(3, task("RUN", "running", "r.ts"));
    const id = await session(true);
    const r = await call("queue_add_batch", {
      file: queue,
      lines: [line("B1", dir), line("B2", dir)],
    });
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain(`the engine ran the pick for dispatcher session ${id}`);
    expect(stateOf(id)).toBe("dispatch");
    expect(running()).toEqual(["RUN", "B1", "B2"]);
  });

  it("queue_edit that unparks a line takes the same pick", async () => {
    const { call, write, session, queue, dir, stateOf, running } = mount();
    write(
      3,
      task("RUN", "running", "r.ts") +
        `  - {id: P, status: pending, parked: true, touches: [p.ts], repo: ${dir}, workflow: batch-task, difficulty: 3}\n`,
    );
    const id = await session(true);
    expect(stateOf(id)).toBe("collect");
    const r = await call("queue_edit", { file: queue, id: "P", set: { parked: null } });
    expect(r.isError).toBeUndefined();
    expect(stateOf(id)).toBe("dispatch");
    expect(running()).toContain("P");
  });

  it("a full window admits nothing and moves nothing", async () => {
    const { call, write, session, queue, dir, storage, stateOf, running } = mount();
    write(1, task("RUN", "running", "r.ts"));
    const id = await session(true);
    const moves = storage.read(id)!.history.length;

    const r = await call("queue_add", { file: queue, task: line("A", dir) });

    expect(r.text).not.toContain("the engine ran the pick");
    expect(stateOf(id)).toBe("collect");
    expect(storage.read(id)!.history.length).toBe(moves);
    expect(running()).toEqual(["RUN"]);
    expect(storage.read(id)!.context[WAKE_OWED_KEY]).toBeUndefined();
  });

  it("a session the main conversation drives is the caller's: told the refill call, nothing moved", async () => {
    const { call, write, session, queue, dir, stateOf, running } = mount();
    write(3, task("RUN", "running", "r.ts"));
    const id = await session(false);

    const r = await call("queue_add", { file: queue, task: line("A", dir) });

    expect(r.text).toContain(`transition({ session_id: "${id}", transition: "refill" })`);
    expect(stateOf(id)).toBe("collect");
    expect(running()).toEqual(["RUN"]);
  });

  it("a write while the session dispatches is owed until collect, and no line is admitted twice", async () => {
    const { call, write, session, queue, dir, stateOf, running, startRunning } = mount();
    write(3, task("RUN", "running", "r.ts"));
    const id = await session(true);
    await call("queue_add", { file: queue, task: line("A", dir) });
    expect(stateOf(id)).toBe("dispatch");
    await startRunning(id);

    const second = await call("queue_add", { file: queue, task: line("B", dir) });
    expect(second.text).toContain(`dispatcher session ${id} is at dispatch; the next pick is owed`);
    expect(second.text).toContain("no owning Claude Code conversation ID");
    expect(second.text).toContain(`SendMessage({ to: "${AGENT}", message: "dispatch" })`);
    expect(stateOf(id)).toBe("dispatch");
    expect(running()).toEqual(["RUN", "A"]);

    // the dispatcher's own `dispatched` re-enters collect: the owed pick admits B, once
    const moved = await call("transition", { session_id: id, transition: "dispatched" });
    expect(moved.isError).toBeUndefined();
    expect(stateOf(id)).toBe("dispatch");
    expect(running()).toEqual(["RUN", "A", "B"]);
  });

  it("the dispatcher's own move clears the wake the pane would send", async () => {
    const { call, write, session, queue, dir, storage, startRunning } = mount();
    write(3, task("RUN", "running", "r.ts"));
    const id = await session(true);
    await call("queue_add", { file: queue, task: line("A", dir) });
    await startRunning(id);
    expect(storage.read(id)!.context[WAKE_OWED_KEY]).not.toBe("");
    await call("transition", { session_id: id, transition: "dispatched" });
    expect(storage.read(id)!.context[WAKE_OWED_KEY]).toBe("");
  });

  it("the protocol texts no longer ask the parent to send `lines added`", () => {
    const read = (...p: string[]): string => fs.readFileSync(path.join(ROOT, ...p), "utf8");
    const driver = read("templates", "drivers", "dispatch-driver.md");
    const batch = read("templates", "batch.yaml");
    const tools = read("src", "tools.ts");
    for (const text of [driver, batch, tools]) expect(text).not.toContain("tell its dispatcher");
    expect(driver).toContain(
      "the owning conversation's workflow module sends this after an automatic pick",
    );
    expect(driver).toContain("`slot_free` refused and D stands at `dispatch`");
    expect(driver).toContain("in the `set` of the `dispatched` call");
    expect(read("docs", "queue.md")).toContain("even with the plan pane closed");
    expect(batch).toContain("the engine takes the pick of a queue write itself");
    expect(read("src", "driver.ts")).not.toContain(
      "`lines added` to the dispatcher after a `queue_add`",
    );
  });
});
