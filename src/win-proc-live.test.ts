import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { killAttemptMembers } from "./codex-processes.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { listOrphans } from "./orphans.js";
import { OWNER_START_KEY, isPidAlive, killProcessGroup, processStart } from "./process.js";
import { cliReport } from "./session-cli.js";
import { InMemoryStorage, SIMPLE_WORKFLOW, cleanupDir, createTestLoader } from "./test-helpers.js";
import { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

// ENG-WIN-PROC: the process checks against REAL Node children, so they run unchanged on a Windows host (the VM)
// and on macOS and Linux. A Node child needs no `sh`, `sleep` or `true`.

const IDLE = "setInterval(() => {}, 1000)";
const dirs: string[] = [];
const children: ChildProcess[] = [];
const pids: number[] = [];

function tmp(prefix = "wf-win-live-"): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

function idleChild(options: { env?: NodeJS.ProcessEnv } = {}): ChildProcess {
  const c = spawn(process.execPath, ["-e", IDLE], { stdio: "ignore", ...options });
  children.push(c);
  return c;
}

async function until(done: () => boolean, ms = 15_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (done()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return done();
}

afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  for (const d of dirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    } catch {
      cleanupDir(d);
    }
  }
});

describe("wf-orphans on a real process", () => {
  it("lists a detached process whose only link to the worktree is its working directory", () => {
    const wt = tmp();
    const launcher = path.join(tmp(), "launch.cjs");
    // The launcher exits at once, so its child is no descendant of this process (which is never listed). The
    // child's arguments and command line name nothing inside the worktree: only its cwd does.
    fs.writeFileSync(
      launcher,
      `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { cwd: ${JSON.stringify(wt)}, detached: true, stdio: "ignore" });\nc.unref();\nconsole.log(c.pid);\n`,
    );
    const r = spawnSync(process.execPath, [launcher], { encoding: "utf8", timeout: 60_000 });
    const pid = Number(r.stdout.trim());
    expect(pid).toBeGreaterThan(1);
    pids.push(pid);
    const found = listOrphans(wt);
    expect(found.find(o => o.pid === pid)).toMatchObject({ pid, by: "cwd" });
  });
});

describe("the Codex attempt sweep on real processes", () => {
  it("kills a live member of the attempt, then finds the attempt empty", async () => {
    const id = randomUUID();
    const member = idleChild({ env: { ...process.env, WF_CODEX_ATTEMPT: id } });
    const gone = new Promise<void>(r => member.on("exit", () => r()));
    expect(await until(() => isPidAlive(member.pid ?? 0))).toBe(true);
    expect(killAttemptMembers(id)).toBe(false);
    await gone;
    expect(killAttemptMembers(id)).toBe(true);
  });

  it("an attempt nobody carries is empty", () => {
    expect(killAttemptMembers(randomUUID())).toBe(true);
  });
});

describe("a process group is ended whole", () => {
  it("killProcessGroup ends a live leader and the child it started", async () => {
    const script = path.join(tmp(), "leader.cjs");
    fs.writeFileSync(
      script,
      `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(IDLE)}], { stdio: "ignore" });\nconsole.log(c.pid);\n${IDLE};\n`,
    );
    const leader = spawn(process.execPath, [script], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    children.push(leader);
    const leaderPid = leader.pid ?? 0;
    let out = "";
    leader.stdout?.on("data", d => {
      out += String(d);
    });
    expect(await until(() => /\d+\s/.test(out))).toBe(true);
    const childPid = Number(out.trim().split(/\s+/)[0]);
    pids.push(leaderPid, childPid);
    expect(isPidAlive(leaderPid) && isPidAlive(childPid)).toBe(true);
    killProcessGroup(leaderPid, "SIGKILL");
    expect(await until(() => !isPidAlive(leaderPid) && !isPidAlive(childPid))).toBe(true);
  });
});

describe("a reused pid is not the owner that died", () => {
  const at = new Date().toISOString();
  const active = (
    id: string,
    conversation: string,
    owner: number,
    start: string,
  ): SessionState => ({
    session_id: id,
    claude_session_id: conversation,
    context: { claude_code_pid: owner, [OWNER_START_KEY]: start },
    started_at: at,
    updated_at: at,
    history: [],
    overrides: {},
    active_frame: 0,
    stack: [{ workflow: "example", current_state: "work", state_visits: {}, total_transitions: 0 }],
  });

  it("pickup takes a session whose recorded owner pid is live under another start time, and leaves one whose start matches", async () => {
    const owner = idleChild();
    const ownerPid = owner.pid ?? 0;
    expect(await until(() => processStart(ownerPid) !== undefined)).toBe(true);
    const dir = tmp("wf-reuse-pickup-");
    const storage = new Storage(dir, { eventLog: false });
    const conversation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const resume = async (next: string) => {
      fs.writeFileSync(path.join(dir, `claude-session-${process.pid}`), `${next}\n`);
      return cliReport(["pickup", dir, conversation, String(process.pid)]);
    };

    await storage.write(
      "live0001",
      active("live0001", conversation, ownerPid, processStart(ownerPid) ?? ""),
    );
    expect(await resume("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")).not.toContain("picked up");
    expect(storage.read("live0001")?.claude_session_id).toBe(conversation);

    await storage.write(
      "reuse001",
      active("reuse001", conversation, ownerPid, "an earlier owner's start"),
    );
    await storage.update("live0001", s => s && { ...s, stack: [] });
    expect(await resume("cccccccc-cccc-4ccc-8ccc-cccccccccccc")).toContain("picked up: reuse001");
  });

  it("the startup reaper suspends a session whose owner pid is live under another start time, and spares one whose start matches", async () => {
    const owner = idleChild();
    const ownerPid = owner.pid ?? 0;
    expect(await until(() => processStart(ownerPid) !== undefined)).toBe(true);
    const loaded = createTestLoader({ simple: SIMPLE_WORKFLOW });
    dirs.push(loaded.dir);
    const reap = async (recordedStart: string) => {
      const storage = new InMemoryStorage();
      const engine = new Engine(
        storage,
        loaded.loader,
        new Executor(undefined, tmp("wf-runs-")),
        {},
      );
      const { sessionId } = await engine.start("simple");
      const s = storage.read(sessionId);
      if (s === undefined) throw new Error("session missing");
      await storage.write(sessionId, {
        ...s,
        context: { ...s.context, claude_code_pid: ownerPid, [OWNER_START_KEY]: recordedStart },
      });
      const { suspended } = await engine.reapOrphanedSessions();
      return { suspended, id: sessionId, session: storage.read(sessionId) };
    };
    const spared = await reap(processStart(ownerPid) ?? "");
    expect(spared.suspended).toEqual([]);
    expect(spared.session?.suspended_at).toBeUndefined();
    const reused = await reap("an earlier owner's start");
    expect(reused.suspended).toEqual([reused.id]);
    expect(reused.session?.suspended_at).toBeDefined();
  });
});
