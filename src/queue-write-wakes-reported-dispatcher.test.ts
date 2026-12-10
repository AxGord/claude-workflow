import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Engine, MAIN_WAKE_OWED_KEY, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { ownerPid, OWNER_PID_ENV } from "./owner-pid.js";
import { pickQueue, readQueue } from "./queue.js";
import { Storage } from "./storage.js";
import { cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

async function campaign(linked: boolean, pending = true, legacyReport = false) {
  vi.stubEnv("WF_DISPATCHER", "1");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-report-refill-")));
  dirs.push(dir);
  const workflows = path.join(dir, "workflows");
  fs.mkdirSync(workflows);
  const queue = path.join(dir, "queue.yaml");
  fs.writeFileSync(
    queue,
    `batch_size: 0
reserve_slots: 1
tasks:
  - {id: URGENT, priority: urgent, status: pending, repo: ${dir}, workflow: batch-task, difficulty: 3}
` +
      (pending
        ? `  - {id: NEXT, status: pending, repo: ${dir}, workflow: batch-task, difficulty: 3, touches: [next.ts]}
  - {id: LATER, status: pending, repo: ${dir}, workflow: batch-task, difficulty: 3, touches: [later.ts]}
`
        : ""),
  );
  fs.writeFileSync(
    path.join(workflows, "slice-dispatch.yaml"),
    `name: slice-dispatch
extends: batch
states:
  cross_check:
    type: exec
    command: "true"
    on_success: report
    on_error: report
` +
      (legacyReport
        ? `  report:
    prompt: Campaign summary
    transitions:
      done: finish
`
        : ""),
  );

  const stateDir = path.join(dir, "state");
  const executor = new Executor();
  const execute = executor.execute.bind(executor);
  // Run the real picker in process so the inherited pick does not need a prebuilt CLI.
  const pick = vi.fn(async () => {
    const result = await pickQueue(queue);
    return {
      type: "exec" as const,
      success: result.code === 0,
      exit_code: result.code,
      stdout: result.admitted.map(line => line.id).join("\n"),
      stderr: "",
    };
  });
  vi.spyOn(executor, "execute").mockImplementation(async (...args) => {
    const [state, , context] = args;
    if (context?.step === "slice-dispatch/pick") return pick();
    if (context?.step === "slice-dispatch/cross_check") {
      // The project's cross-check is a shell no-op, with either exit routed to report.
      const result = spawnSync("sh", ["-c", state.command!], { encoding: "utf8" });
      if (result.error) throw result.error;
      return {
        type: "exec",
        success: result.status === 0,
        exit_code: result.status ?? 1,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    return execute(...args);
  });
  function server() {
    const storage = new Storage(stateDir, { eventLog: false });
    const loader = new Loader(templates, workflows, null);
    const engine = new Engine(storage, loader, executor);
    const handlers = new Map<
      string,
      (args: object) => Promise<{
        isError?: boolean;
        content: Array<{ text: string }>;
      }>
    >();
    registerTools(
      {
        registerTool: (name: string, _config: unknown, handler: never) =>
          handlers.set(name, handler),
      } as never,
      engine,
      {} as never,
      loader,
      storage,
    );
    const call = async (name: string, args: object) => {
      const result = await handlers.get(name)!(args);
      const { text } = result.content[0];
      expect(result.isError, text).toBeUndefined();
      return text;
    };
    const header = (batch_size: number) =>
      call("queue_header", { file: queue, batch_size, reason: "reopen ordinary slots" });
    return { engine, storage, call, header };
  }
  const { engine, storage, call, header } = server();

  const started = await call("start", {
    workflow: "slice-dispatch",
    cwd: dir,
    reply: "id",
    context: { queue_file: queue, task_workflow: "batch-task" },
  });
  const id = /SESSION: (\w+)/.exec(started)![1];
  const state = () => storage.read(id)!.stack[0].current_state;
  const statusOf = (task: string) => readQueue(queue).lines.find(line => line.id === task)?.status;
  const move = (transition: string) => call("transition", { session_id: id, transition });
  const dryRun = () => call("queue_next", { file: queue, dry_run: true });

  await move("continue");
  await move("ready");
  const actor = "ae7ba885586291184";
  await call("link_agent", { session_id: id, agent_id: actor });
  expect(state()).toBe("dispatch");
  expect(statusOf("URGENT")).toBe("running");
  const child = await call("start", {
    workflow: "batch-task",
    parent_session_id: id,
    actor,
    cwd: dir,
    reply: "id",
    context: { task: "URGENT", difficulty: "3" },
  });
  const childId = /SESSION: (\w+)/.exec(child)![1];
  if (!linked) await storage.update(id, session => session && { ...session, agent_id: undefined });
  await move("dispatched");
  await move("slot_free");
  expect(state()).toBe("collect");
  await call("queue_mark", { file: queue, id: "URGENT", to: "done" });
  await engine.abort(childId);
  await move("stalled");
  expect(state()).toBe("report");

  const wake = () => storage.read(id)!.context[WAKE_OWED_KEY];
  return { id, state, statusOf, header, dryRun, move, pick, wake, storage, queue, engine, server };
}

it("reopening the window at report runs the linked dispatcher's pick once", async () => {
  const { state, statusOf, header, dryRun, pick, wake } = await campaign(true);
  expect(await dryRun()).not.toContain("WOULD ADMIT NEXT");
  const previousPicks = pick.mock.calls.length;

  const reply = await header(1);
  expect(reply).toContain('message: "dispatch"');
  expect(wake()).toBeTypeOf("string");
  expect(state()).toBe("dispatch");
  expect(statusOf("NEXT")).toBe("running");
  expect(await header(2)).not.toContain("the pick is owed");
  expect(await dryRun()).toContain("WOULD ADMIT LATER");
  expect(statusOf("NEXT")).toBe("running");
  expect(statusOf("LATER")).toBe("pending");
  expect(pick).toHaveBeenCalledTimes(previousPicks + 1);
});

it("reopening the window at report names the transition for a main-driven dispatcher", async () => {
  const { id, state, statusOf, header, dryRun, move, storage } = await campaign(false);
  const reply = await header(1);
  expect(state()).toBe("report");
  expect(statusOf("NEXT")).toBe("pending");
  const preview = await dryRun();
  expect(preview).toContain("WOULD ADMIT NEXT");
  expect(reply).toContain(`transition({ session_id: "${id}", transition: "refill" })`);

  const owed = storage.read(id)!.context[MAIN_WAKE_OWED_KEY] as { id: string; message: string };
  expect(owed?.message).toContain(id);
  await header(2);
  expect(storage.read(id)!.context[MAIN_WAKE_OWED_KEY]).toEqual(owed);

  await move("refill");
  expect(storage.read(id)!.context[MAIN_WAKE_OWED_KEY]).toBeUndefined();
  expect(state()).toBe("dispatch");
  expect(statusOf("NEXT")).toBe("running");
});

it("reopening the window with nothing admissible leaves report alone", async () => {
  const { state, header, pick, wake } = await campaign(true, false);
  const previousPicks = pick.mock.calls.length;
  await header(1);
  expect(state()).toBe("report");
  expect(pick).toHaveBeenCalledTimes(previousPicks);
  expect(wake()).toBeUndefined();
});

it("a project report without refill stays at report", async () => {
  const { state, header, dryRun, wake } = await campaign(true, true, true);
  expect(await header(1)).toBe("batch_size 0 → 1  # reopen ordinary slots");
  expect(await dryRun()).toContain("WOULD ADMIT NEXT");
  expect(state()).toBe("report");
  expect(wake()).toBeUndefined();
});

function holdFirstSessionWrite(storage: Storage, id: string) {
  const update = storage.update.bind(storage);
  const write = storage.write.bind(storage);
  let picking!: () => void;
  let release!: () => void;
  const pickWriteStarted = new Promise<void>(resolve => {
    picking = resolve;
  });
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  let writes = 0;
  const pause = async (session: string) => {
    if (session !== id) return;
    writes += 1;
    if (writes !== 1) return;
    picking();
    await held;
  };
  vi.spyOn(storage, "update").mockImplementation(async (session, change) => {
    await pause(session);
    return update(session, change);
  });
  vi.spyOn(storage, "write").mockImplementation(async (session, next) => {
    await pause(session);
    await write(session, next);
  });
  return { pickWriteStarted, release, writesStarted: () => writes };
}

it("overlapping header writes serialize the refill before the pick state is persisted", async () => {
  const { id, state, statusOf, header, pick, storage, engine } = await campaign(true);
  const previousPicks = pick.mock.calls.length;
  const { pickWriteStarted, release, writesStarted } = holdFirstSessionWrite(storage, id);
  const first = header(1);
  let second: Promise<string> | undefined;
  try {
    await Promise.race([pickWriteStarted, first]);
    // Commit a second admissible write while the first still has report on disk.
    const onWrite = vi.spyOn(engine, "pickOnQueueWrite");
    second = header(2);
    await vi.waitFor(() => expect(onWrite).toHaveBeenCalledOnce());
    expect(writesStarted()).toBe(1);
  } finally {
    release();
    await Promise.all([first, second]);
  }
  expect(await first).toContain('message: "dispatch"');
  expect(await second).not.toContain('message: "dispatch"');
  expect(pick).toHaveBeenCalledTimes(previousPicks + 1);
  expect(state()).toBe("dispatch");
  expect(statusOf("NEXT")).toBe("running");
  expect(statusOf("LATER")).toBe("running");
});

it("two engines sharing session files claim the report refill once", async () => {
  const { id, state, statusOf, header, pick, storage, server, wake } = await campaign(true);
  const second = server();
  const previousPicks = pick.mock.calls.length;
  const { pickWriteStarted, release } = holdFirstSessionWrite(storage, id);
  const first = header(1);
  try {
    await Promise.race([pickWriteStarted, first]);
    expect(state()).toBe("report");
    expect(await second.header(2)).toContain('message: "dispatch"');
  } finally {
    release();
    await first;
  }
  expect(await first).not.toContain('message: "dispatch"');
  expect(pick).toHaveBeenCalledTimes(previousPicks + 1);
  expect(state()).toBe("dispatch");
  expect(wake()).toBeTypeOf("string");
  const persisted = storage.read(id)!;
  expect(
    persisted.history.filter(entry => entry.from === "report" && entry.via === "refill"),
  ).toHaveLength(1);
  expect(persisted.last_action_result?.stdout).toBe("NEXT\nLATER");
  expect(statusOf("NEXT")).toBe("running");
  expect(statusOf("LATER")).toBe("running");
});

it.each(["owning", "foreign"])(
  "a failed automatic refill gives the %s queue writer a usable recovery instruction",
  async ownership => {
    const { id, state, header, pick, wake, queue, move, statusOf } = await campaign(true);
    const owner = ownerPid();
    const originalOwner = process.env[OWNER_PID_ENV];
    if (ownership === "foreign") vi.stubEnv(OWNER_PID_ENV, String(owner + 1));
    pick.mockResolvedValueOnce({
      type: "exec",
      success: false,
      exit_code: 1,
      stdout: "",
      stderr: "pick failed",
    });

    const reply = await header(1);
    expect(reply).toContain("batch_size 0 → 1");
    expect(readQueue(queue).header.batch_size).toBe("1");
    expect(state()).toBe("pick_failed");
    expect(wake()).toBeUndefined();
    expect(reply).toContain(`dispatcher session ${id} (now at pick_failed)`);
    const retry = `transition({ session_id: "${id}", transition: "retry" })`;
    if (ownership === "foreign") {
      expect(reply).toContain(
        `ask the conversation that owns dispatcher session ${id} (PID ${owner}) to take \`retry\``,
      );
      expect(reply).not.toContain(retry);
      vi.stubEnv(OWNER_PID_ENV, originalOwner);
    } else {
      expect(reply).toContain(retry);
    }

    await move("retry");
    expect(state()).toBe("dispatch");
    expect(statusOf("NEXT")).toBe("running");
  },
);
