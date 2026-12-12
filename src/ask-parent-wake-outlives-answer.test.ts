import { afterEach, expect, it, vi } from "vitest";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));
import { Engine, MAIN_WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, createFixtureDir } from "./test-helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

it.each(["parent_answer", "parent_answer_ack"])(
  "does not prepare a main wake after the task receives %s",
  async answerKey => {
    const dir = createFixtureDir({
      dispatcher: {
        initial: "collect",
        states: {
          collect: { prompt: "collect", transitions: { finish: "done" } },
          done: { terminal: true, outcome: "complete" },
        },
      },
      task: {
        initial: "work",
        states: {
          work: { prompt: "work", transitions: { finish: "done" } },
          done: { terminal: true, outcome: "complete" },
        },
      },
    });
    dirs.push(dir);
    const storage = new Storage(dir, { eventLog: false });
    const engine = new Engine(storage, new Loader(null, dir, null), new Executor());
    const parent = await engine.start("dispatcher", undefined, undefined, dir);
    await storage.update(
      parent.sessionId,
      s => s && { ...s, claude_session_id: "main-conversation" },
    );
    await engine.linkAgent(parent.sessionId, "ae7ba885586291184", "driver");
    const task = await engine.start("task", "ae7ba885586291184", parent.sessionId, dir);
    await engine.linkAgent(task.sessionId, "ae7ba885586291185", "driver");
    await engine.setContext(task.sessionId, "ask_parent", "Which route should I take?");
    const wake = storage.read(parent.sessionId)!.context[MAIN_WAKE_OWED_KEY] as { id: string };
    expect(wake).toBeDefined();
    const args = [dir, "main-conversation", parent.sessionId, `main:${wake.id}`];
    const token = (await cliReport(["claim-owner-wake", ...args])).trim();
    expect(token).not.toBe("");
    await engine.setContext(task.sessionId, answerKey, "Take route A");
    expect(await cliReport(["prepare-owner-wake", ...args, token])).not.toContain("ok");
  },
);

it("retains only the unanswered task when several tasks ask", async () => {
  const dir = createFixtureDir({
    dispatcher: {
      initial: "collect",
      states: {
        collect: { prompt: "collect", transitions: { finish: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
    task: {
      initial: "work",
      states: {
        work: { prompt: "work", transitions: { finish: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(dir);
  const storage = new Storage(dir, { eventLog: false });
  const engine = new Engine(storage, new Loader(null, dir, null), new Executor());
  const parent = await engine.start("dispatcher", undefined, undefined, dir);
  await storage.update(
    parent.sessionId,
    s => s && { ...s, claude_session_id: "main-conversation" },
  );
  const first = await engine.start("task", undefined, parent.sessionId, dir);
  const second = await engine.start("task", undefined, parent.sessionId, dir);
  await engine.setContext(first.sessionId, "ask_parent", "First question?");
  await engine.setContext(second.sessionId, "ask_parent", "Second question?");
  await engine.setContext(first.sessionId, "parent_answer", "First answer");
  const wake = storage.read(parent.sessionId)!.context[MAIN_WAKE_OWED_KEY] as {
    id: string;
    message: string;
  };
  expect(wake.message).not.toContain("First question?");
  expect(wake.message).toContain("Second question?");
  const args = [dir, "main-conversation", parent.sessionId, `main:${wake.id}`];
  const token = (await cliReport(["claim-owner-wake", ...args])).trim();
  const prepared = await cliReport(["prepare-owner-wake", ...args, token]);
  expect(prepared).toContain("Second question?");
  expect(prepared).not.toContain("First question?");
});

it("does not reclaim a prepared wake while its conversation process lives", async () => {
  const { changeWakeClaim } = await import("./wake-claim.js");
  const first = changeWakeClaim(undefined, "claim", "main:id", undefined, process.pid)!;
  const claim = first.claim as import("./wake-claim.js").WakeClaim;
  expect(claim.pid).toBe(process.ppid);
  const prepared = changeWakeClaim(claim, "prepare", "main:id", claim.token, process.pid)!;
  expect((prepared.claim as import("./wake-claim.js").WakeClaim).pid).toBe(process.pid);
  expect(
    changeWakeClaim(prepared.claim, "claim", "main:id", undefined, process.pid),
  ).toBeUndefined();
});

it.each(["parent_answer", "parent_answer_ack"])(
  "does not submit when %s arrives after preparation",
  async answerKey => {
    await exerciseDelivery(answerKey);
  },
);

it("submits an unanswered question once even when confirmation fails and the pane retries", async () => {
  await exerciseDelivery();
});

async function exerciseDelivery(answerKey?: string) {
  const { sendMainWake } = (await import("../hooks/plan-pane.tsx")) as {
    sendMainWake: (
      host: unknown,
      command: (action: string, token?: string) => string[],
      text: string,
      id: string,
    ) => Promise<boolean>;
  };
  const dir = createFixtureDir({
    dispatcher: {
      initial: "collect",
      states: {
        collect: { prompt: "collect", transitions: { finish: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
    task: {
      initial: "work",
      states: {
        work: { prompt: "work", transitions: { finish: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(dir);
  const storage = new Storage(dir, { eventLog: false });
  const engine = new Engine(storage, new Loader(null, dir, null), new Executor());
  const parent = await engine.start("dispatcher", undefined, undefined, dir);
  await storage.update(
    parent.sessionId,
    s =>
      s && {
        ...s,
        claude_session_id: "main-conversation",
        context: { ...s.context, claude_code_pid: process.pid },
      },
  );
  await engine.linkAgent(parent.sessionId, "ae7ba885586291184", "driver");
  const task = await engine.start("task", "ae7ba885586291184", parent.sessionId, dir);
  await engine.setContext(task.sessionId, "ask_parent", "Which route?");
  const wake = storage.read(parent.sessionId)!.context[MAIN_WAKE_OWED_KEY] as {
    id: string;
    message: string;
  };
  const args = [dir, "main-conversation", parent.sessionId, `main:${wake.id}`];
  const command = (action: string, token?: string) => [
    "node",
    "cli",
    `${action}-owner-wake`,
    ...args,
    ...(token ? [token] : []),
  ];
  const submitted: string[] = [];
  let prepares = 0;
  const host = {
    clock: { after: async (_delay: number, callback: () => Promise<void>) => callback() },
    process: {
      run: async (argv: string[]) => {
        if (argv[2] === "confirm-owner-wake") return { exitCode: 1, stderr: "lost confirmation" };
        const stdout = await cliReport(argv.slice(2));
        if (argv[2] === "prepare-owner-wake" && ++prepares === 1 && answerKey)
          await engine.setContext(task.sessionId, answerKey, "Route A");
        return { exitCode: 0, stdout };
      },
    },
    prompt: {
      submit: ({ text }: { text: string }) => {
        submitted.push(text);
        return Promise.resolve({});
      },
    },
    ui: { log: async () => {} },
  };
  await sendMainWake(host, command, wake.message, wake.id);
  await sendMainWake(host, command, wake.message, wake.id);
  if (answerKey) expect(submitted).toEqual([]);
  else {
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain("Which route?");
    expect(submitted[0]).toContain(`Wake ID: ${wake.id}`);
  }
}
