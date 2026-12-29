import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { paneTree } from "../hooks/pane-view.js";
import { register as registerPane } from "../hooks/plan-pane.js";
import type { Snapshot } from "../types/index.js";
import { Storage } from "./storage.js";
import { restampConversation } from "./takeover.js";

// After a restart the pane submits the pickup wake. A submit that returns normally does not mean a
// turn ran: the host can lose the start-up turn before the model. Here the real SessionStart hook,
// the real pane module and the built session CLI run; only the host is stood in for.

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

const conversation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const forked = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const dispatcher = "aaaa1111";
const task = "bbbb2222";
const TICK_MS = 15_000;
let pluginDir: string;

beforeAll(async () => {
  pluginDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-wake-lost-build-"));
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

function env(dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: pluginDir,
    CLAUDE_SKILLS_DIR: path.join(dir, "skills"),
    CLAUDE_CONFIG_DIR: dir,
    STATE_DIR: path.join(dir, "state"),
    WORKFLOW_DIR: dir,
  };
}

function cli(dir: string, ...args: string[]): string {
  return execFileSync(
    process.execPath,
    [path.join(pluginDir, "build", "session-cli.js"), ...args],
    {
      cwd: dir,
      env: env(dir),
      encoding: "utf8",
    },
  ).trim();
}

/** A suspended dispatcher with one running task under it: a campaign the restart interrupted. */
async function writeCampaign(dir: string): Promise<Storage> {
  const at = new Date().toISOString();
  const storage = new Storage(path.join(dir, "state"), { eventLog: false });
  const frame = (workflow: string, current_state: string) => ({
    workflow,
    current_state,
    state_visits: {},
    total_transitions: 0,
  });
  const suspended = {
    claude_session_id: conversation,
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
    stack: [frame("entry", "run_project_sub"), frame("slice-dispatch", "collect")],
    active_frame: 1,
  });
  await storage.write(task, {
    ...suspended,
    session_id: task,
    parent_session_id: dispatcher,
    agent_id: "named-child",
    stack: [frame("engine-task", "work")],
    active_frame: 0,
  });
  return storage;
}

/** SessionStart(resume) of the new process: the hook's parent is this test process. */
function resume(dir: string): string {
  const hook = spawnSync(process.execPath, [path.resolve("hooks/workflow-start.mjs")], {
    cwd: dir,
    env: env(dir),
    input:
      JSON.stringify({
        hook_event_name: "SessionStart",
        source: "resume",
        session_id: conversation,
        transcript_path: path.join(dir, conversation + ".jsonl"),
        cwd: dir,
      }) + "\n",
    encoding: "utf8",
  });
  if (hook.error) throw hook.error;
  expect(hook.status, hook.stderr).toBe(0);
  return hook.stdout;
}

async function wakeRecords(dir: string): Promise<string[]> {
  const names = await fs.readdir(path.join(dir, "state"));
  return names.filter(n => /^pickup-wake-.*-\d+$/.test(n));
}

/** A turn boundary as hooks.json reports it (UserPromptSubmit `running`, Stop `ended`). */
function turn(dir: string, state: "running" | "ended"): void {
  cli(dir, "record-turn", path.join(dir, "state"), state, `{"session_id":"${conversation}"}`);
}

/**
 * The pane module on a stand-in host: `prompt.submit` returns normally and NO turn follows it (no
 * turn boundary is recorded, no session is touched) unless the test records one. Time moves only
 * through `run`; `status` is what `session.info` reports.
 */
async function startPane(dir: string, status: "busy" | "idle" = "idle") {
  const turns: string[] = [];
  const notices: string[] = [];
  const session = { status };
  let now = Date.now();
  let busy = 0;
  const timers: { due: number; every?: number; run: () => unknown }[] = [];
  const tracked = async <T>(work: () => T | Promise<T>): Promise<T> => {
    busy++;
    try {
      return await work();
    } finally {
      busy--;
    }
  };
  /** Wait until the module has stopped calling the host. */
  const settle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 4; ) {
      await new Promise(r => setTimeout(r, 3));
      quiet = busy === 0 ? quiet + 1 : 0;
    }
  };
  const host = {
    clock: {
      now: () => Promise.resolve(now),
      after: (delay: number, run: () => unknown) => {
        timers.push({ due: now + delay, run });
        return Promise.resolve();
      },
      every: (every: number, run: () => unknown) => {
        timers.push({ due: now + every, every, run });
      },
    },
    session: {
      id: () => Promise.resolve(conversation),
      info: () => Promise.resolve({ state: { status: session.status } }),
    },
    env: {
      get: (name: string) =>
        Promise.resolve(name === "STATE_DIR" ? path.join(dir, "state") : undefined),
    },
    fs: {
      list: (folder: string) =>
        tracked(async () =>
          Promise.all(
            (await fs.readdir(folder)).map(async name => ({
              name,
              kind: "file",
              mtimeMs:
                (await fs.stat(path.join(folder, name)).catch(() => undefined))?.mtimeMs ?? 0,
            })),
          ),
        ),
      read: (file: string) => tracked(() => fs.readFile(file, "utf8")),
    },
    http: { fetch: () => Promise.resolve({ ok: false, status: 503 }) },
    process: {
      hookEnv: () => Promise.resolve({ CLAUDE_PLUGIN_ROOT: pluginDir }),
      run: (argv: string[]) =>
        tracked(() => {
          if (!argv[1]?.startsWith(pluginDir)) return { exitCode: 1, stdout: "", stderr: "" };
          // a direct child of this process, as the pane's CLI is of Claude Code
          const r = spawnSync(process.execPath, argv.slice(1), {
            cwd: dir,
            env: env(dir),
            encoding: "utf8",
          });
          return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
        }),
    },
    prompt: {
      submit: ({ text }: { text: string }) => {
        turns.push(text);
        return Promise.resolve({});
      },
    },
    command: { register: () => Promise.resolve() },
    agent: { list: () => Promise.resolve([]) },
    ui: {
      panes: () => Promise.resolve([]),
      open: () => Promise.resolve(),
      status: () => {},
      log: () => Promise.resolve(),
      toast: (text: string) => {
        notices.push(text);
      },
      notify: (text: string) => {
        notices.push(text);
        return Promise.resolve({ isSent: true });
      },
    },
  };

  type Handler = (h: typeof host, e: unknown, next: (e: unknown) => unknown) => Promise<unknown>;
  let start: Handler | undefined;
  type Register = (event: string, ...args: unknown[]) => { catch: () => void };
  const register = registerPane as unknown as (register: Register) => void;
  register((event, ...args) => {
    if (event === "session.start") start = args[0] as Handler;
    return { catch: () => {} };
  });
  expect(start).toBeDefined();

  const fireDue = async (): Promise<void> => {
    for (;;) {
      const i = timers.findIndex(t => t.due <= now);
      if (i < 0) return;
      const timer = timers[i];
      if (timer.every) timer.due += timer.every;
      else timers.splice(i, 1);
      await timer.run();
      await settle();
    }
  };
  await start!(host, {}, e => e);
  await settle();
  await fireDue();

  return {
    turns,
    notices,
    session,
    async run(minutes: number): Promise<void> {
      for (let i = 0; i < (minutes * 60_000) / TICK_MS; i++) {
        now += TICK_MS;
        await fireDue();
      }
    },
  };
}

/** A restart whose previous turn had ended while a task was still running (the incident's shape). */
async function restarted(): Promise<{ dir: string; report: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-wake-lost-"));
  await writeCampaign(dir);
  cli(dir, "record-turn", path.join(dir, "state"), "ended", `{"session_id":"${conversation}"}`);
  const report = resume(dir);
  expect(report).toContain("WORKFLOW SESSIONS PICKED UP");
  expect(await wakeRecords(dir)).toHaveLength(1);
  return { dir, report };
}

it("keeps a pickup wake no turn answered, and submits it again", async () => {
  const { dir, report } = await restarted();
  try {
    const pane = await startPane(dir);
    expect(pane.turns).toEqual([report.trim()]);
    expect
      .soft(await wakeRecords(dir), "the record after a submit that no turn followed")
      .toHaveLength(1);
    await pane.run(30);
    expect(
      pane.turns.length,
      "submits of the pickup wake in 30 minutes with no turn",
    ).toBeGreaterThan(1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);

it("tells the owner that a picked-up campaign stands still", async () => {
  const { dir } = await restarted();
  try {
    const pane = await startPane(dir);
    await pane.run(30);
    expect(pane.notices, "notifications in 30 minutes with no turn").toHaveLength(1);
    expect(pane.notices[0]).toContain(dispatcher);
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
    expect(JSON.stringify(rendered)).toContain("No turn since the restart pickup");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);

it("confirms a wake whose turn ran once, and does not repeat it", async () => {
  const { dir } = await restarted();
  try {
    const pane = await startPane(dir);
    turn(dir, "running");
    turn(dir, "ended");
    await pane.run(30);
    expect(pane.turns).toHaveLength(1);
    expect(await wakeRecords(dir)).toEqual([]);
    expect(pane.notices).toEqual([]);
    const log = await fs.readFile(path.join(dir, "state", "pickup-wake.log"), "utf8");
    expect(log.split("\n").map(line => line.split(" ")[1])).toEqual([
      "posted",
      "claimed",
      "submitted",
      "confirmed",
      undefined,
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);

it("sends no second submit and no notice while the session is busy", async () => {
  const { dir } = await restarted();
  try {
    const pane = await startPane(dir);
    pane.session.status = "busy";
    turn(dir, "running");
    await pane.run(30);
    expect(pane.turns).toHaveLength(1);
    expect(pane.notices).toEqual([]);
    pane.session.status = "idle";
    await pane.run(1);
    expect(pane.turns).toHaveLength(2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);

it("keeps the wake when the conversation id changes between the claim and the prepare", async () => {
  const { dir } = await restarted();
  try {
    const state = path.join(dir, "state");
    const token = cli(dir, "claim-pickup-wake", state, conversation);
    expect(token).not.toBe("");
    // The hook's restamp moves the sessions first and the wake record after them.
    const storage = new Storage(state, { eventLog: false });
    await restampConversation(storage, conversation, forked, process.pid);
    cli(dir, "prepare-pickup-wake", state, conversation, token);
    cli(dir, "restamp", state, conversation, forked, String(process.pid));
    await fs.writeFile(path.join(state, `claude-session-${process.pid}`), forked + "\n");

    expect(
      cli(dir, "claim-pickup-wake", state, forked),
      "claim of the wake under the new conversation id",
    ).not.toBe("");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);

it("sends no notice for a long wake turn that has ended", async () => {
  const { dir } = await restarted();
  try {
    const pane = await startPane(dir);
    pane.session.status = "busy";
    turn(dir, "running");
    await pane.run(6);
    turn(dir, "ended");
    pane.session.status = "idle";
    await pane.run(1);
    expect(pane.notices).toEqual([]);
    expect(await wakeRecords(dir)).toEqual([]);
    expect(pane.turns).toHaveLength(1);
    const log = await fs.readFile(path.join(dir, "state", "pickup-wake.log"), "utf8");
    expect(log).not.toContain("stalled");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);

it("logs a wake a hook drops, with the reason", async () => {
  const { dir } = await restarted();
  try {
    const state = path.join(dir, "state");
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const orphan = `pickup-wake-${conversation}-${gone}`;
    await fs.writeFile(path.join(state, orphan), "{}");
    resume(dir);
    const end = spawnSync(process.execPath, [path.resolve("hooks/workflow-cleanup.mjs")], {
      cwd: dir,
      env: env(dir),
      input: JSON.stringify({ hook_event_name: "SessionEnd", session_id: conversation }) + "\n",
      encoding: "utf8",
    });
    expect(end.status, end.stderr).toBe(0);
    expect(await wakeRecords(dir)).toEqual([]);
    const log = await fs.readFile(path.join(state, "pickup-wake.log"), "utf8");
    expect(log).toContain(`dropped ${orphan}: the Claude Code process that posted it is gone`);
    expect(log).toContain(
      `dropped pickup-wake-${conversation}-${process.pid}: its Claude Code session ended`,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);

it("counts a submit under way when the conversation id changes, and keeps its wake", async () => {
  const { dir } = await restarted();
  try {
    const state = path.join(dir, "state");
    const token = cli(dir, "claim-pickup-wake", state, conversation);
    expect(cli(dir, "prepare-pickup-wake", state, conversation, token)).toContain(dispatcher);
    cli(dir, "restamp", state, conversation, forked, String(process.pid));
    await fs.writeFile(path.join(state, `claude-session-${process.pid}`), forked + "\n");

    expect(cli(dir, "claim-pickup-wake", state, forked), "a second submit at once").toBe("");
    expect(await wakeRecords(dir)).toHaveLength(1);
    const later = String(Date.now() + 60 * 60_000);
    const again = cli(dir, "claim-pickup-wake", state, forked, later);
    expect(again).not.toBe("");
    expect(cli(dir, "prepare-pickup-wake", state, forked, again)).toContain(dispatcher);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 180_000);
