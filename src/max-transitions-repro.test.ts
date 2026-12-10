import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { createTestEngine, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Storage } from "./storage.js";

let dir = "";
afterEach(() => {
  if (dir) cleanupDir(dir);
});

it.each([false, true])(
  "routes a capped action's saved result after resume (restart: %s)",
  async restart => {
    const workflow = {
      name: "limited",
      initial: "a",
      max_transitions: 1,
      states: {
        a: { prompt: "A", transitions: { go: "run" } },
        run: {
          type: "exec",
          command: "exit 7",
          cases: { "7": "b" },
          default: "a",
          recheck_on_resume: true,
        },
        b: { prompt: "B", transitions: { go: "a" } },
        end: { terminal: true, prompt: "Done", outcome: "complete" },
      },
    };
    const fixture = createTestEngine({ limited: workflow });
    dir = fixture.dir;
    const storage = new Storage(path.join(dir, "state"), { eventLog: false });
    const executor = new Executor();
    const execute = vi
      .spyOn(executor, "execute")
      .mockResolvedValue({ type: "exec", success: false, exit_code: 7, stdout: "original" });
    let engine = new Engine(storage, fixture.loader, executor);
    const { sessionId } = await engine.start("limited");
    await expect(engine.transition(sessionId, "go")).rejects.toThrow("Max transitions");
    await expect(engine.resume(sessionId)).rejects.toThrow("Max transitions");
    expect(execute).toHaveBeenCalledTimes(1);
    fs.writeFileSync(
      path.join(dir, "limited.yaml"),
      YAML.stringify({ ...workflow, max_transitions: 2 }),
    );
    if (restart)
      engine = new Engine(
        new Storage(path.join(dir, "state"), { eventLog: false }),
        new Loader(null, dir, null),
        executor,
      );
    const resumed = await engine.resume(sessionId);
    expect(resumed.status.currentStateName).toBe("b");
    expect(resumed.session.last_action_result).toMatchObject({ exit_code: 7, stdout: "original" });
    expect(resumed.session.capped_action_result).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
  },
);

it("allows a capped session to continue after its workflow cap is raised and resumed", async () => {
  const workflow = {
    name: "limited",
    initial: "a",
    max_transitions: 100,
    states: {
      a: { prompt: "A", transitions: { go: "b" } },
      b: { prompt: "B", transitions: { go: "a" } },
      end: { terminal: true, prompt: "Done", outcome: "complete" },
    },
  };
  const fixture = createTestEngine({ limited: workflow });
  dir = fixture.dir;
  const { engine, storage, loader } = fixture;
  const { sessionId } = await engine.start("limited");
  for (let i = 0; i < 100; i++) await engine.transition(sessionId, "go");
  expect(engine.getStatus(sessionId).capWarning).toContain("call resume()");
  expect(engine.atTransitionCap(sessionId)).toBe(true);
  const handlers = new Map<string, (args: object) => Promise<{ content: { text: string }[] }>>();
  registerTools(
    {
      registerTool: (name: string, _cfg: unknown, handler: never) => handlers.set(name, handler),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const orphan = vi.spyOn(engine, "orphanedStep").mockReturnValue("rerun");
  const status = await handlers.get("status")!({ session_id: sessionId });
  expect(status.content[0].text).toContain("none left");
  expect(orphan).not.toHaveBeenCalled();
  orphan.mockRestore();
  await expect(engine.transition(sessionId, "go")).rejects.toThrow("Max transitions");
  fs.writeFileSync(
    path.join(dir, "limited.yaml"),
    YAML.stringify({
      ...workflow,
      max_transitions: 160,
      states: { ...workflow.states, b: { prompt: "Changed", transitions: { go: "a" } } },
    }),
  );
  // Resume reads the file without waiting for a watcher or server restart.
  await engine.resume(sessionId);
  expect(engine.atTransitionCap(sessionId)).toBe(false);
  await expect(engine.transition(sessionId, "go")).resolves.toMatchObject({
    currentStateName: "b",
    prompt: "B",
  });
});
