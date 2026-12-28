// ENG-CLOUD-WINDOW-PICK, the dispatcher's side: a line of the cloud window has no task session on this machine, so no guard
// asks for one, the run does not end while the cloud holds a line, and a raise of `cloud_slots` is picked at once with
// nobody woken.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { readQueue, returnFromCloud } from "./queue.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";
import type { SessionState } from "./types.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = path.join(ROOT, "templates");
const AGENT = "ae7ba885586291184";

const argv = process.argv;
const dirs: string[] = [];
beforeEach(() => {
  process.env.WF_DISPATCHER = "1";
});
afterEach(() => {
  delete process.env.WF_DISPATCHER;
  delete process.env.STATE_DIR;
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});
function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-second-window-")));
  dirs.push(d);
  return d;
}

const task = (id: string, status: string, more = ""): string =>
  `  - {id: ${id}, status: ${status}, touches: [${id}.ts], repo: REPO, workflow: batch-task, difficulty: 3${more}}\n`;

/** A dispatcher agent's session, driven by the tools up to its first pick of `tasks`. */
async function run(head: string, tasks: string) {
  const dir = tmp();
  const queue = path.join(dir, "q.yaml");
  fs.writeFileSync(queue, `${head}tasks:\n${tasks}`.replaceAll("REPO", dir));
  const storage = new InMemoryStorage();
  const loader = new Loader(TEMPLATES, dir, null);
  const engine = new Engine(storage, loader, new Executor());
  type Handler = (a: object) => Promise<{ isError?: boolean; content: { text: string }[] }>;
  const handlers = new Map<string, Handler>();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: Handler) => handlers.set(n, h) } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const call = async (name: string, args: object): Promise<string> =>
    (await handlers.get(name)!(args)).content[0].text;
  const started = await call("start", { workflow: "batch", cwd: dir, reply: "id" });
  const id = /SESSION: (\w+)/.exec(started)![1];
  await call("context_set", { session_id: id, key: "queue_file", value: queue });
  await call("context_set", { session_id: id, key: "task_workflow", value: "batch-task" });
  await call("transition", { session_id: id, transition: "continue" });
  await call("transition", { session_id: id, transition: "ready" });
  await call("link_agent", { session_id: id, agent_id: AGENT });
  const session = (): SessionState => storage.read(id)!;
  const state = (): string => session().stack[session().active_frame].current_state;
  const windowOf = (line: string) => readQueue(queue).lines.find(l => l.id === line)!.meta.window;
  return { dir, queue, engine, call, id, session, state, windowOf };
}
const wakes = (s: SessionState): string[] =>
  ["wake_owed", "main_wake_owed"].filter(k => (s.context[k] ?? "") !== "");

describe("a dispatcher whose queue has a cloud window", () => {
  it("dispatches only what runs here, and asks for no session of a cloud line", async () => {
    const m = await run(
      "batch_size: 1\ncloud_slots: 1\n",
      task("C", "pending", ", cloud: true") + task("A", "pending"),
    );
    expect(m.state()).toBe("dispatch");
    const plan = m.engine.moduleDispatchPlan(m.id);
    expect(plan.start.map(s => s.task)).toEqual(["A"]);
    const refused = await m.call("transition", { session_id: m.id, transition: "dispatched" });
    expect(refused).toContain("running queue line(s) A have no active task session");
  });

  it("goes on waiting while only the cloud runs lines; a returned line is picked here", async () => {
    const m = await run("batch_size: 1\ncloud_slots: 1\n", task("C", "pending", ", cloud: true"));
    expect(m.state()).toBe("collect");
    expect(m.windowOf("C")).toBe("cloud");
    await expect(m.engine.transition(m.id, "stalled")).rejects.toThrow(
      /run in the cloud window \(C\)/u,
    );
    await returnFromCloud(m.queue, "C", "cloud/C-result");
    const outcomes = await m.engine.pickOnQueueWrite(m.queue);
    expect(outcomes.map(o => o.kind)).toEqual(["picked"]);
    expect(m.engine.moduleDispatchPlan(m.id).start.map(s => s.task)).toEqual(["C"]);
  });

  it.each(["queue_header", "queue_edit"])(
    "%s that lets a line in is picked at once and wakes nobody",
    async tool => {
      const m = await run(
        `batch_size: 1\ncloud_slots: ${tool === "queue_header" ? 0 : 1}\n`,
        task("R", "running") + task("C", "pending", tool === "queue_header" ? ", cloud: true" : ""),
      );
      expect(m.state()).toBe("collect");
      const reply =
        tool === "queue_header"
          ? await m.call(tool, { file: m.queue, cloud_slots: 1 })
          : await m.call(tool, { file: m.queue, id: "C", set: { cloud: true } });
      expect(m.windowOf("C")).toBe("cloud");
      expect(m.state()).toBe("collect");
      expect(reply).not.toContain("note:");
      expect(wakes(m.session())).toEqual([]);
    },
  );

  it("the Last pick label turns stale when cloud_slots moves", async () => {
    const m = await run("batch_size: 1\ncloud_slots: 0\n", task("R", "running"));
    const status = () => m.call("status", { session_id: m.id });
    expect(await status()).toMatch(/under batch_size 1, cloud_slots 0\)/u);
    await m.call("queue_header", { file: m.queue, cloud_slots: 2 });
    expect(await status()).toContain("it is now batch_size 1, cloud_slots 2;");
  });
});

describe("wf-queue --header-set cloud_slots", () => {
  /** `wf-queue` in this process, its sessions in STATE_DIR. */
  async function cli(args: string[]): Promise<string> {
    const out: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(c => (out.push(String(c)), true));
    process.argv = ["node", "wf-queue", ...args];
    process.exitCode = undefined;
    vi.resetModules();
    await import("./queue-cli.js");
    for (let i = 0; i < 3000 && process.exitCode === undefined; i++)
      await new Promise(r => setTimeout(r, 10));
    spy.mockRestore();
    process.exitCode = undefined;
    return out.join("");
  }

  it("--cloud-result prints where a line's result is, and nothing when none came back", async () => {
    const file = path.join(tmp(), "q.yaml");
    fs.writeFileSync(
      file,
      `batch_size: 1\ncloud_slots: 1\ntasks:\n${task("C", "pending", ", cloud_result: cloud/C-result")}${task("A", "pending")}`,
    );
    expect(await cli([file, "--cloud-result", "C"])).toBe("cloud/C-result\n");
    expect(await cli([file, "--cloud-result", "A"])).toBe("");
  });

  it("fills the window through the linked dispatcher's pick, and the pick prints no row for its lines", async () => {
    const m = await run(
      "batch_size: 1\ncloud_slots: 0\n",
      task("R", "running") + task("C", "pending", ", cloud: true"),
    );
    const state = tmp();
    process.env.STATE_DIR = state;
    fs.writeFileSync(path.join(state, `${m.id}.json`), JSON.stringify(m.session()));
    expect(await cli([m.queue, "--header-set", "cloud_slots=1"])).toBe("cloud_slots 0 → 1\n");
    expect(m.windowOf("C")).toBe("cloud");
    const stored = JSON.parse(
      fs.readFileSync(path.join(state, `${m.id}.json`), "utf8"),
    ) as SessionState;
    expect(stored.stack[stored.active_frame].current_state).toBe("collect");
    expect(stored.last_action_result?.stdout).toBe("");
    expect(wakes(stored)).toEqual([]);
  });
});
