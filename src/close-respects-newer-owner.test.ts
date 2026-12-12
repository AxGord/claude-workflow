import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { markQueue, planPick, readQueue } from "./queue.js";
import { Storage } from "./storage.js";
import { cleanupDir, createFixtureDir, SIMPLE_WORKFLOW } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const task = "ASSET-SYNC-17";
const dependent = "FOLLOWUP";

it("routes a blocked task through its guarded terminal transition", () => {
  const batch = parse(readFileSync(join(templates, "batch.yaml"), "utf8")) as {
    states: { collect: { prompt: string } };
  };
  const prompt = batch.states.collect.prompt
    .split("a rejected or blocked task")[1]
    ?.split("A `reason=hold condition met:")[0];
  expect(prompt).toBeDefined();
  expect.soft(prompt).not.toMatch(/`queue_mark`\s+to\s+`failed`/u);
  expect.soft(prompt).toContain("offer `retry` when available");
  expect.soft(prompt).toContain("a custom task with no terminal mark falls back to failed");
  expect(prompt).toMatch(/`close`[^\n]*`stop`[^\n]*\n[^\n]*`set: \{fail_note:/u);
});

async function withBlockedTask(
  run: (fixture: {
    engine: Engine;
    queueFile: string;
    blockedId: string;
    startTask: (difficulty: string) => ReturnType<Engine["start"]>;
    retryLine: () => Promise<string>;
  }) => Promise<void>,
  workflow = "batch-task",
) {
  const dir = createFixtureDir({
    parent: SIMPLE_WORKFLOW,
    custom: {
      initial: "blocked",
      states: {
        blocked: {
          prompt: "Wait for a decision",
          transitions: { close: "closed", stop: "released", finish: "closed" },
        },
        closed: { terminal: true },
        released: { terminal: true, queue_mark: "released" },
      },
    },
    "custom-cleanup": {
      initial: "work",
      states: {
        work: { prompt: "Work on the task", transitions: { block: "blocked", finish: "closed" } },
        blocked: {
          prompt: "Wait for a decision",
          transitions: { close: "cleanup", retry: "work" },
        },
        cleanup: {
          prompt: "Clean up the task",
          transitions: { finish: "closed", block: "blocked" },
        },
        closed: { terminal: true },
      },
    },
  });
  try {
    const queueDir = join(dir, "queue");
    mkdirSync(queueDir);
    const queueFile = join(queueDir, "queue.yaml");
    writeFileSync(
      queueFile,
      `batch_size: 3
tasks:
  - id: ${task}
    status: running
    difficulty: 3
    text: Sync assets
  - id: ${dependent}
    status: pending
    difficulty: 3
    after: [${task}]
    text: Use the synced assets
`,
    );
    const storage = new Storage(join(dir, "state"));
    const loader = new Loader(templates, dir, null);
    const executor = new Executor(new Pool(join(dir, "pool")), join(dir, "exec"));
    const engine = new Engine(storage, loader, executor);
    const parent = await engine.start("parent", undefined, undefined, dir);
    const startTask = (difficulty: string) =>
      engine.start(workflow, undefined, parent.sessionId, dir, undefined, {
        task,
        queue_file: queueFile,
        difficulty,
      });

    // Seed the earlier task after it reached blocked so the test starts at the retry.
    const { sessionId: blockedId } = await startTask("3");
    const session = storage.read(blockedId)!;
    const frame = session.stack[0];
    await storage.write(blockedId, {
      ...session,
      stack: [
        {
          ...frame,
          current_state: "blocked",
          state_visits: { ...frame.state_visits, blocked: 1 },
        },
      ],
    });
    await markQueue(queueFile, task, "failed", "asset sync blocked");
    const handlers = new Map<string, (args: object) => Promise<{ content: { text: string }[] }>>();
    registerTools(
      {
        registerTool: (name: string, _schema: unknown, handler: never) =>
          handlers.set(name, handler),
      } as never,
      engine,
      {} as never,
      loader,
      storage,
    );
    const retryLine = async () =>
      (await handlers.get("queue_mark")!({ file: queueFile, id: task, to: "running", retry: true }))
        .content[0].text;
    await run({ engine, queueFile, blockedId, startTask, retryLine });
  } finally {
    cleanupDir(dir);
  }
}

it("keeps a retried queue line running when its earlier session closes", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId, startTask }) => {
    await markQueue(queueFile, task, "running", undefined, { retry: true });
    const newer = await startTask("4");
    expect(newer.currentStateName).toBe("claim");
    expect(readQueue(queueFile).lines.find(line => line.id === task)?.status).toBe("running");
    const before = readFileSync(queueFile, "utf8");
    await expect(engine.transition(blockedId, "retry")).rejects.toThrow(newer.sessionId);

    const closed = await engine.transition(blockedId, "close", undefined, {
      fail_note: "close the earlier asset sync attempt",
    });
    expect(closed.currentStateName).toBe("(completed)");
    expect(engine.getStatus(newer.sessionId).currentStateName).toBe("claim");

    const queue = readQueue(queueFile);
    expect.soft(queue.lines.find(line => line.id === task)?.status).toBe("running");
    expect(planPick(queue).reasons.find(reason => reason.id === dependent)?.why).toBe(
      `after: ${task} (running)`,
    );
    expect(readFileSync(queueFile, "utf8")).toBe(before);
    expect(closed.prompt).toContain(`session ${newer.sessionId} owns the line`);
    expect(engine.getStatus(blockedId).history).toContainEqual(
      expect.objectContaining({ event: "queue_mark_skipped" }),
    );
  });
});

it("returns the blocked task session to its first step on retry", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId, retryLine }) => {
    const reply = await retryLine();
    const retried = await engine.transition(blockedId, "retry");
    expect(retried).toMatchObject({
      sessionId: blockedId,
      currentStateName: "claim",
      context: { difficulty: "4" },
    });
    expect(retried.forcePrompt).toBe(true);
    expect(reply).toContain(`Session ${blockedId} is at blocked`);
    expect(readQueue(queueFile).lines.find(line => line.id === task)?.meta).toMatchObject({
      difficulty: "4",
      claim_session: blockedId,
    });
  });
});

it("reclaims a failed line when the blocked session retries directly", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId }) => {
    const retried = await engine.transition(blockedId, "retry");
    expect(retried.currentStateName).toBe("claim");
    expect(readQueue(queueFile).lines.find(line => line.id === task)).toMatchObject({
      status: "running",
      meta: { difficulty: "4", claim_session: blockedId },
    });
  });
});

it("fails an owned line when a custom task closes without a terminal mark", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId }) => {
    await markQueue(queueFile, task, "running", undefined, { retry: true });

    await expect(
      engine.transition(blockedId, "close", undefined, { fail_note: "custom task blocked" }),
    ).resolves.toMatchObject({ currentStateName: "(completed)" });

    const queue = readQueue(queueFile);
    expect(queue.lines[0].status).toBe("failed");
    expect(queue.lines[0].notes.at(-1)?.text).toBe("ended closed: custom task blocked");
    expect(planPick(queue).running).toHaveLength(0);
  }, "custom");
});

it("skips the custom close fallback after a newer session takes the claim", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId, startTask }) => {
    await markQueue(queueFile, task, "running", undefined, { retry: true });
    const newer = await startTask("4");
    const before = readFileSync(queueFile, "utf8");

    const closed = await engine.transition(blockedId, "close", undefined, {
      fail_note: "custom task blocked",
    });

    expect(readFileSync(queueFile, "utf8")).toBe(before);
    expect(closed.prompt).toContain(`session ${newer.sessionId} owns the line`);
  }, "custom");
});

it("fails an owned line when a custom close finishes after cleanup", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId }) => {
    await markQueue(queueFile, task, "running", undefined, { retry: true });
    const cleanup = await engine.transition(blockedId, "close", undefined, {
      fail_note: "custom task blocked",
    });
    expect(cleanup.currentStateName).toBe("cleanup");
    expect(readQueue(queueFile).lines[0].status).toBe("running");

    const closed = await engine.transition(blockedId, "finish");

    expect(closed.currentStateName).toBe("(completed)");
    expect(readQueue(queueFile).lines[0].status).toBe("failed");
  }, "custom-cleanup");
});

it("leaves a newer claim running when an earlier custom close finishes after cleanup", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId, startTask }) => {
    await markQueue(queueFile, task, "running", undefined, { retry: true });
    await engine.transition(blockedId, "close", undefined, { fail_note: "custom task blocked" });
    const newer = await startTask("4");
    const before = readFileSync(queueFile, "utf8");

    const closed = await engine.transition(blockedId, "finish");

    expect(readQueue(queueFile).lines[0]).toMatchObject({
      status: "running",
      meta: { claim_session: newer.sessionId },
    });
    expect(readFileSync(queueFile, "utf8")).toBe(before);
    expect(closed.prompt).toContain(`session ${newer.sessionId} owns the line`);
  }, "custom-cleanup");
});

it("clears the custom close decision when the blocked session retries", async () => {
  await withBlockedTask(async ({ engine, queueFile, blockedId }) => {
    await markQueue(queueFile, task, "running", undefined, { retry: true });
    await engine.transition(blockedId, "close", undefined, { fail_note: "custom task blocked" });
    await engine.transition(blockedId, "block");
    const retried = await engine.transition(blockedId, "retry");
    expect(retried.currentStateName).toBe("work");

    await engine.transition(blockedId, "finish");

    expect(readQueue(queueFile).lines[0].status).toBe("running");
  }, "custom-cleanup");
});

it.each([
  { route: "close", initial: "done", expected: "done" },
  { route: "finish", initial: "running", expected: "running" },
  { route: "stop", initial: "running", expected: "pending" },
] as const)(
  "preserves queue bookkeeping for custom route $route from $initial",
  async ({ route, initial, expected }) => {
    await withBlockedTask(async ({ engine, queueFile, blockedId }) => {
      await markQueue(queueFile, task, "running", undefined, { retry: true });
      if (initial === "done") await markQueue(queueFile, task, "done");

      await engine.transition(blockedId, route, undefined, { fail_note: "custom task blocked" });

      expect(readQueue(queueFile).lines[0].status).toBe(expected);
    }, "custom");
  },
);
