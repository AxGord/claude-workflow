import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Pool, leaseEta, poolSnapshot, schedule, type PoolState } from "./pool.js";
import { readUsage, summarizeUsage } from "./pool-usage.js";
import { cleanupDir } from "./test-helpers.js";

const probes = {
  perfCores: () => 8,
  loadavg: () => 0,
  cpuTicks: () => ({ busy: 0, total: 0, cpus: 8 }),
  isAlive: (pid: number) => pid === process.pid,
  isGroupAlive: () => false,
};

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-shrink-"));
  fs.writeFileSync(path.join(dir, "config.yaml"), "budget: 6\nload_threshold: 0\n");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dir);
});

const state = (): PoolState =>
  JSON.parse(fs.readFileSync(path.join(dir, "pool.json"), "utf8")) as PoolState;

it("shrinks under the lock, admits the waiter in that pass and keeps the lease's named lock", async () => {
  const pool = new Pool(dir, probes);
  const result = await pool.acquire({ threads: 6, locks: ["land"] });
  if (result.status !== "granted") throw new Error("holder was not granted");
  const { lease } = result;
  const waiter = {
    ...lease.entry,
    id: "waiter",
    threads: 4,
    started: undefined,
    locks: undefined,
  };
  fs.writeFileSync(
    path.join(dir, "pool.json"),
    JSON.stringify({
      ...state(),
      waiting: [waiter, { ...waiter, id: "locked", threads: 1, locks: ["land"] }],
    }),
  );
  try {
    await pool.shrink(lease.entry.id, 2);
    expect(state().leases.map(e => [e.id, e.threads, e.locks])).toEqual([
      [lease.entry.id, 2, ["land"]],
      ["waiter", 4, undefined],
    ]);
    expect(state().waiting.map(e => e.id)).toEqual(["locked"]);
    const load = schedule(state(), pool.config(), 10, () => true, Date.now(), {
      [lease.entry.id]: 6,
    });
    expect(load).toMatchObject({ held: 6, external: 0 });
    await expect(pool.shrink(lease.entry.id, 3)).rejects.toThrow("cannot shrink");
    await expect(pool.shrink(lease.entry.id, 0)).rejects.toThrow("positive integer");
    await expect(pool.shrink("locked", 1)).rejects.toThrow("no live lease");
    const shrink = state().leases[0].shrink;
    await pool.shrink(lease.entry.id, 2);
    expect(state().leases[0].shrink).toEqual(shrink);
  } finally {
    await lease.release();
  }
  await expect(pool.shrink(lease.entry.id, 1)).rejects.toThrow("no live lease");
});

it("integrates successive sizes in ETA, work history and sampled usage", async () => {
  const pgid = 2_000_000_002;
  const pool = new Pool(dir, {
    ...probes,
    processes: () => [{ pid: pgid, ppid: 1, pgid, cpu: 1 }],
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  const result = await pool.acquire({ threads: 6, label: "suite" });
  if (result.status !== "granted") throw new Error("holder was not granted");
  const { lease } = result;
  const start = lease.entry.started!;
  try {
    // Inject the group alongside its process table so the clock and CPU samples are deterministic.
    fs.writeFileSync(
      path.join(dir, "pool.json"),
      JSON.stringify({ ...state(), leases: [{ ...lease.entry, pgid }] }),
    );
    vi.setSystemTime(start + 5_000);
    await pool.shrink(lease.entry.id, 3);
    vi.setSystemTime(start + 10_000);
    await pool.shrink(lease.entry.id, 1);
    vi.setSystemTime(start + 20_000);
    const view = await pool.status();
    expect(
      leaseEta({ work: { suite: [60_000, 60_000, 60_000] } }, view.leases[0], Date.now()),
    ).toMatchObject({ leftMs: 5_000 });
  } finally {
    await lease.release();
  }
  expect(state().work?.suite).toEqual([55_000]);
  expect(state().history?.suite).toEqual([20_000]);
  expect(readUsage(dir)).toMatchObject([
    { measured_ms: 20_000, sampled_held: 55_000, idle: 35_000 },
  ]);
  expect(summarizeUsage(readUsage(dir), Date.now())[0]).toMatchObject({
    held: 2.75,
    used: 1,
    idleThreadMin: 35_000 / 60_000,
  });
});

it("accounts for the recorded lease size when the budget drops around a shrink", async () => {
  const pgid = 2_000_000_002;
  const pool = new Pool(dir, {
    ...probes,
    processes: () => [{ pid: pgid, ppid: 1, pgid, cpu: 1 }],
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  const result = await pool.acquire({ threads: 6, label: "suite" });
  if (result.status !== "granted") throw new Error("holder was not granted");
  const { lease } = result;
  const start = lease.entry.started!;
  try {
    fs.writeFileSync(
      path.join(dir, "pool.json"),
      JSON.stringify({
        ...state(),
        leases: [{ ...lease.entry, pgid }],
        work: { suite: [60_000, 60_000, 60_000] },
      }),
    );
    vi.setSystemTime(start + 5_000);
    const before = await pool.stepBudget(-2);
    expect.soft(poolSnapshot(before.view, Date.now()).leases[0]?.eta).toMatchObject({
      typicalMs: 10_000,
      leftMs: 5_000,
    });
    await pool.shrink(lease.entry.id, 2);

    vi.setSystemTime(start + 15_000);
    const after = await pool.stepBudget(-3);
    expect.soft(poolSnapshot(after.view, Date.now()).leases[0]?.eta).toMatchObject({
      typicalMs: 30_000,
      leftMs: 5_000,
    });
  } finally {
    await lease.release();
  }
  expect.soft(state().work?.suite).toEqual([60_000, 60_000, 60_000, 50_000]);
  expect(readUsage(dir)).toMatchObject([
    { threads: 2, measured_ms: 15_000, sampled_held: 50_000, idle: 35_000 },
  ]);
});

it("wf-run passes a lease id to its child, which can lower the live lease", async () => {
  const cli = path.join(dir, "wf-run.cjs");
  await build({
    entryPoints: ["src/wf-run.ts"],
    outfile: cli,
    format: "cjs",
    platform: "node",
    bundle: true,
    target: "node18",
    logLevel: "silent",
  });
  const env = { ...process.env, WF_POOL_DIR: dir, WF_LEASE_ID: "" };
  expect(spawnSync(process.execPath, [cli, "--shrink", "2"], { env }).status).toBe(64);
  expect(spawnSync(process.execPath, [cli, "--shrink", "2", "--", "true"], { env }).status).toBe(
    64,
  );
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "--threads",
      "6",
      "--",
      "sh",
      "-ec",
      'test "$WF_THREADS" = 6; "$1" "$2" --shrink 2; test "$WF_THREADS" = 6',
      "sh",
      process.execPath,
      cli,
    ],
    { env, encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(readUsage(dir)[0]?.threads).toBe(2);
});
