import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { EXPRESS_WINDOW_MS } from "./express-lane.js";
import { Pool, formatEntry, schedule, type PoolEntry, type PoolProbes } from "./pool.js";
import { decide, parseConfig } from "./pool-gate.js";
import { isGroupAlive, isPidAlive } from "./process.js";
import { cleanupDir } from "./test-helpers.js";

const SEC = 1000;
const SRC = path.dirname(fileURLToPath(import.meta.url));
const entry = (id: string, threads: number, extra: Partial<PoolEntry> = {}): PoolEntry => ({
  id,
  pid: 100,
  threads,
  priority: 0,
  label: "",
  cwd: "/",
  session_id: "",
  arrived: 1,
  ...extra,
});
const alive = () => true;
const cfg = { budget: 10, load_threshold: 0, starve_after: 900 };
const NOW = 100 * SEC;

// a full pool: two ordinary leases of 5, and a head of 6 that nothing may pass
const full = (): PoolEntry[] => [entry("a", 5, { started: 0 }), entry("b", 5, { started: 0 })];
const head = entry("head", 6, { priority: 120, arrived: 2 });
const lane = (...w: PoolEntry[]) =>
  schedule({ leases: full(), waiting: [head, ...w] }, cfg, 0, alive, NOW, {}, true);
const ids = (v: ReturnType<typeof schedule>): string[] => v.leases.map(l => l.id);

describe("express lane: schedule", () => {
  it("an express waiter behind a head on a full pool is admitted at once, beyond the budget, for a minute", () => {
    const v = lane(entry("e", 2, { express: true }));
    expect(ids(v)).toContain("e");
    const e = v.leases.find(l => l.id === "e")!;
    expect(e.express_until).toBe(NOW + EXPRESS_WINDOW_MS);
    // not a backfill: it passes the head by no estimate
    expect(e.backfill_for).toBeUndefined();
    expect(v.held).toBe(12);
    expect(v.waiting.map(w => w.id)).toEqual(["head"]);
  });

  it("the same request without the flag waits behind the head", () => {
    expect(ids(lane(entry("e", 2)))).not.toContain("e");
  });

  it("a closed lane (the load leaves no room) admits nobody", () => {
    const v = schedule(
      { leases: full(), waiting: [head, entry("e", 1, { express: true })] },
      cfg,
      0,
      alive,
      NOW,
      {},
      false,
    );
    expect(ids(v)).not.toContain("e");
  });

  it("a request over two threads, or holding a lock, never takes the lane", () => {
    expect(ids(lane(entry("big", 3, { express: true })))).not.toContain("big");
    expect(ids(lane(entry("locked", 1, { express: true, locks: ["port"] })))).not.toContain(
      "locked",
    );
  });

  it("the lane holds two threads at a time: a third express thread waits", () => {
    const v = lane(
      entry("e1", 1, { express: true, arrived: 3 }),
      entry("e2", 1, { express: true, arrived: 4 }),
      entry("e3", 1, { express: true, arrived: 5 }),
    );
    expect(ids(v).filter(i => i.startsWith("e"))).toEqual(["e1", "e2"]);
    expect(v.held).toBe(12);
  });

  it("the lane's two threads are a cap of their own, not only the budget plus two", () => {
    const v = schedule(
      {
        leases: [entry("a", 4, { started: 0 }), entry("b", 4, { started: 0 })],
        waiting: [
          head,
          entry("e1", 2, { express: true, arrived: 3 }),
          entry("e2", 1, { express: true, arrived: 4 }),
        ],
      },
      cfg,
      0,
      alive,
      NOW,
      {},
      true,
    );
    // 8 + 2 + 1 is within the budget plus two, yet the lane holds two threads
    expect(ids(v)).toContain("e1");
    expect(ids(v)).not.toContain("e2");
  });

  it("a lane lease does not move the head's reservation: a short waiter still backfills past it", () => {
    const v = schedule(
      {
        leases: [entry("a", 9, { started: 0, est_ms: 200 * SEC })],
        waiting: [
          entry("e", 2, { express: true, priority: 130, arrived: 2 }),
          entry("head", 10, { priority: 120, arrived: 3 }),
          entry("s", 1, { arrived: 4, est_ms: 30 * SEC }),
        ],
      },
      cfg,
      0,
      alive,
      NOW,
      {},
      true,
    );
    // the head waits for the whole budget: a's end frees it; the express threads are outside that reckoning
    expect(ids(v)).toEqual(["a", "e", "s"]);
    expect(v.leases.find(l => l.id === "s")?.backfill_for).toBe("head");
  });

  it("leases together stay within the budget plus the lane, whatever their age", () => {
    // a lease the lane admitted a minute ago is ordinary: its two threads count, so no lane room is left
    const old = entry("old", 2, { started: 0, express_until: NOW - 1 });
    const v = schedule(
      {
        leases: [entry("a", 8, { started: 0 }), entry("b", 2, { started: 0 }), old],
        waiting: [head, entry("e", 1, { express: true })],
      },
      cfg,
      0,
      alive,
      NOW,
      {},
      true,
    );
    expect(ids(v)).not.toContain("e");
  });

  it("while the window lasts the lane's threads are outside the room the ordinary queue sees; after it they count", () => {
    const base = [entry("a", 9, { started: 0 })];
    const express = entry("e", 2, { express: true, arrived: 2 });
    const ordinary = entry("w", 1, { arrived: 3 });
    const first = schedule(
      { leases: base, waiting: [express, ordinary] },
      cfg,
      0,
      alive,
      NOW,
      {},
      true,
    );
    // 9 + 2 does not fit the budget of 10: the lane takes the express one; the ordinary 1 still fits beside the 9
    expect(ids(first)).toEqual(["a", "e", "w"]);
    // a minute later the express lease is ordinary: 9 + 2 + 1 counts against the budget
    const later = schedule(
      {
        leases: first.leases.filter(l => l.id !== "w"),
        waiting: [entry("w2", 1, { arrived: 4 })],
      },
      cfg,
      0,
      alive,
      NOW + EXPRESS_WINDOW_MS + 1,
      {},
      true,
    );
    expect(ids(later)).toEqual(["a", "e"]);
  });

  it("an express waiter the ordinary pass grants is an ordinary lease, outside the lane", () => {
    const v = schedule(
      { leases: [], waiting: [entry("e", 2, { express: true })] },
      cfg,
      0,
      alive,
      NOW,
      {},
      true,
    );
    expect(v.leases[0].express_until).toBeUndefined();
  });

  it("--status marks an express lease and a waiter", () => {
    const lease = entry("e", 2, { started: NOW - 10 * SEC, express_until: NOW + 50 * SEC });
    expect(formatEntry(lease, 10, NOW, "/home")).toContain("EXPRESS 50s left");
    const after = formatEntry(lease, 10, NOW + 60 * SEC, "/home");
    expect(after).not.toContain("EXPRESS");
    expect(formatEntry(entry("w", 1, { express: true }), 10, NOW, "/home")).toContain(
      "wants 1 threads (express)",
    );
  });
});

describe("express lane: the pool", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) cleanupDir(d);
  });
  const probes = (cpus: number, loadavg: number): PoolProbes => ({
    perfCores: () => 12,
    loadavg: () => loadavg,
    cpuTicks: () => ({ busy: 0, total: 0, cpus }),
    isAlive: isPidAlive,
    isGroupAlive,
  });
  const pool = (cpus: number, loadavg: number): Pool => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pool-express-"));
    dirs.push(dir);
    fs.writeFileSync(
      path.join(dir, "config.yaml"),
      JSON.stringify({ budget: 4, load_threshold: 0 }),
    );
    return new Pool(dir, probes(cpus, loadavg));
  };

  it("takes the lane at once on a full pool with a bigger ask queued ahead, and logs it", async () => {
    const p = pool(16, 1);
    const holder = await p.acquire({ threads: 4 });
    expect(holder.status).toBe("granted");
    const ahead = p.acquire({ threads: 3, priority: 100 }, { waitTimeoutMs: 400 });
    await new Promise(r => setTimeout(r, 100));
    const got = await p.acquire({ threads: 1, express: true }, { waitTimeoutMs: 3000 });
    expect(got.status).toBe("granted");
    if (got.status === "granted") {
      expect(got.waitMs).toBeLessThan(1500);
      expect(got.lease.entry.express_until).toBeGreaterThan(Date.now());
      await got.lease.release();
    }
    expect((await ahead).status).toBe("timeout");
    expect(fs.readFileSync(path.join(p.dir, "pool.log"), "utf8")).toContain("express: pid");
    if (holder.status === "granted") await holder.lease.release();
  });

  it("waits like any request when the load leaves the lane no room (cpus - 4 or more busy)", async () => {
    const p = pool(8, 6);
    const holder = await p.acquire({ threads: 4 });
    const got = await p.acquire({ threads: 1, express: true }, { waitTimeoutMs: 600 });
    expect(got.status).toBe("timeout");
    if (holder.status === "granted") await holder.lease.release();
  });

  it("refuses an express request of more than two threads or with a lock", async () => {
    const p = pool(16, 0);
    await expect(p.acquire({ threads: 3, express: true })).rejects.toThrow(/express request/);
    await expect(p.acquire({ threads: 1, express: true, locks: ["x"] })).rejects.toThrow(
      /express request/,
    );
  });
});

describe("express lane: the gate and wf-run", () => {
  const opts = { wfRun: "/plug/scripts/wf-run", shell: "sh", env: {} as NodeJS.ProcessEnv };
  const gate = (rules: object[], command: string) =>
    decide(command, parseConfig(JSON.stringify({ rules })), opts);

  it("a hit of an express rule wraps with --express; one non-express hit in the command drops it", () => {
    const rules = [
      { match: "hxq lint", threads: 1, express: true },
      { match: "make", threads: 3 },
    ];
    const wrapped = (command: string): string => {
      const d = gate(rules, command);
      if (d.kind !== "wrap") throw new Error(`not wrapped: ${JSON.stringify(d)}`);
      return d.command;
    };
    expect(wrapped("hxq lint a.hx")).toContain("--fail-open --express --threads 1 ");
    expect(wrapped("hxq lint a.hx && make")).toContain("--fail-open --threads 3 ");
    expect(wrapped("hxq lint a.hx && make")).not.toContain("--express");
  });

  it("a rule marks express only with threads of at most two", () => {
    const bad = (rule: object) => () => parseConfig(JSON.stringify({ rules: [rule] }));
    expect(bad({ match: "x", threads: 3, express: true })).toThrow(/express/);
    expect(bad({ match: "x", threads: "1-4", express: true })).toThrow(/express/);
    expect(bad({ match: "x", deny: "no", express: true })).toThrow(/express/);
    expect(bad({ match: "x", threads: 1, express: "yes" })).toThrow(/express/);
    expect(bad({ match: "x", threads: "1-2", express: true })).not.toThrow();
  });

  it("wf-run --express refuses more than two threads, a lock and `budget`", async () => {
    const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-run-bin-")), "wf-run.cjs");
    await build({
      entryPoints: [path.join(SRC, "wf-run.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node18",
      outfile: bin,
      logLevel: "silent",
    });
    for (const args of [
      ["--express", "--threads", "3"],
      ["--express", "--threads", "1-4"],
      ["--express", "--threads", "budget"],
      ["--express", "--lock", "port"],
    ]) {
      const r = spawnSync(process.execPath, [bin, ...args, "--", "true"], {
        env: { ...process.env, WF_POOL_DIR: os.tmpdir() },
        encoding: "utf8",
      });
      expect(r.status, args.join(" ")).toBe(64);
      expect(r.stderr).toContain("--express needs --threads of at most 2 and no --lock");
    }
    cleanupDir(path.dirname(bin));
  });
});
