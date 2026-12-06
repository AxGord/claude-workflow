import { describe, it, expect } from "vitest";
import { schedule, overruns, type PoolEntry } from "./pool.js";

const SEC = 1000;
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

describe("headAt: a cpu overrun of a lease inside its estimate does not make its end unknown", () => {
  it("a short waiter backfills past a head waiting for a lease whose tree briefly exceeds its threads", () => {
    const now = 10 * SEC;
    // 4 threads leased, estimated 100s, started at 0; its tree runs 12 cpus (an overrun)
    const lease = entry("lease", 4, { started: 0, est_ms: 100 * SEC });
    // needs 8: only the lease's end frees enough, expected at 100s
    const head = entry("head", 8, { arrived: 2, est_ms: 60 * SEC });
    // fits the 6 free threads, ends at 10s + 30s = 40s, before the head's start at 100s
    const small = entry("small", 2, { arrived: 3, est_ms: 30 * SEC });
    const runs = { lease: 12 };
    expect(overruns(lease, { budget: 10, runs })).toBe(true);

    const v = schedule({ leases: [lease], waiting: [head, small] }, cfg, 12, alive, now, runs);

    // a mean-sized honest ask is not punished: small backfills for the head
    expect(v.leases.map(l => l.id)).toContain("small");
    expect(v.leases.find(l => l.id === "small")?.backfill_for).toBe("head");
  });

  it("a lease past its estimate still ends at an unknown time: nothing backfills past the head", () => {
    const now = 120 * SEC;
    // estimated 100s, started at 0: 20s past it, tree within its threads (no overrun)
    const lease = entry("lease", 4, { started: 0, est_ms: 100 * SEC });
    const head = entry("head", 8, { arrived: 2, est_ms: 60 * SEC });
    const small = entry("small", 2, { arrived: 3, est_ms: 30 * SEC });
    const runs = { lease: 4 };
    expect(overruns(lease, { budget: 10, runs })).toBe(false);

    const v = schedule({ leases: [lease], waiting: [head, small] }, cfg, 4, alive, now, runs);

    expect(v.leases.map(l => l.id)).not.toContain("small");
  });

  it("a head's end is the estimate even while the tree overruns, so a waiter ending after it stays behind", () => {
    const now = 10 * SEC;
    const lease = entry("lease", 4, { started: 0, est_ms: 100 * SEC });
    const head = entry("head", 8, { arrived: 2, est_ms: 60 * SEC });
    // ends at 10s + 200s, after the head's start at 100s
    const long = entry("long", 2, { arrived: 3, est_ms: 200 * SEC });
    const runs = { lease: 12 };

    const v = schedule({ leases: [lease], waiting: [head, long] }, cfg, 12, alive, now, runs);

    expect(v.leases.map(l => l.id)).not.toContain("long");
  });
});
