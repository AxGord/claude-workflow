import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Modifier } from "./modifier.js";
import { ownerPid } from "./owner-pid.js";
import { Pool } from "./pool.js";
import { formatPickSummary, formatTask, pickQueue, readQueue } from "./queue.js";
import { cliReport, pickupReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { dispatcherHolds } from "./takeover.js";
import { cleanupDir, createFixtureDir, InMemoryStorage } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const dispatcherBlock = "DRIVER — the dispatcher";
const reportPrompt = "The queue is drained. Final pass:";
const dispatchPrompt = "For EACH admitted line, one task session:";
const collectPrompt = "Woken by a DRIVER's one line";
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

type Reply = { isError?: boolean; content: Array<{ text: string }> };

function mount(onDisk = false) {
  // Give the isolated engine a consistent boot clock, including on sandboxed macOS.
  vi.spyOn(os, "uptime").mockImplementation(() => process.uptime());
  vi.stubEnv("WF_DISPATCHER", "1");
  vi.stubEnv("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH", "4");
  const cwd = createFixtureDir({
    "slice-dispatch": {
      extends: "batch",
      states: {
        plan_queue: {
          type: "exec",
          command: 'test -f "$QUEUE"',
          env: { QUEUE: "{{context.queue_file}}" },
          on_success: "pick",
          on_error: "pick_failed",
        },
        cross_check: {
          type: "exec",
          command: "true",
          on_success: "report",
          on_error: "report",
        },
      },
    },
    "slice-dispatch-at-plan": { extends: "slice-dispatch", initial: "plan_queue" },
    "slice-pipeline": { extends: "batch-task" },
  });
  dirs.push(cwd);
  const queueDir = path.join(cwd, ".claude", "batch");
  mkdirSync(queueDir, { recursive: true });
  const queue = path.join(queueDir, "queue.yaml");
  writeFileSync(queue, "batch_size: 1\ntasks: []\n");

  const pool = new Pool(path.join(cwd, "pool"));
  const executor = new Executor(pool, path.join(cwd, "runs"));
  const execute = executor.execute.bind(executor);
  // Run the same picker and formatters as wf-queue --explain without a prebuilt CLI.
  vi.spyOn(executor, "execute").mockImplementation(async (...args) => {
    const [, , context] = args;
    if (!context?.step.endsWith("/pick")) return execute(...args);
    const result = await pickQueue(queue);
    return {
      type: "exec",
      success: result.code === 0,
      exit_code: result.code,
      stdout: result.admitted.map(formatTask).join("\n"),
      stderr: formatPickSummary(result, true),
    };
  });

  const stateDir = path.join(cwd, "state");
  const storage = onDisk ? new Storage(stateDir) : new InMemoryStorage();
  function connect(store: Storage) {
    const loader = new Loader(templates, cwd, null);
    const engine = new Engine(store, loader, executor);
    const handlers = new Map<string, (args: object) => Promise<Reply>>();
    registerTools(
      {
        registerTool: (name: string, _config: unknown, handler: never) =>
          handlers.set(name, handler),
      } as never,
      engine,
      new Modifier(store, loader),
      loader,
      store,
      pool,
    );
    return (name: string, args: object) => handlers.get(name)!(args);
  }
  const call = connect(storage);
  async function success(name: string, args: object) {
    const reply = await call(name, args);
    const { text } = reply.content[0];
    expect(reply.isError, text).toBeUndefined();
    return text;
  }

  function addSlice(status: "pending" | "running" = "pending") {
    writeFileSync(
      queue,
      `batch_size: 1\ntasks:
  - {id: SLICE, status: ${status}, repo: ${cwd}, workflow: slice-pipeline, difficulty: 3, touches: [slice.ts]}
`,
    );
  }
  const start = (workflow: string, reply?: "id") =>
    success("start", { workflow, cwd, reply, context: { queue_file: queue } });
  const startTask = (id: string, actor?: string, client = call) =>
    client("start", {
      workflow: "slice-pipeline",
      parent_session_id: id,
      actor,
      cwd,
      reply: "id",
      context: { task: "SLICE", queue_file: queue, difficulty: "3" },
    });
  const secondConnection = () => connect(new Storage(stateDir));
  const pickUpSavedCampaign = async (id: string) => {
    vi.stubEnv("STATE_DIR", stateDir);
    vi.stubEnv("WORKFLOW_DIR", cwd);
    await storage.update(id, s => s && { ...s, suspended_at: new Date().toISOString() });
    const processCwd = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    try {
      return await cliReport(["pickup", stateDir, "campaign-restart", String(ownerPid())]);
    } finally {
      processCwd.mockRestore();
    }
  };
  const move = (id: string, transition: string, actor?: string) =>
    success("transition", { session_id: id, transition, actor });
  const state = (id: string) => {
    const session = storage.read(id)!;
    return session.stack[session.active_frame].current_state;
  };

  return {
    addSlice,
    move,
    pickUpSavedCampaign,
    queue,
    secondConnection,
    start,
    startTask,
    state,
    storage,
    success,
  };
}

function sessionId(reply: string) {
  const match = /SESSION: (\w+)/.exec(reply);
  expect(match, reply).not.toBeNull();
  return match![1];
}

async function nestedCampaign(onDisk = false) {
  const campaign = mount(onDisk);
  const id = sessionId(await campaign.start("master", "id"));
  await campaign.move(id, "project");
  await campaign.success("modify", {
    session_id: id,
    add_state: {
      name: "run_project_sub",
      sub_workflow: "slice-dispatch",
      on_complete: "doc_sync",
      on_fail: "doc_sync",
    },
    add_transition: { from: "run_project", name: "execute", to: "run_project_sub" },
  });
  await campaign.move(id, "execute");
  expect(campaign.state(id)).toBe("load_skills");
  const report = await campaign.move(id, "continue");
  expect(campaign.state(id), report).toBe("report");
  return { ...campaign, id, report };
}

async function refill(campaign: Awaited<ReturnType<typeof nestedCampaign>>) {
  campaign.addSlice();
  const reply = await campaign.move(campaign.id, "refill");
  expect(campaign.state(campaign.id), reply).toBe("dispatch");
  expect(readQueue(campaign.queue).lines[0].status).toBe("running");
  return reply;
}

it("hands off to a dispatcher when master's load_skills continue auto-chains to report", async () => {
  const { report } = await nestedCampaign();

  expect.soft(report).toContain(dispatcherBlock);
  expect.soft(report).not.toContain(reportPrompt);
});

it("shows the handoff instead of the report prompt when start auto-chains to report", async () => {
  const campaign = mount();
  const reply = await campaign.start("slice-dispatch-at-plan");
  expect(campaign.state(sessionId(reply)), reply).toBe("report");

  expect(reply).toContain(dispatcherBlock);
  expect(reply).not.toContain(reportPrompt);
});

it("hands off to a dispatcher when main refills the campaign without a linked agent", async () => {
  const campaign = await nestedCampaign();
  const reply = await refill(campaign);

  expect.soft(reply).toContain(dispatcherBlock);
  expect.soft(reply).not.toContain(dispatchPrompt);
  const status = await campaign.success("status", { session_id: campaign.id, full: true });
  expect(status).toContain(dispatcherBlock);
  expect(status).not.toContain(dispatchPrompt);
  expect(
    await campaign.success("status", { session_id: campaign.id, key: "dispatcher_call" }),
  ).toContain(dispatcherBlock);

  await campaign.success("link_agent", {
    session_id: campaign.id,
    agent_id: "ae7ba885586291184",
    role: "driver",
  });
  expect(dispatcherHolds(campaign.storage.read(campaign.id)!)).toBe(true);
  const linked = await campaign.success("status", { session_id: campaign.id });
  expect(linked).toContain(dispatchPrompt);
  expect(linked).toContain("SLICE");
});

it("refuses a task start from main when the campaign has no linked dispatcher", async () => {
  const campaign = await nestedCampaign();
  await refill(campaign);
  expect(campaign.storage.read(campaign.id)?.agent_id).toBeUndefined();

  const reply = await campaign.startTask(campaign.id);
  const { text } = reply.content[0];
  expect.soft(reply.isError, text).toBe(true);
  expect.soft(text).toContain("dispatcher");
  expect.soft(text).toContain('key: "dispatcher_call"');
  expect.soft(campaign.storage.readAll()).toHaveLength(1);
});

it("keeps the collect prompt behind the handoff until the dispatcher links", async () => {
  const campaign = mount();
  campaign.addSlice("running");
  const reply = await campaign.start("slice-dispatch-at-plan");
  expect(campaign.state(sessionId(reply)), reply).toBe("collect");
  expect(reply).toContain(dispatcherBlock);
  expect(reply).not.toContain(collectPrompt);
});

it("lets the linked dispatcher refill the campaign and start its admitted slice", async () => {
  const campaign = await nestedCampaign();
  const agentId = "ae7ba885586291184";
  await campaign.success("link_agent", {
    session_id: campaign.id,
    agent_id: agentId,
    role: "driver",
  });
  campaign.addSlice();
  const reply = await campaign.move(campaign.id, "refill", agentId);
  expect(campaign.state(campaign.id), reply).toBe("dispatch");
  expect(reply).toContain(dispatchPrompt);
  expect(reply).toContain("SLICE");
  const status = await campaign.success("status", { session_id: campaign.id, full: true });
  expect(status).toContain(dispatchPrompt);
  expect(status).toContain("SLICE");
  expect(
    await campaign.success("status", { session_id: campaign.id, key: "dispatcher_agent" }),
  ).toBe(agentId);
  for (const actor of [undefined, "ab12cd34ef567890a"]) {
    const refused = await campaign.startTask(campaign.id, actor);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("Only the linked dispatcher");
  }

  const child = await campaign.startTask(campaign.id, agentId);
  const { text } = child.content[0];
  expect(child.isError, text).toBeUndefined();
  expect(campaign.storage.read(sessionId(text))?.parent_session_id).toBe(campaign.id);
});

it("makes a replacement wait for the post-link wake before reading the previous link", async () => {
  const { id, success } = await nestedCampaign();
  const old = "ae7ba885586291184";
  const fresh = "ab12cd34ef567890a";
  const link = (agent_id: string) =>
    success("link_agent", { session_id: id, agent_id, role: "driver" });
  const readAgent = () => success("status", { session_id: id, key: "dispatcher_agent" });
  await link(old);

  // The replacement is spawned from this block while the previous link is still visible.
  const call = await success("status", { session_id: id, key: "dispatcher_call" });
  expect(await readAgent()).toBe(old);
  expect(call).toMatch(
    /First wait for main's post-link wake[^\n]*\n[^\n]*Only after the wake, read your linked id with status/,
  );
  expect(call).toMatch(/Once link_agent succeeds, send the new dispatcher `continue`/);
  const instructions = readFileSync(path.join(templates, "drivers", "dispatch-driver.md"), "utf8");
  expect(instructions).toMatch(
    /1\. On spawn, wait for main's post-link `continue`[\s\S]*?Only after the wake, read your linked id/,
  );

  await link(fresh);
  expect(await readAgent()).toBe(fresh);
});

it("returns restart pickup to master after a linked nested campaign ends", async () => {
  const { id, move, state, storage, success } = await nestedCampaign();
  const agentId = "ae7ba885586291184";
  await success("link_agent", { session_id: id, agent_id: agentId, role: "driver" });
  const pickup = async () => {
    await storage.update(
      id,
      s =>
        s && {
          ...s,
          claude_session_id: "campaign-restart",
          suspended_at: new Date().toISOString(),
        },
    );
    return pickupReport(storage, "campaign-restart", ownerPid());
  };
  expect(await pickup()).toContain(`SendMessage({ to: "${agentId}"`);

  await move(id, "done");
  expect(state(id)).toBe("doc_sync");
  const after = await pickup();
  expect(after).toContain("master @ doc_sync");
  expect(after).not.toContain(agentId);
  expect(after).not.toContain("DISPATCHER —");
  expect(storage.read(id)?.context).not.toHaveProperty("dispatcher_call");
  expect(storage.read(id)?.agent_id).toBeUndefined();
});

async function legacyNestedCampaign() {
  const campaign = await nestedCampaign(true);
  const { id, storage } = campaign;
  const agentId = "ae7ba885586291184";
  // The old file stored the dispatcher call, setup state and link on the session.
  const saved = storage.read(id)!;
  const { dispatcher, ...frame } = saved.stack[saved.active_frame];
  expect(dispatcher?.after).toBe("plan_queue");
  await storage.write(id, {
    ...saved,
    agent_id: agentId,
    claude_session_id: "campaign-restart",
    stack: [...saved.stack.slice(0, saved.active_frame), frame],
    context: {
      ...saved.context,
      dispatcher_call: dispatcher!.call,
      dispatcher_after: dispatcher!.after,
    },
  });
  vi.stubEnv("WF_DISPATCHER", "0");
  return { ...campaign, agentId, call: dispatcher!.call };
}

it("migrates a saved nested dispatcher on restart and still accepts its task starts", async () => {
  const { id, agentId, call, pickUpSavedCampaign, secondConnection, startTask, storage, success } =
    await legacyNestedCampaign();
  const pickup = await pickUpSavedCampaign(id);
  expect(pickup).toContain("slice-dispatch @ report");
  expect(pickup).toContain(`SendMessage({ to: "${agentId}"`);

  const saved = storage.read(id)!;
  expect(saved.stack[saved.active_frame].dispatcher).toEqual({
    call,
    after: "plan_queue",
    agent_id: agentId,
  });
  expect(saved.context).not.toHaveProperty("dispatcher_call");
  expect(saved.context).not.toHaveProperty("dispatcher_after");
  expect(saved.agent_id).toBeUndefined();
  expect(await success("status", { session_id: id, key: "dispatcher_agent" })).toBe(agentId);
  expect((await startTask(id, undefined, secondConnection())).isError).toBe(true);
  const child = await startTask(id, agentId, secondConnection());
  expect(child.isError, child.content[0].text).toBeUndefined();
});

it("clears a saved nested dispatcher when it returns to master before restart", async () => {
  const { id, agentId, move, pickUpSavedCampaign, storage } = await legacyNestedCampaign();
  await move(id, "done");

  const pickup = await pickUpSavedCampaign(id);
  expect(pickup).toContain("master @ doc_sync");
  expect(pickup).not.toContain(agentId);
  expect(pickup).not.toContain("DISPATCHER —");
  expect(storage.read(id)?.context).not.toHaveProperty("dispatcher_call");
  expect(storage.read(id)?.context).not.toHaveProperty("dispatcher_after");
  expect(storage.read(id)?.agent_id).toBeUndefined();
});

it("honors the saved nested dispatcher's actor before restart pickup", async () => {
  const { id, agentId, secondConnection, startTask } = await legacyNestedCampaign();
  vi.stubEnv("WF_DISPATCHER", "1");
  const client = secondConnection();
  const refused = await startTask(id, undefined, client);
  expect(refused.isError).toBe(true);
  expect(refused.content[0].text).toContain("Only the linked dispatcher");
  const child = await startTask(id, agentId, client);
  expect(child.isError, child.content[0].text).toBeUndefined();
});

it("reserves one live child for concurrent starts over shared storage", async () => {
  const campaign = await nestedCampaign(true);
  await refill(campaign);
  const { id, secondConnection, startTask, storage, success } = campaign;
  const agent = "ae7ba885586291184";
  await success("link_agent", { session_id: id, agent_id: agent, role: "driver" });

  const replies = await Promise.all([
    startTask(id, agent),
    startTask(id, agent, secondConnection()),
  ]);
  const accepted = replies.filter(reply => !reply.isError);
  const refused = replies.filter(reply => reply.isError);
  expect(accepted, JSON.stringify(replies)).toHaveLength(1);
  expect(refused).toHaveLength(1);
  const child = sessionId(accepted[0].content[0].text);
  expect(refused[0].content[0].text).toContain(`already runs under ${id} as session ${child}`);
  const live = storage.readAll().filter(s => s.parent_session_id === id && s.stack.length > 0);
  expect(live.map(s => s.session_id)).toEqual([child]);
});
