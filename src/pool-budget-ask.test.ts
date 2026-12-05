import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Executor } from "./executor.js";
import { Pool, budgetAsk, type PoolProbes, type PoolState } from "./pool.js";
import { isGroupAlive, isPidAlive } from "./process.js";
import { cleanupDir } from "./test-helpers.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) cleanupDir(d);
});

function poolDir(config: object): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pool-ask-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "config.yaml"), JSON.stringify(config));
  return dir;
}

const probes: PoolProbes = {
  perfCores: () => 12,
  loadavg: () => 0,
  cpuTicks: () => ({ busy: 0, total: 0, cpus: 1 }),
  isAlive: isPidAlive,
  isGroupAlive,
};

// the threads the exec's lease held, read from pool.json by the leased command itself
async function leasedBy(dir: string, threads: "budget" | { min: number; max: "budget" }) {
  const seen = path.join(dir, "seen");
  const r = await new Executor(new Pool(dir, probes)).execute(
    {
      type: "exec",
      command: `cp "${path.join(dir, "pool.json")}" "${seen}"`,
      resource: { threads },
    },
    {},
  );
  expect(r.exit_code).toBe(0);
  return (JSON.parse(fs.readFileSync(seen, "utf8")) as PoolState).leases.map(l => l.threads);
}

describe("a budget ask is a share of the budget", () => {
  it("budgetAsk: the share rounded down, at least 1, at most the budget; a share of 1 is the whole budget", () => {
    expect(budgetAsk({ budget: 14 })).toBe(10);
    expect(budgetAsk({ budget: 14, budget_ask_share: 0.5 })).toBe(7);
    expect(budgetAsk({ budget: 14, budget_ask_share: 1 })).toBe(14);
    expect(budgetAsk({ budget: 1 })).toBe(1);
    expect(budgetAsk({ budget: 2, budget_ask_share: 0.1 })).toBe(1);
  });

  it("config.yaml: budget_ask_share defaults to 0.75, is read, and a value outside (0, 1] throws", () => {
    const dir = poolDir({ budget: 8 });
    expect(new Pool(dir, probes).config().budget_ask_share).toBe(0.75);
    fs.writeFileSync(path.join(dir, "config.yaml"), JSON.stringify({ budget_ask_share: 0.5 }));
    expect(new Pool(dir, probes).config().budget_ask_share).toBe(0.5);
    for (const bad of [0, 1.5, -1, "half"]) {
      fs.writeFileSync(path.join(dir, "config.yaml"), JSON.stringify({ budget_ask_share: bad }));
      expect(() => new Pool(dir, probes).config()).toThrow(/budget_ask_share must be/);
    }
  });

  it("an exec's threads: budget leases the share, not the whole budget; a share of 1 lifts the clamp", async () => {
    expect(await leasedBy(poolDir({ budget: 14, load_threshold: 0 }), "budget")).toEqual([10]);
    expect(
      await leasedBy(poolDir({ budget: 14, load_threshold: 0, budget_ask_share: 0.5 }), "budget"),
    ).toEqual([7]);
    expect(
      await leasedBy(poolDir({ budget: 14, load_threshold: 0, budget_ask_share: 1 }), "budget"),
    ).toEqual([14]);
  });

  it("a flexible max: budget is clamped the same way, an explicit number is not", async () => {
    const dir = poolDir({ budget: 14, load_threshold: 0 });
    expect(await leasedBy(dir, { min: 2, max: "budget" })).toEqual([10]);
    const r = await new Executor(new Pool(dir, probes)).execute(
      {
        type: "exec",
        command: 'printf "%s" "$WF_THREADS"',
        resource: { threads: 13 },
      },
      {},
    );
    expect(r.stdout).toBe("13");
  });
});
