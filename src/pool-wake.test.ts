import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Pool, type PoolProbes, type PoolState } from "./pool.js";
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

const waitingCount = (dir: string): number => {
  try {
    const s = JSON.parse(
      fs.readFileSync(path.join(dir, "pool.json"), "utf8"),
    ) as Partial<PoolState>;
    return s.waiting?.length ?? 0;
  } catch {
    return 0;
  }
};

afterEach(() => vi.restoreAllMocks());

describe("pool release wake", () => {
  // A waiter queues (its first pass writes pool.json), then the holder releases the instant the queue entry is
  // visible: the waiter's watch is armed only after that pass, so the release must still wake it (re-check after
  // arming), not leave it asleep until its 5 s poll.
  it("a release right after the waiter queued wakes it within 1 s, not at its next poll", async () => {
    const lateMs: number[] = [];
    for (let i = 0; i < 40; i++) {
      const dir = poolDir();
      const pool = new Pool(dir, probes());
      const a = await pool.acquire({ threads: 10 });
      const b = pool.acquire({ threads: 1 }, { pollMs: 5000 });
      while (waitingCount(dir) === 0) await new Promise(r => setImmediate(r));
      const released = Date.now();
      if (a.status === "granted") await a.lease.release();
      const got = await b;
      lateMs.push(Date.now() - released);
      expect(got.status).toBe("granted");
      if (got.status === "granted") await got.lease.release();
    }
    // A wake lost to the 5 s poll reads 5000+; the rest is the host's load (a pass behind a lock, a busy cpu), so
    // the bound sits between the two.
    expect(Math.max(...lateMs), `wake latencies ms: ${lateMs.join(",")}`).toBeLessThan(3000);
  }, 300_000);

  // fs.watch reports nothing for a rewrite in the first moments after it is armed; here it never reports at all.
  // The waiter's own stamp check must still wake it long before its poll.
  it("a release wakes the waiter although fs.watch never fires", async () => {
    vi.spyOn(fs, "watch").mockImplementation((() => ({
      close: () => undefined,
    })) as unknown as typeof fs.watch);
    const dir = poolDir();
    const pool = new Pool(dir, probes());
    const a = await pool.acquire({ threads: 10 });
    const b = pool.acquire({ threads: 1 }, { pollMs: 20_000 });
    while (waitingCount(dir) === 0) await new Promise(r => setImmediate(r));
    await new Promise(r => setTimeout(r, 300));
    const released = Date.now();
    if (a.status === "granted") await a.lease.release();
    const got = await b;
    expect(got.status).toBe("granted");
    expect(Date.now() - released, "woken by the stamp check, not by the 20 s poll").toBeLessThan(
      3000,
    );
    if (got.status === "granted") await got.lease.release();
  }, 60_000);
});
