// A dispatcher woken for a held parent answer ends its turn without relaying it: the queue must not stand still.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, expect, it, vi } from "vitest";
import { Engine, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { formatPickSummary, formatTask, pickQueue, readQueue } from "./queue.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, copyHook, createFixtureDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));
vi.mock("./process.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./process.js")>()),
  processStart: () => "fixture process",
  ownerAlive: () => true,
}));

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const dispatcherAgent = "ae7ba885586291184";
const owner = "owner-conversation";
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

/** A dispatcher at `collect` with one running task whose parent answer is recorded and not relayed. */
async function heldAnswer() {
  vi.stubEnv("WF_DISPATCHER", "1");
  const dir = fs.realpathSync(
    createFixtureDir({
      look: {
        initial: "work",
        states: {
          work: { prompt: "Work", transitions: { finish: "done" } },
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
    `batch_size: 3\ntasks:\n  - {id: RUN, status: running, repo: ${dir}, touches: [run.ts], difficulty: 3}\n`,
  );

  const stateDir = path.join(dir, "state");
  const loader = new Loader(templates, dir, null);
  const storage = new Storage(stateDir, { eventLog: false });
  const executor = new Executor();
  vi.spyOn(executor, "execute").mockImplementation(async () => {
    const result = await pickQueue(queue);
    return {
      type: "exec",
      success: result.code === 0,
      exit_code: result.code,
      stdout: [...result.admitted.map(a => formatTask(a)), formatPickSummary(result, true)].join(
        "\n",
      ),
      stderr: "",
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
  const call = async (name: string, args: object): Promise<string> => {
    const reply = await handlers.get(name)!(args);
    const text = reply.content[0].text;
    expect(reply.isError, text).toBeUndefined();
    return text;
  };

  const { sessionId } = await engine.start("batch", undefined, undefined, dir, undefined, {
    queue_file: queue,
    task_workflow: "look",
  });
  await engine.transition(sessionId, "continue");
  await engine.transition(sessionId, "ready");
  await engine.linkAgent(sessionId, dispatcherAgent);
  await storage.update(sessionId, s => s && { ...s, claude_session_id: owner });
  const task = await engine.start("look", dispatcherAgent, sessionId, dir, undefined, {
    queue_file: queue,
    task: "RUN",
  });
  await call("context_set", {
    session_id: task.sessionId,
    key: "parent_answer",
    value: "Approve",
  });
  expect(engine.getStatus(sessionId).currentStateName).toBe("collect");
  expect(engine.parentAnswerLines(sessionId)).toHaveLength(1);
  return { call, dir, engine, queue, sessionId, stateDir, storage, task: task.sessionId };
}

/** The SubagentStop gate run on the dispatcher's turn-end line, built as shipped. */
async function stopDispatcher(dir: string, sessionId: string, stateDir: string) {
  const plugin = path.join(dir, "plugin");
  for (const name of ["subagent-stop-gate", "agent-cap-gate"])
    copyHook(path.join(plugin, "hooks"), name);
  fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
  await build({
    entryPoints: ["subagent-stop-hook.ts", "agent-cap-hook.ts"].map(f =>
      path.join(import.meta.dirname, f),
    ),
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    outdir: path.join(plugin, "build"),
    logLevel: "silent",
  });
  const line = `DISPATCHING session=${sessionId} running=1`;
  const transcript = path.join(dir, "dispatcher.jsonl");
  fs.writeFileSync(
    transcript,
    [
      { type: "user", origin: { kind: "coordinator" }, message: { content: "dispatch" } },
      {
        type: "assistant",
        message: { stop_reason: "end_turn", content: [{ type: "text", text: line }] },
      },
    ]
      .map(r => JSON.stringify(r))
      .join("\n"),
  );

  return spawnSync(process.execPath, [path.join(plugin, "hooks", "subagent-stop-gate.mjs")], {
    input: JSON.stringify({
      cwd: dir,
      hook_event_name: "SubagentStop",
      session_id: owner,
      agent_id: dispatcherAgent,
      agent_type: "workflow:dispatcher",
      agent_transcript_path: transcript,
      last_assistant_message: line,
    }),
    encoding: "utf8",
    env: { ...process.env, STATE_DIR: stateDir },
  });
}

it("refuses the dispatcher's turn end while a parent answer is held, naming the missing call", async () => {
  const { dir, sessionId, stateDir } = await heldAnswer();

  const stop = await stopDispatcher(dir, sessionId, stateDir);

  expect(stop.status, stop.stderr).toBe(2);
  expect(stop.stderr).toContain("SendMessage");
  expect(stop.stderr).toContain("RUN");
});

it("delivers a claimed wake again when its cause still stands after the woken turn ended", async () => {
  const { engine, sessionId, stateDir, storage } = await heldAnswer();
  const wake = () => (storage.read(sessionId)?.context[WAKE_OWED_KEY] as string | undefined) ?? "";
  const report = (action: string, key: string, token?: string) =>
    cliReport([`${action}-owner-wake`, stateDir, owner, sessionId, key, ...(token ? [token] : [])]);
  const now = vi.spyOn(Date, "now");
  let at = new Date().getTime();
  now.mockImplementation(() => at);

  // The delivery of the incident: the agent wake, then main asked to send it.
  const direct = `agent:${wake()}`;
  const first = await report("claim", direct);
  await report("prepare", direct, first);
  await report("confirm", direct, first);
  at += 30_000;
  expect(await report("claim", direct)).toBe("fallback");
  const handoff = `agent-main:${wake()}`;
  const second = await report("claim", handoff);
  await report("prepare", handoff, second);
  expect(await report("confirm", handoff, second)).toBe("ok");

  // The woken dispatcher only read status and ended its turn: the answer is still held.
  at += 10 * 60_000;
  expect(engine.parentAnswerLines(sessionId)).toHaveLength(1);
  expect(wake()).not.toBe("");
  const again = [
    await report("claim", `agent:${wake()}`),
    await report("claim", `agent-main:${wake()}`),
  ].filter(reply => reply !== "" && reply !== "fallback");

  expect(again, "no further delivery of the standing wake").not.toHaveLength(0);
});

it("starts an urgent line added while another task's answer is held, or says which task stops it", async () => {
  const { call, dir, queue } = await heldAnswer();

  const reply = await call("queue_add", {
    file: queue,
    task: {
      id: "URGENT",
      priority: "urgent",
      difficulty: 3,
      repo: dir,
      touches: ["urgent.ts"],
      text: "Urgent task",
    },
  });

  const status = readQueue(queue).lines.find(line => line.id === "URGENT")?.status;
  expect(status === "running" || /\bRUN\b/.test(reply), `${status}: ${reply}`).toBe(true);
});

it("refuses the turn end while an admitted line has no task session, naming the line", async () => {
  const { call, dir, engine, queue, sessionId, stateDir } = await heldAnswer();
  await call("queue_add", {
    file: queue,
    task: { id: "URGENT", difficulty: 3, repo: dir, touches: ["urgent.ts"], text: "Urgent task" },
  });
  expect(engine.getStatus(sessionId).currentStateName).toBe("dispatch");

  const stop = await stopDispatcher(dir, sessionId, stateDir);

  expect(stop.status, stop.stderr).toBe(2);
  expect(stop.stderr).toContain("admitted lines not started: URGENT");
});

it("sends a standing wake a bounded number of times, then tells main the message to send", async () => {
  const { call, sessionId, stateDir, storage, task } = await heldAnswer();
  const { parseSession } = (await import("../hooks/plan-pane.tsx")) as unknown as {
    parseSession: (
      text: string,
    ) => { row?: { wake?: string; mainWake?: { id: string; message: string } } } | null;
  };
  // a main wake delivered earlier stays in the context
  await storage.update(
    sessionId,
    s =>
      s && {
        ...s,
        context: {
          ...s.context,
          main_wake_owed: { id: "earlier", message: "spawn the dispatcher" },
          owner_wake_claimed: "main:earlier",
        },
      },
  );
  const report = (action: string, key: string, token?: string) =>
    cliReport([`${action}-owner-wake`, stateDir, owner, sessionId, key, ...(token ? [token] : [])]);
  const session = () => storage.read(sessionId)!;
  let wake = String(session().context[WAKE_OWED_KEY]);
  const row = () => parseSession(JSON.stringify(session()))?.row;
  const start = Date.now();
  let at = start;
  vi.spyOn(Date, "now").mockImplementation(() => at);
  // one round: the agent send that nothing follows, then main's handoff
  const round = async () => {
    const direct = `agent:${wake}`;
    const first = await report("claim", direct);
    if (first === "") return false;
    await report("prepare", direct, first);
    at += 30_000;
    const handoff = `agent-main:${wake}`;
    const second = await report("claim", handoff);
    await report("prepare", handoff, second);
    await report("confirm", handoff, second);
    return true;
  };

  // every send there is for the current wake, then main's message about it
  const exhaust = async () => {
    let rounds = 0;
    for (let i = 0; i < 6; i++) {
      if (rounds < 3) {
        expect(row()?.wake, "the pane carries the wake").toBe(wake);
        expect(row()?.mainWake, "no main prompt before the sends are used up").toBeUndefined();
      }
      if (await round()) rounds++;
      expect(row()?.wake, "hidden until the next send is due").toBeUndefined();
      at += 6 * 60_000;
    }
    expect(rounds).toBe(3);
    expect(row()?.wake, "nothing more to send").toBeUndefined();
    return row()!.mainWake!;
  };
  // main's prompt is delivered, which takes the one claim slot over from the agent wake
  const deliver = async (id: string) => {
    const key = `main:${id}`;
    const token = await report("claim", key);
    await report("prepare", key, token);
    await report("confirm", key, token);
    for (let i = 0; i < 4; i++) {
      at += 6 * 60_000;
      expect(row()?.wake, "no further agent send").toBeUndefined();
      expect(row()?.mainWake, "main is told once").toBeUndefined();
      expect(await report("claim", `agent:${wake}`)).toBe("");
      expect(await report("claim", `agent-main:${wake}`)).toBe("");
    }
  };
  const answer = async (value: string) => {
    await call("context_set", { session_id: task, key: "parent_answer", value });
    wake = (session().context[WAKE_OWED_KEY] as string | undefined) ?? "";
  };
  const send = `SendMessage({ to: "${dispatcherAgent}", message: "dispatch" })`;

  const first = await exhaust();
  expect(first.message).toContain(send);
  await deliver(first.id);

  // the next answer at the same `collect` starts afresh, and the delivered prompt stays delivered
  await answer("");
  await answer("Approve the next one");
  const second = await exhaust();
  expect(second.message.split(send), "only the new message").toHaveLength(2);
  expect(second.message).not.toContain("spawn the dispatcher");

  // the answer relayed before main read the message: the message goes with its cause
  await answer("");
  expect(await report("claim", `main:${second.id}`)).toBe("");
  expect(row()?.mainWake).toBeUndefined();
});

it("refuses the module's plan to a dispatcher agent, pointing it at status", async () => {
  const { dir, engine, sessionId, storage } = await heldAnswer();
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
    new Loader(templates, dir, null),
    storage,
  );

  const reply = await handlers.get("status")!({ session_id: sessionId, key: "module_dispatch" });

  expect(reply.isError).toBe(true);
  expect(reply.content[0].text).toContain("with no key");
});
