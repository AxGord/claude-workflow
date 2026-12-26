import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupDir, createTestEngine } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-PARENT-ANSWER-RETRY-ROUTE-REFUSED: the parent answers a NEEDS-PARENT with a route from `routes=`. A state
// whose transitions include `retry` offers that literal route, so `parent_answer` = `retry` there is a plain
// answer for the driver; it interrupts a Codex limit wait only when the session stands at one.

type Reply = { content: { text: string }[]; isError?: boolean };

const WORKFLOWS = {
  disp: {
    initial: "collect",
    states: {
      collect: { prompt: "Collect", transitions: { slot_free: "end" } },
      end: { terminal: true, outcome: "complete" },
    },
  },
  task: {
    initial: "start",
    states: {
      start: {
        prompt: "Start",
        transitions: { block: "codex_blocked", wait: "codex_wait", work: "work" },
      },
      codex_blocked: {
        ask: "parent",
        prompt: "Codex stage needs the parent.",
        transitions: { retry: "start", stop: "end" },
      },
      codex_wait: { type: "exec", command: "sleep 30", on_success: "work", on_error: "end" },
      work: { prompt: "Work", transitions: { finish: "end", abandon: "end" } },
      end: { terminal: true, outcome: "complete" },
    },
  },
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

async function dispatchedTask() {
  const { engine, storage, loader, dir } = createTestEngine(WORKFLOWS);
  dirs.push(dir);
  const handlers = new Map<string, (args: object) => Promise<Reply>>();
  const mcp = {
    registerTool: (name: string, _cfg: unknown, handler: never) => handlers.set(name, handler),
  };
  registerTools(mcp as never, engine, {} as never, loader, storage);
  const disp = (await engine.start("disp", undefined, undefined, dir)).sessionId;
  const task = (await engine.start("task", undefined, disp, dir, undefined, { task: "T1" }))
    .sessionId;
  await engine.setContext(disp, "tasks", `T1=${task} driver=drv1`);
  const answerRetry = async () =>
    handlers.get("context_set")!({
      session_id: task,
      key: "parent_answer",
      value: "retry",
      force: true,
    });
  return { engine, storage, disp, task, answerRetry };
}

describe("parent_answer `retry`", () => {
  it("at a state whose transitions include retry it is recorded and relayed", async () => {
    const { engine, storage, disp, task, answerRetry } = await dispatchedTask();
    await engine.transition(task, "block");

    const reply = await answerRetry();

    expect(reply.content[0].text).not.toContain("ERROR");
    expect(reply.isError).toBeFalsy();
    expect(storage.read(task)!.context.parent_answer).toBe("retry");
    expect(engine.parentAnswerLines(disp)).toEqual([
      `PARENT-ANSWER: task=T1 session=${task} driver=drv1: retry`,
    ]);
  });

  it("at a state without that transition and off a limit wait it is refused, naming the routes", async () => {
    const { engine, storage, task, answerRetry } = await dispatchedTask();
    await engine.transition(task, "work");

    const reply = await answerRetry();

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toContain("finish");
    expect(reply.content[0].text).toContain("abandon");
    expect(storage.read(task)!.context.parent_answer).toBeUndefined();
  });

  it("at a Codex limit wait it interrupts the wait and is not held as an answer", async () => {
    const { engine, storage, disp, task, answerRetry } = await dispatchedTask();
    await engine.setContext(task, "codex_limit_wait", "codex limit wait: execute");
    const running = engine.serializeSession(task, () => engine.transition(task, "wait"));
    void running.catch(() => undefined);
    await vi.waitFor(() => expect(storage.read(task)!.running_exec?.state).toBe("codex_wait"));

    const reply = await answerRetry();
    await running;

    expect(reply.isError).toBeFalsy();
    expect(reply.content[0].text).toContain("Codex limit wait retry requested.");
    expect(storage.read(task)!.history.at(-1)).toMatchObject({
      from: "codex_wait",
      detail: "parent requested Codex retry",
    });
    expect(storage.read(task)!.context.parent_answer).toBeUndefined();
    expect(engine.parentAnswerLines(disp)).toEqual([]);
  });
});
