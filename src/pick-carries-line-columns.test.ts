import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import {
  describeQueue,
  formatPickSummary,
  formatTask,
  pickQueue,
  planPick,
  readQueue,
} from "./queue.js";
import { cleanupDir, createFixtureDir, InMemoryStorage } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

it("carries the header workflow and task columns to the dispatcher after automatic admission", async () => {
  vi.stubEnv("WF_DISPATCHER", "1");
  const dir = fs.realpathSync(createFixtureDir({}));
  dirs.push(dir);
  const queueDir = path.join(dir, "queues");
  fs.mkdirSync(queueDir);
  const queue = path.join(queueDir, "queue.yaml");
  fs.writeFileSync(
    queue,
    `batch_size: 2\nworkflow: batch-task\ntasks:\n  - {id: RUN, status: running, difficulty: 3, repo: ${dir}, touches: [run.ts]}\n`,
  );
  const loader = new Loader(templates, dir, null);
  const storage = new InMemoryStorage();
  const executor = new Executor();
  // Match wf-queue's real stdout and stderr while avoiding a dependency on prebuilt CLI files.
  vi.spyOn(executor, "execute").mockImplementation(async () => {
    const result = await pickQueue(queue);
    return {
      type: "exec",
      success: result.code === 0,
      exit_code: result.code,
      stdout: result.admitted.map(a => formatTask(a)).join("\n"),
      stderr: formatPickSummary(result, true),
    };
  });
  const engine = new Engine(storage, loader, executor);
  const handlers = new Map<
    string,
    (args: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  registerTools(
    {
      registerTool: (name: string, _schema: unknown, handler: never) => handlers.set(name, handler),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const { sessionId } = await engine.start("batch", undefined, undefined, dir, undefined, {
    queue_file: queue,
    task_workflow: "batch-task",
  });
  await engine.transition(sessionId, "continue");
  await engine.transition(sessionId, "ready");
  await engine.linkAgent(sessionId, "ae7ba885586291184");

  const reply = await handlers.get("queue_add")!({
    file: queue,
    task: {
      id: "NEXT",
      difficulty: 3,
      kind: "bug",
      repo: dir,
      touches: ["next.ts"],
      text: "Next task",
    },
  });
  expect(reply.isError, reply.content[0].text).toBeUndefined();
  expect(readQueue(queue).lines.find(line => line.id === "NEXT")?.status).toBe("running");
  const status = engine.getStatus(sessionId);
  expect(status.currentStateName).toBe("dispatch");
  expect(status.prompt).toContain(`NEXT\topus\t-\t${dir}\tbatch-task\t3\tbug`);
  const row = status.prompt
    .split("\n")
    .find(line => line.startsWith("NEXT\t"))!
    .split("\t");
  const child = await engine.start(row[4], "ae7ba885586291184", sessionId, dir, undefined, {
    task: "NEXT",
    queue_file: queue,
    difficulty: row[5],
  });
  expect(storage.read(child.sessionId)?.stack[0].workflow).toBe("batch-task");
});

it("resolves line, header and research workflows in order and carries the pick columns", () => {
  const dir = fs.realpathSync(createFixtureDir({}));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".claude", "workflows"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".claude", "workflows", "research-task.yaml"),
    "name: research-task\n",
  );
  const file = path.join(dir, "queue.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 4\nworkflow: batch-task\ntasks:\n  - {id: A, status: pending, workflow: custom, difficulty: 4, model: sonnet, effort: high, kind: bug, touches: [a]}\n  - {id: B, status: pending, difficulty: 3, kind: research, touches: [b]}\n`,
  );
  const queue = readQueue(file);
  const admitted = planPick(queue).admitted;
  expect(admitted.map(a => [a.workflow, a.difficulty, a.kind, a.model, a.effort])).toEqual([
    ["custom", 4, "bug", "sonnet", "high"],
    ["batch-task", 3, "research", "opus", "-"],
  ]);
  expect(describeQueue(queue).lines.map(line => line.workflow)).toEqual(["custom", "batch-task"]);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("workflow: batch-task\n", ""));
  expect(planPick(readQueue(file)).admitted[1]?.workflow).toBe("research-task");
});
