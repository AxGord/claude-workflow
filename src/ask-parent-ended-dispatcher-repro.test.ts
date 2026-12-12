import { afterEach, expect, it } from "vitest";
import { Engine, MAIN_WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { cleanupDir, createFixtureDir, InMemoryStorage } from "./test-helpers.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { registerTools } from "./tools.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

it("wakes the main conversation once when a driver asks after its dispatcher ended", async () => {
  const dir = createFixtureDir({
    dispatcher: {
      initial: "collect",
      states: {
        collect: { prompt: "collect", transitions: { finish: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
    task: {
      initial: "land_failed",
      states: {
        land_failed: {
          prompt: "Landing failed",
          transitions: { retry: "land_failed", finish: "done" },
        },
        done: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(dir);
  const storage = new InMemoryStorage();
  const loader = new Loader(null, dir, null);
  const engine = new Engine(storage, loader, new Executor());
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
  const dispatcher = await engine.start("dispatcher", undefined, undefined, dir);
  await storage.update(
    dispatcher.sessionId,
    s => s && { ...s, claude_session_id: "main-conversation" },
  );
  await engine.linkAgent(dispatcher.sessionId, "ae7ba885586291184", "driver");
  const task = await engine.start(
    "task",
    "ae7ba885586291184",
    dispatcher.sessionId,
    dir,
    undefined,
    { task: "T1" },
  );
  await engine.linkAgent(task.sessionId, "ae7ba885586291185", "driver");
  // The dispatcher agent attempts to finish, is blocked by its live child, and exits.
  await expect(engine.transition(dispatcher.sessionId, "finish")).rejects.toThrow(/child session/);
  const reply = await handlers.get("context_set")!({
    session_id: task.sessionId,
    key: "ask_parent",
    value: "Land failed; how should I proceed?",
  });
  expect(reply.isError, reply.content[0].text).toBeUndefined();
  const wake = storage.read(dispatcher.sessionId)?.context[MAIN_WAKE_OWED_KEY];
  expect(
    wake,
    "main conversation must receive a queued wake for the driver's question",
  ).toBeDefined();
  expect(typeof (wake as { id: unknown }).id).toBe("string");
  expect((wake as { message: string }).message).toContain("Land failed");
  await handlers.get("context_set")!({
    session_id: task.sessionId,
    key: "ask_parent",
    value: "Land failed; how should I proceed?",
  });
  expect(storage.read(dispatcher.sessionId)?.context[MAIN_WAKE_OWED_KEY]).toEqual(wake);
  const disk = new Storage(dir, { eventLog: false });
  await disk.write(dispatcher.sessionId, storage.read(dispatcher.sessionId)!);
  const key = `main:${(wake as { id: string }).id}`;
  const args = [dir, "main-conversation", dispatcher.sessionId, key];
  const token = (await cliReport(["claim-owner-wake", ...args])).trim();
  expect(token).not.toBe("");
  expect(await cliReport(["prepare-owner-wake", ...args, token])).toContain("ok");
  expect(await cliReport(["confirm-owner-wake", ...args, token])).toContain("ok");
  expect(await cliReport(["claim-owner-wake", ...args])).toBe("");
});
