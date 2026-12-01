import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { pickUpConversation } from "./takeover.js";
import { OWNER_START_KEY, ownerAlive, processStart } from "./process.js";
import { InMemoryStorage, createTestLoader, cleanupDir, SIMPLE_WORKFLOW } from "./test-helpers.js";

describe("owner PID reuse (ENG-OWNER-PID-REUSE)", () => {
  const dirs: string[] = [];
  const kids: number[] = [];
  afterEach(() => {
    for (const k of kids.splice(0)) {
      try {
        process.kill(k);
      } catch {
        /* gone */
      }
    }
    for (const d of dirs.splice(0)) cleanupDir(d);
  });

  /**
   * Two sessions (a root and its child) recorded as owned by a live `sleep`. `recycled`: the PID
   * belongs to a program started after the session recorded its owner; else the sleep IS the
   * recorded owner (its own start time is recorded).
   */
  async function recycled(genuine = false) {
    const storage = new InMemoryStorage();
    const { loader, dir } = createTestLoader({ simple: SIMPLE_WORKFLOW });
    dirs.push(dir);
    const engine = new Engine(storage, loader, new Executor());
    const root = await engine.start("simple");
    const child = await engine.start("simple", undefined, root.sessionId);
    await new Promise(r => setTimeout(r, 1100)); // the unrelated process starts later than the session
    const other = spawn("sleep", ["60"], { stdio: "ignore" });
    kids.push(other.pid!);
    for (const id of [root.sessionId, child.sessionId]) {
      const s = storage.read(id)!;
      await storage.write(id, {
        ...s,
        claude_session_id: "conv-1",
        context: {
          ...s.context,
          claude_code_pid: other.pid!,
          ...(genuine ? { [OWNER_START_KEY]: processStart(other.pid!)! } : {}),
        },
      });
    }
    return { storage, loader, root, child, other: other.pid! };
  }

  it("resume takes a session whose recorded owner PID is alive but is another program", async () => {
    const { storage, loader, root } = await recycled();
    const next = new Engine(storage, loader, new Executor());
    await next.resume(root.sessionId); // today: throws `is active in PID <n>, not suspended.`
    expect(storage.read(root.sessionId)!.context.claude_code_pid).toBe(process.ppid);
  });

  it("takeOver on restart re-owns a descendant whose owner PID is alive but is another program", async () => {
    const { storage, root, child } = await recycled();
    const picked = await pickUpConversation(
      storage,
      "conv-1",
      process.ppid,
      new Date().toISOString(),
    );
    expect(picked.map(s => s.session_id)).toContain(root.sessionId);
    expect(storage.read(child.sessionId)!.context.claude_code_pid).toBe(process.ppid);
  });

  it("resume refuses a live owner, resume with force takes it over and records the forced takeover", async () => {
    const { storage, loader, root, child, other } = await recycled(true);
    const next = new Engine(storage, loader, new Executor());
    await expect(next.resume(root.sessionId)).rejects.toThrow(/force: true/);
    expect(storage.read(root.sessionId)!.context.claude_code_pid).toBe(other);
    await next.resume(root.sessionId, { force: true });
    for (const id of [root.sessionId, child.sessionId])
      expect(storage.read(id)!.context.claude_code_pid).toBe(process.ppid);
    const forced = storage.read(root.sessionId)!.history.filter(h => h.event === "takeover");
    expect(forced).toHaveLength(1);
    expect(forced[0].detail).toMatch(
      new RegExp(`forced: owner PID ${other} .*taken over by PID ${process.ppid}`),
    );
  });

  it("a session records its owner's start time, and a takeover re-stamps it", async () => {
    const { storage, loader, root } = await recycled();
    const fresh = await new Engine(storage, loader, new Executor()).start("simple");
    expect(storage.read(fresh.sessionId)!.context[OWNER_START_KEY]).toBe(
      processStart(process.ppid),
    );
    await new Engine(storage, loader, new Executor()).resume(root.sessionId);
    expect(storage.read(root.sessionId)!.context[OWNER_START_KEY]).toBe(processStart(process.ppid));
  });

  it("ownerAlive: same start is alive, another start or a dead PID is gone, no recorded start trusts the PID", () => {
    const start = processStart(process.pid)!;
    expect(ownerAlive({ claude_code_pid: process.pid, [OWNER_START_KEY]: start })).toBe(true);
    expect(
      ownerAlive({ claude_code_pid: process.pid, [OWNER_START_KEY]: "Mon Jan  1 00:00:00 2001" }),
    ).toBe(false);
    expect(ownerAlive({ claude_code_pid: process.pid })).toBe(true);
    expect(ownerAlive({ claude_code_pid: 2 ** 22 + 12345, [OWNER_START_KEY]: start })).toBe(false);
    expect(ownerAlive({})).toBe(false);
  });
});
