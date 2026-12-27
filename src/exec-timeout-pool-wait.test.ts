import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { Executor } from "./executor.js";
import { Pool, systemProbes, type PoolState } from "./pool.js";
import { cleanupDir, manualClock, until } from "./test-helpers.js";
import type { ActionResult, DetachedRun, StateDefinition } from "./types.js";

// ENG-EXEC-TIMEOUT-EXCLUDES-POOL-WAIT: an exec's command that waits for a pool lease through
// `wf-run` (carrying the session's id) must not spend the exec's `timeout` while it waits.
// The deadline runs on a clock only the test moves, so a loaded host adds nothing to it.
describe("exec timeout and the pool wait of its command", () => {
  let dir: string;
  let pool: Pool;
  let executor: Executor;
  let clock: ReturnType<typeof manualClock>;
  /** One call per deadline check of a run (`Pool.waitingSince`). */
  let checks: MockInstance<Pool["waitingSince"]>;
  const SID = "sess-timeout-pool-wait";
  const ctx = { sessionId: SID, rootSessionId: SID };
  const probes = { ...systemProbes, loadavg: () => 0 };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-exec-poolwait-"));
    fs.writeFileSync(path.join(dir, "config.yaml"), "budget: 1\nload_threshold: 0\n");
    pool = new Pool(dir, probes);
    checks = vi.spyOn(pool, "waitingSince");
    executor = new Executor(pool, path.join(dir, "runs"), undefined, 10);
    clock = manualClock();
  });
  const children: ChildProcess[] = [];
  afterEach(() => {
    clock.restore();
    vi.restoreAllMocks();
    for (const c of children.splice(0)) c.kill();
    cleanupDir(dir);
  });

  /** A live process of its own: `wf-run` is a child of the command, never the engine's pid. */
  const livePid = (): number => {
    const c = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(c);
    return c.pid!;
  };

  const waiting = (sessionId: string): boolean => {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(dir, "pool.json"), "utf8")) as PoolState;
      return state.waiting.some(e => e.session_id === sessionId);
    } catch {
      return false;
    }
  };

  const track = (run: Promise<ActionResult>) => {
    const tracked = { run, over: false };
    void run.finally(() => (tracked.over = true));
    return tracked;
  };

  /** Move the clock: the run's next check leaves it alive, so a second one follows. */
  const survives = async (run: { over: boolean }, ms: number): Promise<void> => {
    const seen = checks.mock.calls.length;
    clock.advance(ms);
    await until(() => run.over || checks.mock.calls.length >= seen + 2);
    expect(run.over, `the run was cut after ${ms} ms more`).toBe(false);
  };

  /** Move the clock: the run's next check is its last one. */
  const isCut = async (run: { over: boolean }, ms: number): Promise<void> => {
    const seen = checks.mock.calls.length;
    clock.advance(ms);
    await until(() => run.over || checks.mock.calls.length >= seen + 3);
    expect(checks.mock.calls.length, `the run outlived ${ms} ms more`).toBe(seen + 1);
  };

  const holdThePool = async () => {
    const holder = await pool.acquire({
      threads: 1,
      label: "holder",
      sessionId: "other",
      cwd: dir,
    });
    if (holder.status !== "granted") throw new Error("holder not granted");
    return holder.lease;
  };

  /** What `wf-run` inside the command does: queue in the pool under the session's id, run, release. */
  const wfRunStandIn = async (flag: string): Promise<void> => {
    const got = await pool.acquire({
      threads: 1,
      label: "wf-run",
      sessionId: SID,
      cwd: dir,
      pid: livePid(),
    });
    if (got.status !== "granted") throw new Error("not granted");
    await got.lease.release();
    fs.writeFileSync(flag, "done");
  };

  // the command finishes when the stand-in's lease was granted and released, or with the test's
  // directory: a failed test leaves no loop behind
  const waitCommand = (flag: string): StateDefinition => ({
    type: "exec",
    command: `while [ -d '${dir}' ] && [ ! -e '${flag}' ]; do sleep 0.05; done`,
    timeout: 1000,
  });

  it("a command that waits 2 s in the pool under a 1 s timeout completes", async () => {
    const holder = await holdThePool();
    const flag = path.join(dir, "flag");
    const running = track(executor.execute(waitCommand(flag), {}, ctx));
    const waiter = wfRunStandIn(flag);
    await until(() => waiting(SID));
    await survives(running, 2000);
    await holder.release();
    await waiter;
    const result = await running.run;
    expect(result.exit_code).toBe(0);
    expect(result.success).toBe(true);
    // the pool wait is recorded beside the run, not in it
    expect(result.wait_ms).toBe(2000);
    expect(result.duration_ms).toBe(0);
  });

  it("a wait that never ends is cut at the ceiling, 4x the timeout", async () => {
    const holder = await holdThePool();
    const flag = path.join(dir, "never");
    const running = track(executor.execute({ ...waitCommand(flag), timeout: 500 }, {}, ctx));
    const waiter = pool.acquire({
      threads: 1,
      label: "wf-run",
      sessionId: SID,
      cwd: dir,
      pid: livePid(),
    });
    await until(() => waiting(SID));
    await survives(running, 1999);
    await isCut(running, 1);
    expect((await running.run).exit_code).toBe(124);
    await holder.release();
    const got = await waiter;
    if (got.status === "granted") await got.lease.release();
  });

  it("a waiter of another session does not stretch the timeout", async () => {
    const holder = await holdThePool();
    // a `wf-run` of its own pid: the engine's own lease waits never count, whatever their session
    const waiter = pool.acquire({
      threads: 1,
      label: "wf-run",
      sessionId: "other-2",
      cwd: dir,
      pid: livePid(),
    });
    await until(() => waiting("other-2"));
    const running = track(
      executor.execute({ type: "exec", command: "sleep 60", timeout: 500 }, {}, ctx),
    );
    await until(() => checks.mock.calls.length > 0);
    await isCut(running, 500);
    expect((await running.run).exit_code).toBe(124);
    await holder.release();
    const got = await waiter;
    if (got.status === "granted") await got.lease.release();
  });

  it("a command still running at its 1 s timeout times out", async () => {
    const running = track(
      executor.execute({ type: "exec", command: "sleep 60", timeout: 1000 }, {}, ctx),
    );
    await until(() => checks.mock.calls.length > 0);
    await survives(running, 999);
    await isCut(running, 1);
    const result = await running.run;
    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
  });

  it("a fanout shard whose sibling waits for its own lease still times out on its own work", async () => {
    const shardsStarted = (): number =>
      fs.readdirSync(dir).filter(f => f.startsWith("started.")).length;
    const running = executor.execute(
      {
        type: "exec",
        command: `touch '${dir}'/started.$$; sleep 60`,
        timeout: 1000,
        fanout: { count: 2, threads_each: 1, max_parallel: 2 },
      },
      {},
      ctx,
    );
    await until(() => shardsStarted() === 1 && waiting(SID) && checks.mock.calls.length > 0);
    // the first shard's own second of work: its sibling's wait stretches nothing
    clock.advance(1000);
    await until(() => shardsStarted() === 2);
    const seen = checks.mock.calls.length;
    await until(() => checks.mock.calls.length > seen);
    clock.advance(1000);
    const result = await running;
    expect(result.exit_code).toBe(124);
    const [first, second] = result.shards!;
    expect(first.exit_code).toBe(124);
    expect(second.exit_code).toBe(124);
    // one shard got its lease at once, the other after its sibling's second
    expect([first.wait_ms, second.wait_ms].sort((a, b) => a - b)).toEqual([0, 1000]);
  });

  it("an adopted run starts from the pool wait its first server counted", async () => {
    let run: DetachedRun | undefined;
    const flag = path.join(dir, "flag");
    const pending = executor.execute(
      { ...waitCommand(flag), timeout: 60_000 },
      {},
      {
        ...ctx,
        onDetached: d => {
          run = d;
          return Promise.resolve();
        },
      },
    );
    await until(() => run !== undefined);
    fs.writeFileSync(`${run!.rc}.wait`, "5000");
    // past the plain deadline of 500 ms, inside the 4x ceiling the recorded wait stretches it to
    clock.set(Date.parse(run!.started_at) + 1000);
    const restarted = new Pool(dir, probes);
    const adoptedChecks = vi.spyOn(restarted, "waitingSince");
    const state: StateDefinition = { type: "exec", command: "x", timeout: 500 };
    const adopting = new Executor(restarted, path.join(dir, "runs")).adopt(run!, state, ctx);
    await until(() => adoptedChecks.mock.calls.length >= 2);
    fs.writeFileSync(flag, "done");
    const adopted = await adopting;
    expect(adopted).toMatchObject({ exit_code: 0, success: true, wait_ms: 5000 });
    await pending;
  });
});
