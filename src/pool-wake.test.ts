import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Pool, type PoolEntry, type PoolProbes, type PoolView, type WakeReason } from "./pool.js";
import { isGroupAlive, isPidAlive } from "./process.js";
import { cleanupDir } from "./test-helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) cleanupDir(d);
});

const probes = (): PoolProbes => ({
  perfCores: () => 12,
  loadavg: () => 0,
  cpuTicks: () => ({ busy: 0, total: 0, cpus: 1 }),
  isAlive: isPidAlive,
  isGroupAlive,
});

const poolDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pool-wake-"));
  dirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "config.yaml"),
    JSON.stringify({ budget: 10, load_threshold: 0 }),
  );
  return dir;
};

// A wake lost to this poll is reported as "poll"; it is long so that no slow host reaches it first.
const LOST_WAKE_MS = 20_000;

/** A watch that reports nothing, as one armed a moment ago may. */
const deafWatch = () =>
  vi.spyOn(fs, "watch").mockImplementation((() => ({
    close: () => undefined,
  })) as unknown as typeof fs.watch);

/** Run `then` once, as soon as the waiter's `nth` admission pass is over. */
const afterPass = (pool: Pool, nth: number, then: () => Promise<void> | void) => {
  const inner = pool as unknown as { _pass(self?: PoolEntry): Promise<PoolView> };
  const pass = inner._pass.bind(pool);
  let passes = 0;
  vi.spyOn(inner, "_pass").mockImplementation(async self => {
    const view = await pass(self);
    if (self && ++passes === nth) await then();
    return view;
  });
};

afterEach(() => vi.restoreAllMocks());

describe("pool release wake", () => {
  // The release lands after the waiter's first pass and before it sleeps, where no watch event can
  // wake it: only the stamp read before the pass tells it that pool.json moved.
  it("a release right after the waiter queued wakes it, not its next poll", async () => {
    deafWatch();
    const pool = new Pool(poolDir(), probes());
    const a = await pool.acquire({ threads: 10 });
    afterPass(pool, 1, async () => {
      if (a.status === "granted") await a.lease.release();
    });
    const wakes: WakeReason[] = [];
    const got = await pool.acquire(
      { threads: 1 },
      { pollMs: LOST_WAKE_MS, onWake: w => wakes.push(w) },
    );
    expect(got.status).toBe("granted");
    expect(wakes).not.toContain("poll");
    if (got.status === "granted") await got.lease.release();
  });

  // fs.watch reports nothing for a rewrite in the first moments after it is armed; here it never reports at all.
  // The waiter's own stamp check must still wake it from its sleep.
  it("a release wakes the waiter although fs.watch never fires", async () => {
    deafWatch();
    const pool = new Pool(poolDir(), probes());
    const a = await pool.acquire({ threads: 10 });
    // The second pass follows the waiter's own queue write; it sleeps after it, before a macrotask runs.
    let released: Promise<void> | undefined;
    afterPass(pool, 2, () => {
      setImmediate(() => {
        if (a.status === "granted") released = a.lease.release();
      });
    });
    const wakes: WakeReason[] = [];
    const got = await pool.acquire(
      { threads: 1 },
      { pollMs: LOST_WAKE_MS, onWake: w => wakes.push(w) },
    );
    await released;
    expect(got.status).toBe("granted");
    expect(wakes).not.toContain("poll");
    if (got.status === "granted") await got.lease.release();
  });
});
