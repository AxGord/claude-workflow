import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { renderDispatcherCall, type DispatcherMode } from "./driver.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { HANDBACK_KINDS, handbacksOf } from "./handback.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir, createFixtureDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-MODULE-BLOCK-HANDBACK-KINDS: what a dispatching session tells main about its hand-backs holds in both modes,
// with a dispatcher agent and with the workflow module.

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");

const dirs: string[] = [];
afterEach(() => {
  delete process.env.WF_DISPATCHER;
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const block = (mode: DispatcherMode): string =>
  renderDispatcherCall({
    dispatcher: {
      model: "haiku",
      effort: "medium",
      prompt_ref: "dispatch-driver",
      after: "plan_queue",
    },
    sessionId: "DISP",
    instructions: "/x/dispatch-driver.md",
    instructionsExist: true,
    spawnDepth: "4",
    mode,
  });

/** The `Main:` line `status` answers for the HANDOVER of a bundled batch that reached a state nothing drives. */
async function handoverMainLine(mode: DispatcherMode): Promise<string> {
  process.env.WF_DISPATCHER = mode === "module" ? "module" : "1";
  const dir = fs.realpathSync(createFixtureDir({}));
  dirs.push(dir);
  const storage = new InMemoryStorage();
  const loader = new Loader(TEMPLATES, dir, null);
  const engine = new Engine(storage, loader, new Executor());
  const handlers = new Map<
    string,
    (a: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  registerTools(
    {
      registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const tool = async (name: string, args: object): Promise<string> => {
    const r = await handlers.get(name)!(args);
    if (r.isError) throw new Error(r.content[0].text);
    return r.content[0].text;
  };
  const queue = path.join(dir, "q.yaml");
  fs.writeFileSync(queue, "batch_size: 0\nreason: test\ntasks: []\n");
  const started = await tool("start", {
    workflow: "batch",
    cwd: dir,
    reply: "id",
  });
  const id = /SESSION: (\w+)/.exec(started)![1];
  await tool("context_set", {
    session_id: id,
    key: "queue_file",
    value: queue,
  });
  await tool("context_set", {
    session_id: id,
    key: "task_workflow",
    value: "batch-task",
  });
  await tool("transition", { session_id: id, transition: "continue" });
  await tool("transition", { session_id: id, transition: "ready" });
  if (mode === "agent") await engine.linkAgent(id, "a0123456789abcdef");
  await tool("status", { session_id: id });
  await engine.recordDueHandbacks(id, true);
  const record = handbacksOf(storage.read(id)!.context).find(h => h.kind === "HANDOVER");
  expect(record, "a HANDOVER is recorded").toBeDefined();
  const whole = await tool("status", {
    session_id: id,
    key: `handback:${record!.id}`,
  });
  return whole.split("\n").find(l => l.startsWith("Main: "))!;
}

describe("both dispatcher blocks name every hand-back kind that asks something of main", () => {
  it.each(["agent", "module"] as const)("the %s block", mode => {
    const text = block(mode);
    const unnamed = HANDBACK_KINDS.filter(k => !new RegExp(`\`${k}\\b`).test(text));
    expect(unnamed).toEqual([]);
  });
});

describe("the HANDOVER instruction is right for both modes", () => {
  it("with a dispatcher agent, main sends it `continue`", async () => {
    expect(await handoverMainLine("agent")).toContain("SendMessage");
  });

  it("in module mode, main is not told to message a dispatcher there is none of", async () => {
    const main = await handoverMainLine("module");
    // either no message at all, or one text for both modes that says what the module does
    expect(!main.includes("SendMessage") || /module/i.test(main), main).toBe(true);
  });
});
