import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { isGroupAlive, isPidAlive } from "./process.js";
import {
  Pool,
  formatEntry,
  levelPriority,
  schedule,
  type PoolEntry,
  type PoolProbes,
  type PoolState,
} from "./pool.js";
import { InMemoryStorage, cleanupDir, createTestLoader } from "./test-helpers.js";

// ENG-POOL-TASK-PRIORITY-OFFSET: a task session's pool priority = level + the offset of its queue
// line (urgent +20, high +10, normal 0, low -10) + the step's own priority.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) cleanupDir(d);
});
const tmp = (prefix: string): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};
const probes = (): PoolProbes => ({
  perfCores: () => 12,
  loadavg: () => 0,
  cpuTicks: () => ({ busy: 0, total: 0, cpus: 1 }),
  isAlive: isPidAlive,
  isGroupAlive,
});

const QUEUE = `batch_size: 5
tasks:
${["urgent", "high", "normal", "low"]
  .map(
    p =>
      `  - id: T-${p}\n    status: running\n    difficulty: 3\n    priority: ${p}\n    text: x\n`,
  )
  .join("")}`;

function setup(stepPriority?: number) {
  const dir = tmp("wf-pool-");
  fs.writeFileSync(
    path.join(dir, "config.yaml"),
    JSON.stringify({ budget: 10, load_threshold: 0 }),
  );
  const queueFile = path.join(tmp("wf-queue-"), "queue.yaml");
  fs.writeFileSync(queueFile, QUEUE);
  const seen = path.join(dir, "seen");
  const { loader, dir: wfDir } = createTestLoader({
    task: {
      initial: "run",
      states: {
        run: {
          type: "exec",
          command: `cp "${path.join(dir, "pool.json")}" "${seen}"; echo "$WF_PRIORITY" > "${seen}.env"`,
          resource: { threads: 1, ...(stepPriority ? { priority: stepPriority } : {}) },
          on_success: "end",
          on_error: "end",
        },
        end: { terminal: true, outcome: "complete" },
      },
    },
    idle: {
      initial: "idle",
      states: {
        idle: { prompt: "idle", transitions: { done: "end" } },
        end: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(wfDir);
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, loader, new Executor(new Pool(dir, probes())));
  return { dir, engine, storage, queueFile, seen };
}

const entry = (priority: number, extra: Partial<PoolEntry> = {}): PoolEntry => ({
  id: `e${priority}-${Math.random()}`,
  pid: 100,
  threads: 10,
  priority,
  label: "",
  cwd: "/",
  session_id: "",
  arrived: 1,
  ...extra,
});
const cfg = { budget: 10, load_threshold: 0, starve_after: 900 };

describe("the task offset of a pool priority", () => {
  it("a task session takes the offset of its queue line; a child inherits it; an unknown line takes the parent's", async () => {
    const { engine, storage, queueFile } = setup();
    const disp = await engine.start("idle", undefined, undefined, undefined, undefined, {
      queue_file: queueFile,
    });
    const offsetOf = async (task: string, parent?: string) => {
      const s = await engine.start(
        "idle",
        undefined,
        parent ?? disp.sessionId,
        undefined,
        undefined,
        {
          queue_file: queueFile,
          task,
        },
      );
      return s.sessionId;
    };
    const got: Record<string, number | undefined> = {};
    for (const p of ["urgent", "high", "normal", "low"])
      got[p] = storage.read(await offsetOf(`T-${p}`))!.task_offset;
    expect(got).toEqual({ urgent: 20, high: 10, normal: undefined, low: -10 });
    expect(storage.read(disp.sessionId)!.task_offset).toBeUndefined();
    const high = await offsetOf("T-high");
    const child = await engine.start("idle", undefined, high);
    expect(storage.read(child.sessionId)!.task_offset).toBe(10);
    const unknown = await offsetOf("T-nope", high);
    expect(storage.read(unknown)!.task_offset).toBe(10);
  });

  it("a high task's lease (level normal) carries level + 10, WF_PRIORITY the sum with the step's priority", async () => {
    for (const [task, step, want] of [
      ["T-high", 0, 10],
      ["T-low", 0, -10],
      ["T-normal", 0, 0],
      ["T-urgent", 50, 70],
    ] as const) {
      const { dir, engine, queueFile, seen } = setup(step);
      const { sessionId } = await engine.start("task", undefined, undefined, undefined, undefined, {
        queue_file: queueFile,
        task,
      });
      const during = JSON.parse(fs.readFileSync(seen, "utf8")) as PoolState;
      const lease = during.leases.find(e => e.session_id === sessionId)!;
      expect(lease.priority).toBe(want);
      expect(lease.task_offset).toBe(want - step || undefined);
      expect(fs.readFileSync(`${seen}.env`, "utf8").trim()).toBe(String(want));
      expect(dir).toBeTruthy();
    }
  });

  it("orders the pool: a high task before normal and low; a higher level beats a high task; a step at +50 beats a high task", () => {
    const low = entry(levelPriority("normal", 0, -10), { arrived: 1 });
    const normal = entry(levelPriority("normal"), { arrived: 2 });
    const high = entry(levelPriority("normal", 0, 10), { arrived: 3 });
    const first = (...es: PoolEntry[]) =>
      schedule({ leases: [], waiting: es }, cfg, 0, () => true, 1).leases[0];
    expect(first(low, normal, high)).toMatchObject({ id: high.id });
    const highLevelLow = entry(levelPriority("high", 0, -10), { arrived: 9 });
    expect(first(high, highLevelLow)).toMatchObject({ id: highLevelLow.id });
    const land = entry(levelPriority("normal", 50, 0), { arrived: 9 });
    expect(first(high, land)).toMatchObject({ id: land.id });
  });

  it("set_priority keeps the offset of a waiter and the pool_status line shows it", async () => {
    const dir = tmp("wf-pool-");
    fs.writeFileSync(
      path.join(dir, "config.yaml"),
      JSON.stringify({ budget: 10, load_threshold: 0 }),
    );
    const pool = new Pool(dir, probes());
    const holder = await pool.acquire({ threads: 10, label: "holder" });
    const waiter = pool.acquire(
      { threads: 10, priority: 10, level: "normal", taskOffset: 10, sessionId: "s1", label: "w" },
      { pollMs: 20 },
    );
    for (let i = 0; i < 100; i++) {
      const s = JSON.parse(fs.readFileSync(path.join(dir, "pool.json"), "utf8")) as PoolState;
      if (s.waiting.length) break;
      await new Promise(r => setTimeout(r, 20));
    }
    expect(await pool.reprioritize(new Set(["s1"]), "urgent")).toBe(1);
    const s = JSON.parse(fs.readFileSync(path.join(dir, "pool.json"), "utf8")) as PoolState;
    expect(s.waiting[0]).toMatchObject({ priority: 210, level: "urgent", task_offset: 10 });
    expect(formatEntry(s.waiting[0], 10, Date.now(), "/", {})).toContain("prio 210 urgent+10");
    if (holder.status === "granted") await holder.lease.release();
    const got = await waiter;
    if (got.status === "granted") await got.lease.release();
  });
});
