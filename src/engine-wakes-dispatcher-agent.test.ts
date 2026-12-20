import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Engine, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { formatPickSummary, pickQueue, readQueue } from "./queue.js";
import { cleanupDir, createFixtureDir, InMemoryStorage } from "./test-helpers.js";
import { registerTools } from "./tools.js";
import { dispatcherWakeNote } from "./window-nudge.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const dispatcherAgent = "ae7ba885586291184";
const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

async function dispatcherAtCollect({ refillOnly = false } = {}) {
  vi.stubEnv("WF_DISPATCHER", "1");
  const dir = fs.realpathSync(
    createFixtureDir({
      ...(refillOnly
        ? {
            batch: {
              extends: "batch",
              states: { collect: { prompt: "Collect", transitions: { refill: "pick" } } },
            },
          }
        : {}),
      look: {
        initial: "work",
        states: {
          work: { prompt: "Prepare for review", transitions: { review: "hold" } },
          hold: {
            prompt: "Wait for review",
            human: { question: "Approve this work?" },
            transitions: { approve: "done" },
          },
          done: { terminal: true, outcome: "complete" },
        },
      },
    }),
  );
  dirs.push(dir);
  const queueDir = path.join(dir, "queues");
  fs.mkdirSync(queueDir);
  const queue = path.join(queueDir, "queue.yaml");
  fs.writeFileSync(
    queue,
    `batch_size: 2\ntasks:\n  - {id: RUN, status: running, repo: ${dir}, touches: [run.ts], difficulty: 3}\n`,
  );

  const loader = new Loader(templates, dir, null);
  const storage = new InMemoryStorage();
  const executor = new Executor();
  // Keep the real queue admission and exit routing without a built CLI or a detached process.
  vi.spyOn(executor, "execute").mockImplementation(async (_state, _vars, context) => {
    expect(context?.step).toBe("batch/pick");
    const result = await pickQueue(queue);
    return {
      type: "exec",
      success: result.code === 0,
      exit_code: result.code,
      stdout: formatPickSummary(result, true),
      stderr: "",
    };
  });
  const engine = new Engine(storage, loader, executor);
  const handlers = new Map<
    string,
    (args: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  // Run the real registered handlers in a server-only fixture, with no plan pane or manual message.
  registerTools(
    {
      registerTool: (name: string, _schema: unknown, handler: never) => handlers.set(name, handler),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const call = async (name: string, args: object): Promise<string> => {
    const reply = await handlers.get(name)!(args);
    const text = reply.content[0].text;
    expect(reply.isError, text).toBeUndefined();
    return text;
  };

  const { sessionId } = await engine.start("batch", undefined, undefined, dir, undefined, {
    queue_file: queue,
    task_workflow: "batch-task",
  });
  await engine.transition(sessionId, "continue");
  await engine.transition(sessionId, "ready");
  await engine.linkAgent(sessionId, dispatcherAgent);
  await storage.update(
    sessionId,
    session => session && { ...session, claude_session_id: "owner-conversation" },
  );
  const state = () => engine.getStatus(sessionId).currentStateName;
  expect(state()).toBe("collect");

  return { call, dir, engine, queue, sessionId, state, storage };
}

it("queue_add queues automatic delivery and gives a manual wake if delivery is unconfirmed", async () => {
  const { call, dir, queue, sessionId, state, storage } = await dispatcherAtCollect();
  const reply = await call("queue_add", {
    file: queue,
    task: {
      id: "NEXT",
      status: "pending",
      difficulty: 3,
      repo: dir,
      touches: ["next.ts"],
      text: "Next task",
    },
  });

  expect(state()).toBe("dispatch");
  expect(readQueue(queue).lines.find(line => line.id === "NEXT")?.status).toBe("running");
  expect(storage.read(sessionId)?.context[WAKE_OWED_KEY]).toBeTruthy();
  expect(reply).toContain("dispatcher wake is queued");
  expect(reply).toContain("requires a workflow module that supports dispatcher wakes");
  expect(reply).toContain(
    `If the module is unavailable or the dispatcher stays idle, run SendMessage({ to: "${dispatcherAgent}", message: "dispatch" })`,
  );

  const session = storage.read(sessionId)!;
  const wake = session.context[WAKE_OWED_KEY];
  if (typeof wake !== "string") throw new Error("expected a queued dispatcher wake");
  expect(
    dispatcherWakeNote({
      ...session,
      context: {
        ...session.context,
        owner_wake_claimed: `agent-moved:${wake}`,
      },
    }),
  ).toBe("the owning Claude Code conversation confirmed delivery of the dispatcher wake.");
});

it("queue_add gives the manual wake when the dispatcher has no conversation ID", async () => {
  const { call, dir, queue, sessionId, state, storage } = await dispatcherAtCollect();
  await storage.update(
    sessionId,
    session => session && { ...session, claude_session_id: undefined },
  );
  const reply = await call("queue_add", {
    file: queue,
    task: { id: "NEXT", difficulty: 3, repo: dir, touches: ["next.ts"], text: "Next task" },
  });
  expect(state()).toBe("dispatch");
  expect(reply).toContain("no owning Claude Code conversation ID");
  expect(reply).toContain(`SendMessage({ to: "${dispatcherAgent}", message: "dispatch" })`);
});

it("queue_mark to done wakes the dispatcher when it unblocks a dependent line", async () => {
  const { call, dir, queue, sessionId, state, storage } = await dispatcherAtCollect();
  await call("queue_add", {
    file: queue,
    task: {
      id: "NEXT",
      difficulty: 3,
      repo: dir,
      touches: ["next.ts"],
      after: ["RUN"],
      text: "Next task",
    },
  });
  expect(state()).toBe("collect");

  const reply = await call("queue_mark", { file: queue, id: "RUN", to: "done" });

  expect(state()).toBe("dispatch");
  expect(readQueue(queue).lines.find(line => line.id === "NEXT")?.status).toBe("running");
  expect(storage.read(sessionId)?.context[WAKE_OWED_KEY]).toBeTruthy();
  expect(reply).toContain("dispatcher wake is queued");
});

it.each([
  { route: "slot_free", refillOnly: false },
  { route: "refill", refillOnly: true },
])("answer resumes the line through collect's $route route", async ({ route, refillOnly }) => {
  const { call, dir, engine, queue, sessionId, state, storage } = await dispatcherAtCollect({
    refillOnly,
  });
  const task = await engine.start("look", dispatcherAgent, sessionId, dir, undefined, {
    queue_file: queue,
    task: "RUN",
  });
  await engine.transition(task.sessionId, "review");
  expect(state()).toBe("collect");
  expect(readQueue(queue).lines[0]?.status).toBe("awaiting");

  const reply = await call("answer", {
    session_id: task.sessionId,
    route: "approve",
    text: "Approved",
  });

  expect(reply).toContain(`Answer approve recorded on ${task.sessionId}`);
  expect(state()).toBe("dispatch");
  expect(readQueue(queue).lines[0]?.status).toBe("running");
  expect(storage.read(sessionId)?.context[WAKE_OWED_KEY]).toBeTruthy();
  expect(storage.read(sessionId)?.history).toContainEqual(
    expect.objectContaining({ from: "collect", to: "pick", via: route }),
  );
  expect(reply).toContain("dispatcher wake is queued");
  expect(reply).toContain(`SendMessage({ to: "${dispatcherAgent}", message: "dispatch" })`);
});

it("an answer recorded while the window is full wakes no dispatcher until the line is admitted", async () => {
  const { call, dir, engine, queue, sessionId, state, storage } = await dispatcherAtCollect();
  const task = await engine.start("look", dispatcherAgent, sessionId, dir, undefined, {
    queue_file: queue,
    task: "RUN",
  });
  await engine.transition(task.sessionId, "review");
  expect(readQueue(queue).lines[0]?.status).toBe("awaiting");
  // another line took the one slot while RUN waited for its owner
  fs.writeFileSync(
    queue,
    `${fs.readFileSync(queue, "utf8").replace("batch_size: 2", "batch_size: 1")}  - {id: OTHER, status: running, repo: ${dir}, touches: [other.ts], difficulty: 3}\n`,
  );

  const reply = await call("answer", {
    session_id: task.sessionId,
    route: "approve",
    text: "Approved",
  });

  expect(reply).toContain(`Answer approve recorded on ${task.sessionId} (task RUN)`);
  expect(state()).toBe("collect");
  expect(storage.read(sessionId)?.context[WAKE_OWED_KEY] ?? "").toBe("");
  expect(reply).not.toContain("dispatcher wake is queued");
  expect(readQueue(queue).lines.find(line => line.id === "RUN")?.status).toBe("awaiting");
});

it("context_set queues a dispatcher wake until the held parent answer is cleared", async () => {
  const { call, dir, engine, queue, sessionId, state, storage } = await dispatcherAtCollect();
  const task = await engine.start("look", dispatcherAgent, sessionId, dir, undefined, {
    queue_file: queue,
    task: "RUN",
  });
  const reply = await call("context_set", {
    session_id: task.sessionId,
    key: "parent_answer",
    value: "Approve",
  });
  expect(state()).toBe("collect");
  expect(engine.parentAnswerLines(sessionId)).toHaveLength(1);
  const wake = storage.read(sessionId)?.context[WAKE_OWED_KEY];
  expect(wake).toMatch(/^answer:/u);
  expect(reply).toContain("dispatcher wake is queued");
  expect(reply).toContain(`SendMessage({ to: "${dispatcherAgent}", message: "answer" })`);
  await call("context_set", { session_id: task.sessionId, key: "parent_answer", value: "" });
  expect(storage.read(sessionId)?.context[WAKE_OWED_KEY]).toBe("");
});
