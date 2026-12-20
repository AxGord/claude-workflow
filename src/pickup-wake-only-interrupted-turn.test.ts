import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

// The pickup wake starts a turn with no user message. It may be recorded only when the previous
// process's last turn did not end normally. The previous process reports its turn boundaries
// through whatever hooks/hooks.json registers for UserPromptSubmit, Stop and StopFailure; the new
// process resumes through the real SessionStart hook and the pane's claim CLI.

const conversation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const root = "aaaa1111";
let pluginDir: string;

type HookEntry = { matcher?: string; hooks: { command: string }[] };

beforeAll(async () => {
  pluginDir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-turn-build-"));
  execFileSync(process.execPath, [
    "node_modules/typescript7/bin/tsc",
    "--outDir",
    path.join(pluginDir, "build"),
  ]);
  await fs.symlink(path.resolve("node_modules"), path.join(pluginDir, "node_modules"));
  await fs.symlink(path.resolve("hooks"), path.join(pluginDir, "hooks"));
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

/** Run what hooks.json registers for `event` as the PREVIOUS Claude Code process (a shell that exits). */
async function previousProcessHook(
  dir: string,
  event: string,
  extra: Record<string, unknown> = {},
  matched?: string,
): Promise<void> {
  const config = JSON.parse(await fs.readFile("hooks/hooks.json", "utf8")) as {
    hooks: Record<string, HookEntry[]>;
  };
  for (const entry of config.hooks[event] ?? []) {
    if (
      entry.matcher &&
      matched !== undefined &&
      !new RegExp(`^(?:${entry.matcher})$`).test(matched)
    )
      continue;
    for (const hook of entry.hooks) {
      // the hook runs through the platform's shell under a wrapper process that is gone when the new one resumes
      const wrapper =
        'require("node:child_process").spawnSync(process.argv[1], { shell: true, stdio: "inherit" })';
      spawnSync(process.execPath, ["-e", wrapper, hook.command], {
        cwd: dir,
        env: env(dir),
        input: JSON.stringify({
          hook_event_name: event,
          session_id: conversation,
          transcript_path: path.join(dir, conversation + ".jsonl"),
          cwd: dir,
          ...extra,
        }),
        encoding: "utf8",
      });
    }
  }
}

/** SessionStart(resume) of the NEW process: the hook's $PPID is this test process. */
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

/** What the pane's claim returns: a token when a pickup wake is pending, "" when none. */
function claimPickupWake(dir: string): string {
  return execFileSync(
    process.execPath,
    [
      path.join(pluginDir, "build", "session-cli.js"),
      "claim-pickup-wake",
      path.join(dir, "state"),
      conversation,
    ],
    { cwd: dir, encoding: "utf8", env: { ...process.env, WORKFLOW_DIR: dir } },
  ).trim();
}

/** A root the previous process left idle in a wrap-up state, long ago. */
async function writeIdleRoot(
  dir: string,
  work?: (storage: Storage, at: string) => Partial<SessionState> | Promise<Partial<SessionState>>,
): Promise<Storage> {
  const at = "2026-12-15T10:00:00.000Z";
  const storage = new Storage(path.join(dir, "state"), { eventLog: false });
  const extra = (await work?.(storage, at)) ?? {};
  await storage.write(root, {
    session_id: root,
    claude_session_id: conversation,
    context: { claude_code_pid: 1 },
    suspended_at: at,
    started_at: at,
    updated_at: at,
    history: [],
    overrides: {},
    stack: [
      { workflow: "explore", current_state: "synthesize", state_visits: {}, total_transitions: 0 },
    ],
    active_frame: 0,
    ...extra,
  });
  return storage;
}

async function scenario(
  events: (dir: string) => Promise<void>,
  work?: (storage: Storage, at: string) => Partial<SessionState> | Promise<Partial<SessionState>>,
): Promise<{ report: string; token: string; owned: boolean; wakeFiles: string[] }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-turn-"));
  try {
    const storage = await writeIdleRoot(dir, work);
    await events(dir);
    const report = resume(dir);
    const session = storage.read(root);
    const owned =
      session?.context.claude_code_pid === process.pid && session.suspended_at === undefined;
    const token = claimPickupWake(dir);
    const wakeFiles = (await fs.readdir(path.join(dir, "state"))).filter(f =>
      f.startsWith("pickup-wake-"),
    );
    return { report, token, owned, wakeFiles };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("pickup wake on resume", () => {
  it("takes ownership but records no wake when the last turn ended normally", async () => {
    const { report, token, owned, wakeFiles } = await scenario(async dir => {
      await previousProcessHook(dir, "UserPromptSubmit", { prompt: "go on" });
      await previousProcessHook(dir, "Stop", { stop_hook_active: false });
    });
    expect(report).toContain("WORKFLOW SESSIONS PICKED UP");
    expect(owned).toBe(true);
    expect(wakeFiles).toEqual([]);
    expect(token).toBe("");
  });

  it("still wakes when the process died in the middle of a turn (a prompt, no Stop)", async () => {
    const { report, token, owned } = await scenario(async dir => {
      await previousProcessHook(dir, "UserPromptSubmit", { prompt: "go on" });
      await previousProcessHook(dir, "Stop", { stop_hook_active: false });
      await previousProcessHook(dir, "UserPromptSubmit", { prompt: "and now run the batch" });
    });
    expect(report).toContain("WORKFLOW SESSIONS PICKED UP");
    expect(owned).toBe(true);
    expect(token).not.toBe("");
  });

  it("still wakes when the process recorded no turn boundary at all", async () => {
    const { owned, token } = await scenario(async () => {});
    expect(owned).toBe(true);
    expect(token).not.toBe("");
  });

  it.each(["rate_limit", "server_error"])(
    "still wakes when the last turn ended with a StopFailure (%s)",
    async error => {
      const { owned, token } = await scenario(async dir => {
        // an earlier turn ended normally; only the StopFailure recorder can mark this one interrupted
        await previousProcessHook(dir, "Stop", { stop_hook_active: false });
        await previousProcessHook(dir, "StopFailure", { error }, error);
      });
      expect(owned).toBe(true);
      expect(token).not.toBe("");
    },
  );
});

describe("pickup wake when the last turn ended but work still runs", () => {
  const endedTurn = async (dir: string): Promise<void> => {
    await previousProcessHook(dir, "UserPromptSubmit", { prompt: "run the batch" });
    await previousProcessHook(dir, "Stop", { stop_hook_active: false });
  };

  it("wakes for a root with a linked agent", async () => {
    const { owned, token } = await scenario(endedTurn, () => ({ agent_id: "agent-1" }));
    expect(owned).toBe(true);
    expect(token).not.toBe("");
  });

  it("wakes for a root with a dispatcher campaign", async () => {
    const { owned, token } = await scenario(endedTurn, () => ({
      context: { claude_code_pid: 1, dispatcher_call: "spawn the dispatcher" },
    }));
    expect(owned).toBe(true);
    expect(token).not.toBe("");
  });

  it("wakes for a root with a live session below it", async () => {
    const { owned, token } = await scenario(endedTurn, async (storage, at) => {
      await storage.write("bbbb2222", {
        session_id: "bbbb2222",
        parent_session_id: root,
        claude_session_id: conversation,
        context: { claude_code_pid: 1 },
        suspended_at: at,
        started_at: at,
        updated_at: at,
        history: [],
        overrides: {},
        stack: [
          { workflow: "explore", current_state: "scan", state_visits: {}, total_transitions: 0 },
        ],
        active_frame: 0,
      });
      return {};
    });
    expect(owned).toBe(true);
    expect(token).not.toBe("");
  });

  it("wakes for a root stopped in an exec step", async () => {
    const { owned, token } = await scenario(endedTurn, () => ({
      pending_action: { frame: 0, state: "synthesize" },
    }));
    expect(owned).toBe(true);
    expect(token).not.toBe("");
  });
});

describe("turn state file", () => {
  it("records each turn boundary and is dropped after 30 days", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-turn-"));
    try {
      await writeIdleRoot(dir);
      await previousProcessHook(dir, "Stop", {});
      const file = path.join(dir, "state", `turn-state-${conversation}`);
      expect(await fs.readFile(file, "utf8")).toBe("ended");
      await previousProcessHook(dir, "UserPromptSubmit", { prompt: "x" });
      expect(await fs.readFile(file, "utf8")).toBe("running");
      const old = new Date(Date.now() - 31 * 86_400_000);
      await fs.utimes(file, old, old);
      resume(dir);
      await expect(fs.stat(file)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
