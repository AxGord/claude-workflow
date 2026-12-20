import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { register as registerPane } from "../hooks/plan-pane.js";
import { paneTree } from "../hooks/pane-view.js";
import type { Snapshot } from "../types/index.js";
import { pickUpConversation } from "./takeover.js";
import { Storage } from "./storage.js";

const { atoms } = vi.hoisted(() => ({ atoms: new Map<string, unknown>() }));
vi.mock("claude-code", () => ({
  atom: ({ key }: { key: string }, value: unknown) => {
    atoms.set(key, value);
    return key;
  },
  read: (_host: unknown, key: string) => Promise.resolve(atoms.get(key)),
  update: (_host: unknown, key: string, change: (value: unknown) => unknown) => {
    atoms.set(key, change(atoms.get(key)));
    return Promise.resolve();
  },
}));

const oldConversation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const newConversation = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const dispatcher = "aaaa1111";
const task = "bbbb2222";
let pluginDir: string;

beforeAll(async () => {
  pluginDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-build-"));
  execFileSync(process.execPath, [
    "node_modules/typescript7/bin/tsc",
    "--outDir",
    path.join(pluginDir, "build"),
  ]);
  await fs.symlink(path.resolve("node_modules"), path.join(pluginDir, "node_modules"));
  await fs.copyFile("package.json", path.join(pluginDir, "package.json"));
});

afterAll(async () => {
  await fs.rm(pluginDir, { recursive: true, force: true });
});

function resumeHook(dir: string, conversation: string, restart = false): string {
  const script = path.resolve("hooks/workflow-start.mjs");
  // restart: the hook runs one process further down, so its parent is not this process
  const grandchild =
    'const r = require("node:child_process").spawnSync(process.execPath, [process.argv[1]], { stdio: "inherit" }); process.exit(r.status ?? 1);';
  const hook = spawnSync(process.execPath, restart ? ["-e", grandchild, script] : [script], {
    cwd: dir,
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: pluginDir,
      CLAUDE_SKILLS_DIR: path.join(dir, "skills"),
      CLAUDE_CONFIG_DIR: dir,
      STATE_DIR: path.join(dir, "state"),
      WORKFLOW_DIR: dir,
    },
    input:
      JSON.stringify({
        hook_event_name: "SessionStart",
        source: "resume",
        session_id: conversation,
        transcript_path: path.join(dir, oldConversation + ".jsonl"),
        cwd: dir,
      }) + "\n",
    encoding: "utf8",
  });
  if (hook.error) throw hook.error;
  expect(hook.status, hook.stderr).toBe(0);
  return hook.stdout;
}

async function writeTree(dir: string): Promise<Storage> {
  const at = new Date().toISOString();
  const storage = new Storage(dir, { eventLog: false });
  const frame = (workflow: string, current_state: string) => ({
    workflow,
    current_state,
    state_visits: {},
    total_transitions: 0,
  });
  const suspended = {
    claude_session_id: oldConversation,
    context: { claude_code_pid: 1 },
    suspended_at: at,
    started_at: at,
    updated_at: at,
    history: [],
    overrides: {},
  };
  await storage.write(dispatcher, {
    ...suspended,
    session_id: dispatcher,
    stack: [frame("master", "run_project_sub"), frame("slice-dispatch", "collect")],
    active_frame: 1,
  });
  await storage.write(task, {
    ...suspended,
    session_id: task,
    parent_session_id: dispatcher,
    stack: [frame("engine-task", "work")],
    active_frame: 0,
  });

  return storage;
}

function pickupWakeCli(dir: string, owner: string, action: string, token?: string): string {
  return execFileSync(
    process.execPath,
    [
      path.join(pluginDir, "build", "session-cli.js"),
      `${action}-pickup-wake`,
      dir,
      owner,
      ...(token ? [token] : []),
    ],
    {
      cwd: path.dirname(dir),
      encoding: "utf8",
      env: { ...process.env, WORKFLOW_DIR: path.dirname(dir) },
    },
  ).trim();
}

it("lists picked-up sessions and submits their instructions once in the new conversation", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-new-conversation-"));
  try {
    const stateDir = path.join(dir, "state");
    const storage = await writeTree(stateDir);
    await storage.update(task, s => s && { ...s, agent_id: "named-child" });
    const report = resumeHook(dir, newConversation);
    expect(report).toContain("WORKFLOW SESSIONS PICKED UP");
    const pending: (() => Promise<void>)[] = [];
    const turns: string[] = [];

    const pane = {
      clock: {
        now: () => Promise.resolve(Date.now()),
        after: (_delay: number, run: () => Promise<void>) => pending.push(run),
      },
      session: { id: () => Promise.resolve(newConversation) },
      env: { get: (name: string) => Promise.resolve(name === "STATE_DIR" ? stateDir : undefined) },
      fs: {
        list: async (folder: string) =>
          Promise.all(
            (await fs.readdir(folder)).map(async name => ({
              name,
              kind: "file",
              mtimeMs: (await fs.stat(path.join(folder, name))).mtimeMs,
            })),
          ),
        read: (file: string) => fs.readFile(file, "utf8"),
      },
      http: { fetch: () => Promise.resolve({ ok: false, status: 503 }) },
      process: {
        hookEnv: () => Promise.resolve({ CLAUDE_PLUGIN_ROOT: pluginDir }),
        run: (argv: string[]) =>
          Promise.resolve({
            exitCode: 0,
            stdout: pickupWakeCli(stateDir, argv[4], argv[2].split("-")[0], argv[5]),
          }),
      },
      prompt: {
        submit: ({ text }: { text: string }) => {
          turns.push(text);
          return Promise.resolve({});
        },
      },
      ui: { panes: () => Promise.resolve([]), open: () => Promise.resolve(), status: () => {} },
    };
    let openPane: ((host: typeof pane) => Promise<unknown>) | undefined;
    type Register = (event: string, ...args: unknown[]) => { catch: () => void };
    const register = registerPane as unknown as (register: Register) => void;
    register((event, ...args) => {
      if (
        event === "command.run" &&
        (args[0] as { command?: string } | undefined)?.command === "wf-plan"
      ) {
        openPane = args[1] as typeof openPane;
      }
      return { catch: () => {} };
    });

    expect(openPane).toBeDefined();
    expect(pickupWakeCli(stateDir, oldConversation, "claim")).toBe("");
    await openPane!(pane);
    await openPane!(pane);
    for (const run of pending) await run();
    expect(turns).toEqual([report.trim()]);
    expect(turns[0]).toContain('SendMessage({ to: "named-child"');
    expect(turns[0]).toContain("of each picked-up session");
    expect(pickupWakeCli(stateDir, newConversation, "claim")).toBe("");
    const snapshot = atoms.get("snapshot") as Snapshot;
    const rendered = paneTree({
      snapshot,
      tab: "sessions",
      expanded: "",
      folded: [],
      now: snapshot.at,
      columns: 100,
      rows: 40,
      poolCounts: null,
      pool: null,
    });
    const emptyMessage = "No active workflow in this session.";
    const showsEmpty = JSON.stringify(rendered).includes(emptyMessage);
    expect(
      snapshot.sessions.map(row => row.id).sort(),
      `Pickup output: ${report || "(empty)"}\nPlan pane: ${showsEmpty ? emptyMessage : "sessions visible"}`,
    ).toEqual([dispatcher, task]);
    for (const id of [dispatcher, task]) {
      const session = storage.read(id);
      expect(session?.context.claude_code_pid).toBe(process.pid);
      expect(session?.claude_session_id).toBe(newConversation);
      expect(session?.suspended_at).toBeUndefined();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("creates no wake for an empty pickup and drops one whose sessions are suspended before delivery", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-suspended-"));
  try {
    const stateDir = path.join(dir, "state");
    const storage = new Storage(stateDir, { eventLog: false });
    expect(resumeHook(dir, newConversation)).not.toContain("WORKFLOW SESSIONS PICKED UP");
    expect(pickupWakeCli(stateDir, newConversation, "claim")).toBe("");
    await writeTree(stateDir);
    expect(resumeHook(dir, newConversation)).toContain("WORKFLOW SESSIONS PICKED UP");
    for (const id of [dispatcher, task]) {
      await storage.update(id, s => s && { ...s, suspended_at: new Date().toISOString() });
    }
    const token = pickupWakeCli(stateDir, newConversation, "claim");
    expect(token).not.toBe("");
    expect(pickupWakeCli(stateDir, newConversation, "prepare", token)).toBe("");
    expect(pickupWakeCli(stateDir, newConversation, "claim")).toBe("");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("finishes a restart pickup retried with the old conversation ID after a descendant write fails", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-retry-"));
  try {
    const storage = await writeTree(dir);
    const update = storage.update.bind(storage);
    const fault = vi.spyOn(storage, "update").mockImplementation((id, change, recordPickup) => {
      if (id === task) return Promise.reject(new Error("descendant write failed"));
      return update(id, change, recordPickup);
    });
    const at = new Date().toISOString();
    await expect(
      pickUpConversation(storage, oldConversation, process.pid, at, newConversation),
    ).rejects.toThrow("descendant write failed");
    expect(storage.read(dispatcher)?.claude_session_id).toBe(newConversation);
    expect(storage.read(task)?.claude_session_id).toBe(oldConversation);
    fault.mockRestore();

    const reopened = new Storage(dir, { eventLog: false });
    const retry = () =>
      pickUpConversation(reopened, oldConversation, process.pid, at, newConversation);
    expect((await retry()).map(root => root.session_id)).toEqual([dispatcher]);
    expect(reopened.read(dispatcher)?.pending_pickup_from).toBeUndefined();
    expect(
      reopened.read(dispatcher)?.history.filter(entry => entry.event === "resume"),
    ).toHaveLength(1);
    expect(reopened.read(task)).toMatchObject({
      claude_session_id: newConversation,
      context: { claude_code_pid: process.pid },
    });
    expect(reopened.read(task)?.suspended_at).toBeUndefined();
    expect(await retry()).toEqual([]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("finds the last owner on a second SessionStart with the original transcript filename", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-restarts-"));
  try {
    const storage = await writeTree(path.join(dir, "state"));
    const nextConversation = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    expect(resumeHook(dir, newConversation, true)).toContain(`picked up: ${dispatcher}`);
    const firstOwner = storage.read(dispatcher)?.context.claude_code_pid;
    expect(storage.read(task)?.claude_session_id).toBe(newConversation);
    const startedAfterPickup = "cccc3333";
    await storage.write(startedAfterPickup, {
      ...storage.read(dispatcher)!,
      session_id: startedAfterPickup,
    });

    const report = resumeHook(dir, nextConversation, true);
    expect(report).toContain(`picked up: ${dispatcher}`);
    expect(report).toContain(`picked up: ${startedAfterPickup}`);
    const owner = storage.read(dispatcher)?.context.claude_code_pid;
    expect(owner).toEqual(expect.any(Number));
    expect(owner).not.toBe(firstOwner);
    for (const id of [dispatcher, task, startedAfterPickup]) {
      expect(storage.read(id)).toMatchObject({
        claude_session_id: nextConversation,
        context: { claude_code_pid: owner },
      });
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("picks up a newer root from the original transcript after the handover root is pruned", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-pruned-root-"));
  try {
    const storage = await writeTree(path.join(dir, "state"));
    const nextConversation = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    expect(resumeHook(dir, newConversation, true)).toContain(`picked up: ${dispatcher}`);
    const original = storage.read(dispatcher)!;
    const startedAfterPickup = "cccc3333";
    for (const id of [dispatcher, task]) {
      await storage.update(id, s => s && { ...s, stack: [] });
    }
    storage.pruneTerminal(0);
    expect(storage.list()).toEqual([]);
    const unrelated = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    expect(await pickUpConversation(storage, unrelated, process.pid, original.updated_at)).toEqual(
      [],
    );
    await storage.write(startedAfterPickup, { ...original, session_id: startedAfterPickup });

    expect(resumeHook(dir, nextConversation, true)).toContain(`picked up: ${startedAfterPickup}`);
    expect(storage.read(startedAfterPickup)?.claude_session_id).toBe(nextConversation);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("reports completed roots and their driver wakes when a later root fails in SessionStart", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-partial-"));
  try {
    const stateDir = path.join(dir, "state");
    const storage = await writeTree(stateDir);
    const laterRoot = "cccc3333";
    const laterTask = "dddd4444";
    await storage.update(task, s => s && { ...s, agent_id: "first-driver" });
    await storage.write(laterRoot, { ...storage.read(dispatcher)!, session_id: laterRoot });
    await storage.write(laterTask, {
      ...storage.read(task)!,
      session_id: laterTask,
      parent_session_id: laterRoot,
      agent_id: "later-driver",
    });
    // Storage writes this temporary file before renaming it over the session.
    const fault = path.join(stateDir, laterTask + ".json.tmp");
    await fs.mkdir(fault);

    const failed = resumeHook(dir, newConversation);
    expect(failed).toContain(`picked up: ${dispatcher}`);
    expect(failed).toContain("SendMessage");
    expect(failed).toContain("first-driver");
    expect(failed).toContain("WORKFLOW PICKUP FAILED");
    expect(failed).not.toContain(`picked up: ${laterRoot}`);
    expect(failed).not.toContain("later-driver");
    expect(failed).not.toContain("STOP. Call");
    expect(failed).not.toContain("WORKFLOW SESSIONS SUSPENDED");
    expect(storage.read(laterTask)?.claude_session_id).toBe(oldConversation);

    const stillFailed = resumeHook(dir, newConversation);
    expect(stillFailed).toContain("WORKFLOW PICKUP FAILED");
    expect(stillFailed).not.toMatch(/picked up:|STOP\. Call|WORKFLOW SESSIONS SUSPENDED/);

    await fs.rmdir(fault);
    const retried = resumeHook(dir, newConversation);
    expect(retried).toContain(`picked up: ${laterRoot}`);
    expect(retried).toContain("later-driver");
    expect(retried).not.toContain(`picked up: ${dispatcher}`);
    expect(retried).not.toContain("WORKFLOW PICKUP FAILED");
    expect(storage.read(laterTask)?.claude_session_id).toBe(newConversation);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("drops a handover older than 30 days even when the destination owns an active root", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-expired-handover-"));
  try {
    const storage = await writeTree(dir);
    await storage.update(dispatcher, s => s && { ...s, claude_session_id: newConversation });
    const handovers = path.join(dir, "conversation-handovers");
    await fs.writeFile(
      handovers,
      JSON.stringify([[oldConversation, newConversation, Date.now() - 31 * 86_400_000]]),
    );

    expect(
      await pickUpConversation(storage, oldConversation, process.pid, new Date().toISOString()),
    ).toEqual([]);
    expect(storage.read(dispatcher)?.claude_session_id).toBe(newConversation);
    expect(JSON.parse(await fs.readFile(handovers, "utf8"))).toEqual([]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("refreshes each followed hop across an idle chain and preserves unrelated timestamps", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-refresh-handover-"));
  try {
    const storage = new Storage(dir, { eventLog: false });
    const latest = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const handovers = path.join(dir, "conversation-handovers");
    const recent = Date.now() - 29 * 86_400_000;
    const unrelated = ["unrelated", "other", recent];
    await fs.writeFile(
      handovers,
      JSON.stringify([
        [oldConversation, newConversation, recent],
        [newConversation, latest],
        unrelated,
      ]),
    );
    await fs.utimes(handovers, new Date(recent), new Date(recent));

    const { conversations, sessions } = await storage.pickupSnapshot(oldConversation);
    expect(sessions).toEqual([]);
    expect([...conversations]).toEqual([oldConversation, newConversation, latest]);
    const refreshed = JSON.parse(await fs.readFile(handovers, "utf8")) as [
      string,
      string,
      number,
    ][];
    expect(refreshed).toEqual([
      [oldConversation, newConversation, expect.any(Number)],
      [newConversation, latest, expect.any(Number)],
      unrelated,
    ]);
    const [[, , firstUsed], [, , secondUsed]] = refreshed;
    expect(firstUsed).toBeGreaterThan(recent);
    expect(secondUsed).toBe(firstUsed);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
