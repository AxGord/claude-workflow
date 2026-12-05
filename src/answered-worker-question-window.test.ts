// A move out of an answered human wait taken before the pick resumed it (a driver that took the route at once) takes a
// slot only where the pick would: the window, then the reserve; a full window refuses the move and the line stays awaiting.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addQueueLine, markQueue, pickQueue, readQueue } from "./queue.js";
import { cleanupDir, createTestEngine } from "./test-helpers.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const WF = {
  ask: {
    name: "ask",
    initial: "work",
    max_transitions: 50,
    states: {
      work: {
        prompt: "work",
        max_visits: 3,
        on_exhausted: "blocked",
        transitions: { stuck: "worker_question" },
      },
      worker_question: {
        prompt: "the worker asks the owner",
        max_visits: 6,
        on_exhausted: "blocked",
        human: {
          question: "{{context.task}}: the worker asks",
          answer_key: "worker_answer",
          passes: ["close"],
        },
        transitions: { answer: "extra_fix", close: "blocked" },
      },
      extra_fix: { prompt: "the same worker continues", transitions: { done: "end" } },
      blocked: { terminal: true, outcome: "fail" },
      end: { terminal: true, outcome: "complete" },
    },
  },
};

async function setup(header: string): Promise<{
  t: ReturnType<typeof createTestEngine>;
  q: string;
  sid: string;
}> {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wf-answered-window-"));
  dirs.push(d);
  const r = path.join(d, "repo");
  fs.mkdirSync(r);
  spawnSync("git", ["-C", r, "init", "-q"]);
  const q = path.join(d, "queue.yaml");
  fs.writeFileSync(q, `${header}\ntasks: []\n`);
  for (const id of ["A", "B"])
    await addQueueLine(q, {
      id,
      status: "pending",
      difficulty: 3,
      touches: [`src/${id}`],
      text: `line ${id}`,
    });
  await markQueue(q, "A", "running", undefined, { force: "test" });
  const t = createTestEngine(WF);
  const s = await t.engine.start("ask", undefined, undefined, r, undefined, {
    task: "A",
    queue_file: q,
  });
  await t.engine.transition(s.sessionId, "stuck");
  expect(statusOf(q, "A")).toBe("awaiting");
  return { t, q, sid: s.sessionId };
}

const statusOf = (q: string, id: string): string | undefined =>
  readQueue(q).lines.find(l => l.id === id)?.status;
const runningOf = (q: string): string[] =>
  readQueue(q)
    .lines.filter(l => l.status === "running")
    .map(l => l.id);

describe("an answered worker question and the window", () => {
  it("a move out taken before a pick is refused while the window is full, and runs once a slot frees", async () => {
    const { t, q, sid } = await setup("batch_size: 1");
    // the freed slot is taken by B: the window (1) is full again
    expect((await pickQueue(q)).admitted.map(a => a.id)).toEqual(["B"]);
    // the owner answers; the reply says the line waits for a free slot
    const note = (await t.engine.answer(sid, "answer", "use the left one")).note;
    expect(note).toMatch(/resumes on the next free slot/u);
    // the old driver takes the route at once, with no pick between: refused, nothing written
    await expect(t.engine.transition(sid, "answer")).rejects.toThrow(/window .* is full/u);
    expect(runningOf(q)).toEqual(["B"]);
    expect(statusOf(q, "A")).toBe("awaiting");
    expect(t.engine.getStatus(sid).currentStateName).toBe("worker_question");
    // B lands: the slot is free, the same move now runs the line
    await markQueue(q, "B", "done");
    await t.engine.transition(sid, "answer");
    expect(runningOf(q)).toEqual(["A"]);
    expect(t.engine.getStatus(sid).currentStateName).toBe("extra_fix");
  });

  it("an answered line takes a reserve slot above the full window, never more", async () => {
    const { t, q, sid } = await setup("batch_size: 1\nreserve_slots: 1");
    expect((await pickQueue(q)).admitted.map(a => a.id)).toEqual(["B"]);
    await t.engine.answer(sid, "answer", "go");
    await t.engine.transition(sid, "answer");
    const queue = readQueue(q);
    expect(runningOf(q).sort()).toEqual(["A", "B"]);
    expect(runningOf(q).length).toBeLessThanOrEqual(queue.batchSize + queue.reserveSlots);
  });

  it("a paused queue (batch_size 0) refuses the move out of an answered wait", async () => {
    const { t, q, sid } = await setup("batch_size: 0");
    await t.engine.answer(sid, "answer", "go");
    await expect(t.engine.transition(sid, "answer")).rejects.toThrow(/window .* is full/u);
    expect(statusOf(q, "A")).toBe("awaiting");
  });

  it("a queue that cannot be written (lock held) refuses the move: the session stays at the wait, the line awaiting", async () => {
    const { t, q, sid } = await setup("batch_size: 2");
    await t.engine.answer(sid, "answer", "go");
    vi.spyOn(lockfile, "lock").mockRejectedValue(new Error("ELOCKED"));
    await expect(t.engine.transition(sid, "answer")).rejects.toThrow(/could not be written/u);
    vi.restoreAllMocks();
    expect(statusOf(q, "A")).toBe("awaiting");
    expect(t.engine.getStatus(sid).currentStateName).toBe("worker_question");
    // the same route, once the queue can be written, runs the line
    await t.engine.transition(sid, "answer");
    expect(statusOf(q, "A")).toBe("running");
    expect(t.engine.getStatus(sid).currentStateName).toBe("extra_fix");
  });

  it("an unreadable queue refuses the move out of an answered wait", async () => {
    const { t, q, sid } = await setup("batch_size: 2");
    await t.engine.answer(sid, "answer", "go");
    const good = fs.readFileSync(q, "utf8");
    fs.writeFileSync(q, "tasks: [: not yaml\n");
    await expect(t.engine.transition(sid, "answer")).rejects.toThrow(/could not be written/u);
    expect(t.engine.getStatus(sid).currentStateName).toBe("worker_question");
    fs.writeFileSync(q, good);
    expect(statusOf(q, "A")).toBe("awaiting");
  });

  it("a task with no queue_file, or whose queue file is gone, still takes the move", async () => {
    const t = createTestEngine(WF);
    const s = await t.engine.start("ask", undefined, undefined, undefined, undefined, {
      task: "A",
    });
    await t.engine.transition(s.sessionId, "stuck");
    await t.engine.answer(s.sessionId, "answer", "go");
    await t.engine.transition(s.sessionId, "answer");
    expect(t.engine.getStatus(s.sessionId).currentStateName).toBe("extra_fix");

    const { t: t2, q, sid } = await setup("batch_size: 2");
    await t2.engine.answer(sid, "answer", "go");
    fs.rmSync(q);
    await t2.engine.transition(sid, "answer");
    expect(t2.engine.getStatus(sid).currentStateName).toBe("extra_fix");
  });
});
