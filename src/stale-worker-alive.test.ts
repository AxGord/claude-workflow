import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";

const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

describe("stale task with a linked worker", () => {
  it("does not ask the parent to act when the worker is writing in its worktree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-worker-active-"));
    dirs.push(dir);
    const wt = path.join(dir, "worktree");
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, "worker-output.txt"), "worker is writing\n");
    const storage = new InMemoryStorage();
    const engine = new Engine(storage, new Loader(templates, dir, null), new Executor());
    const dispatcher = await engine.start("batch");
    const dispatchState = storage.read(dispatcher.sessionId)!;
    dispatchState.stack[dispatchState.active_frame].current_state = "collect";
    const queue = path.join(dir, "queue.yaml");
    fs.writeFileSync(
      queue,
      "batch_size: 2\nstale_task_after: 60\ntasks:\n  - id: T1\n    status: running\n",
    );
    dispatchState.context.queue_file = queue;
    await storage.write(dispatcher.sessionId, dispatchState);
    const dispatcherAgent = "ad111111111111111";
    await engine.linkAgent(dispatcher.sessionId, dispatcherAgent, "driver");
    const task = await engine.start(
      "batch-task",
      dispatcherAgent,
      dispatcher.sessionId,
      dir,
      undefined,
      { task: "T1", wt },
    );
    await engine.linkAgent(task.sessionId, "a1111111111111111", "driver");
    await engine.linkAgent(task.sessionId, "a2222222222222222", "worker");
    const taskState = storage.read(task.sessionId)!;
    taskState.stack[taskState.active_frame].current_state = "work";
    taskState.updated_at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    await storage.write(task.sessionId, taskState);

    const lines = engine.staleLines(dispatcher.sessionId, true).join("\n");
    expect(lines).toContain("worker active");
    expect(lines).toContain(": wait");
    expect(lines).not.toContain(`NEEDS-PARENT task=T1 session=${task.sessionId} reason=stale`);
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(path.join(wt, "worker-output.txt"), old, old);
    fs.utimesSync(wt, old, old);
    const stale = engine.staleLines(dispatcher.sessionId, true).join("\n");
    expect(stale).toContain(`NEEDS-PARENT task=T1 session=${task.sessionId} reason=stale`);
    const recorded = new Date(fs.statSync(wt).mtimeMs).toISOString();
    expect(stale).toContain(`worker last active ${recorded}`);
    const logs = `${wt}.log`;
    fs.mkdirSync(logs);
    expect(engine.staleLines(dispatcher.sessionId, true).join("\n")).toContain("worker active");
    fs.utimesSync(logs, old, old);
    const projects = path.join(
      process.env.CLAUDE_CONFIG_DIR!,
      "projects",
      "test",
      "conversation",
      "subagents",
    );
    fs.mkdirSync(projects, { recursive: true });
    const transcript = path.join(projects, "agent-a2222222222222222.jsonl");
    fs.writeFileSync(transcript, "{}");
    const recent = new Date(Date.now() - 10 * 1000);
    fs.utimesSync(transcript, recent, recent);
    const transcriptActive = engine.staleLines(dispatcher.sessionId, true).join("\n");
    expect(transcriptActive).toContain("worker active");
    expect(transcriptActive).not.toContain(
      `NEEDS-PARENT task=T1 session=${task.sessionId} reason=stale`,
    );

    const transcriptOld = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(transcript, transcriptOld, transcriptOld);
    const transcriptStale = engine.staleLines(dispatcher.sessionId, true).join("\n");
    expect(transcriptStale).toContain(
      `NEEDS-PARENT task=T1 session=${task.sessionId} reason=stale`,
    );
    expect(transcriptStale).toContain(
      `worker last active ${new Date(fs.statSync(transcript).mtimeMs).toISOString()}`,
    );
  });

  it("forbids offering destructive remedies for staleness", () => {
    const driver = fs.readFileSync(path.join(templates, "drivers/dispatch-driver.md"), "utf8");
    const section = driver.split("**Stale sessions**")[1].split("**A replaced dispatcher**")[0];
    expect(section).toContain("never offer close, stop or abort for staleness");
    expect(section).toContain("verbatim with no remedy added");
    const handoff = fs.readFileSync(path.join(templates, "../src/driver.ts"), "utf8");
    expect(handoff).toContain("answer a stale line with wait or a driver respawn, never close");
  });
});
