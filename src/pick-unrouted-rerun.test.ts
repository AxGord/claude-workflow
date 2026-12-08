import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { pickQueue, planPick, readQueue } from "./queue.js";
import { Storage } from "./storage.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const dirs: string[] = [];
afterEach(() => {
  delete process.env.WF_DISPATCHER;
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

async function setupPick(onDisk = false) {
  process.env.WF_DISPATCHER = "1";
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-stuck-pick-")));
  dirs.push(dir);
  const queueDir = path.join(dir, "queue");
  fs.mkdirSync(queueDir);
  const queue = path.join(queueDir, "q.yaml");
  fs.writeFileSync(
    queue,
    `batch_size: 3\noverlap: files\ntasks:\n  - {id: RUN, status: running, touches: [r.ts], repo: ${dir}, workflow: batch-task, difficulty: 3}\n`,
  );
  const storage = onDisk ? new Storage(path.join(dir, "sessions")) : new InMemoryStorage();
  const loader = new Loader(templates, dir, null);
  const executor = new Executor();
  const engine = new Engine(storage, loader, executor);
  const handlers = new Map<
    string,
    (a: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h) } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const call = (name: string, args: object) => handlers.get(name)!(args);
  const started = await call("start", { workflow: "batch", cwd: dir, reply: "id" });
  const id = /SESSION: (\w+)/.exec(started.content[0].text)![1];
  await call("context_set", { session_id: id, key: "queue_file", value: queue });
  await call("context_set", { session_id: id, key: "task_workflow", value: "batch-task" });
  await call("transition", { session_id: id, transition: "continue" });
  await call("link_agent", { session_id: id, agent_id: "ae7ba885586291184" });
  const session = storage.read(id)!;
  // Model the persisted state after a pick finished without its exit being routed.
  session.stack[session.active_frame].current_state = "pick";
  await storage.write(id, session);
  expect(engine.getStatus(id).prompt).toContain("not running — its last run was not routed");
  return { dir, queue, storage, loader, executor, engine, call, id, session };
}

async function exercisePick(mockExec: boolean, viaStatus = false) {
  const { dir, queue, storage, executor, call, id, session } = await setupPick();
  if (mockExec)
    vi.spyOn(executor, "execute").mockImplementation(async () => {
      await pickQueue(queue);
      return { type: "exec", success: true, exit_code: 0, stdout: "", stderr: "" };
    });
  if (viaStatus) {
    fs.appendFileSync(
      queue,
      `  - {id: A, status: pending, difficulty: 3, touches: [a.ts], repo: ${dir}, text: x}\n`,
    );
  }
  const result = viaStatus
    ? await call("status", { session_id: id })
    : await call("queue_add", {
        file: queue,
        task: {
          id: "A",
          status: "pending",
          difficulty: 3,
          touches: ["a.ts"],
          repo: dir,
          text: "x",
        },
      });
  expect(result.isError).toBeUndefined();
  const tasks = (
    parse(fs.readFileSync(queue, "utf8")) as { tasks: { id: string; status: string }[] }
  ).tasks;
  expect(storage.read(id)!.stack[session.active_frame].current_state).toBe("dispatch");
  expect(tasks.find(t => t.id === "A")?.status).toBe("running");
  expect(result.content[0].text).toContain(
    viaStatus ? "INTERRUPTED STEP RUN AGAIN" : "engine ran the pick",
  );
  if (!viaStatus) expect(storage.read(id)!.context.wake_owed).toBeTruthy();
}

it("queue_add reruns an unrouted dispatcher pick and admits the new line", () =>
  exercisePick(false));
it("routes and wakes a recovered pick", () => exercisePick(true));
it("status reruns a markerless exec", () => exercisePick(true, true));

it.each(["queue_edit", "status"])(
  "routes a recorded pick with no pending lines on %s",
  async tool => {
    const { dir, queue, storage, executor, call, id, session } = await setupPick();
    const execute = vi.spyOn(executor, "execute");
    fs.writeFileSync(
      queue,
      fs.readFileSync(queue, "utf8").replace("status: running", "status: pending"),
    );
    expect((await pickQueue(queue)).admitted.map(line => line.id)).toEqual(["RUN"]);
    const out = path.join(dir, "pick.out");
    const err = path.join(dir, "pick.err");
    const rc = path.join(dir, "pick.rc");
    fs.writeFileSync(out, "RUN was admitted\n");
    fs.writeFileSync(err, "");
    fs.writeFileSync(rc, "0\n");
    await storage.write(id, {
      ...session,
      running_exec: {
        frame: session.active_frame,
        state: "pick",
        out,
        err,
        rc,
        pgid: 0,
        started_at: new Date().toISOString(),
        boot_ms: 0,
      },
    });
    expect(planPick(readQueue(queue)).admitted).toEqual([]);
    const result = await call(
      tool,
      tool === "status"
        ? { session_id: id }
        : { file: queue, id: "RUN", set: { priority: "high" } },
    );
    expect(result.isError).toBeUndefined();
    const routed = storage.read(id)!;
    expect(routed.stack[routed.active_frame].current_state).toBe("dispatch");
    expect(routed.last_action_result).toMatchObject({ stdout: "RUN was admitted\n" });
    expect(routed.running_exec).toBeUndefined();
    expect(routed.context.slot_owed).toBeFalsy();
    if (tool === "queue_edit") expect(routed.context.wake_owed).toBeTruthy();
    expect(execute).not.toHaveBeenCalled();
  },
);

it("claims a markerless exec once when two engines recover it concurrently", async () => {
  const { dir, storage, loader, executor, engine, id } = await setupPick(true);
  const other = new Engine(new Storage(path.join(dir, "sessions")), loader, executor);
  const execute = vi.spyOn(executor, "execute").mockResolvedValue({
    type: "exec",
    success: true,
    exit_code: 0,
    stdout: "",
    stderr: "",
  });

  const results = await Promise.all([engine.adoptOrphanedExec(id), other.adoptOrphanedExec(id)]);
  expect(results.filter(result => result !== null)).toHaveLength(1);
  expect(execute).toHaveBeenCalledTimes(1);
  const routed = storage.read(id)!;
  expect(routed.stack[routed.active_frame].current_state).toBe("dispatch");
  expect(routed.pending_action).toBeUndefined();
});
