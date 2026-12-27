// ENG-QUEUE-RESERVE-SLOTS: the header's `reserve_slots: N` lets up to N lines run above `batch_size`, admitted only
// for an answered human wait or an `urgent` pending line; the ordinary window fills first, `0` / absent changes nothing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Engine } from "./engine.js";
import {
  describeQueue,
  explainLines,
  formatPickSummary,
  formatTask,
  parseQueue,
  planPick,
  RESERVE_WHY,
  readQueue,
  setQueueHeaderKey,
  takeAwaiting,
  QUEUE_EXIT,
} from "./queue.js";
import { cleanupDir, createTestEngine } from "./test-helpers.js";
import { formatQueueNext } from "./tools.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-reserve-")));
  dirs.push(d);
  return d;
};

interface L {
  readonly id: string;
  readonly status?: string;
  readonly priority?: string;
  readonly answered?: boolean;
  readonly touches?: string;
}
const lineYaml = (l: L): string =>
  `  - id: ${l.id}\n    status: ${l.status ?? "pending"}\n    difficulty: 3\n    touches: ${l.touches ?? `src/${l.id}`}\n` +
  (l.priority ? `    priority: ${l.priority}\n` : "") +
  (l.status === "awaiting"
    ? `    human_wait:\n      since: 2026-11-01T10:00:00.000Z\n      session: s-${l.id}\n      state: hold\n${l.answered ? "      answered: 2026-11-02T10:00:00.000Z\n      route: go\n" : ""}`
    : "") +
  `    text: x\n`;
const queueOf = (head: string, lines: readonly L[]) =>
  parseQueue(`${head}tasks:\n${lines.map(lineYaml).join("")}`, path.join(tmp(), "queue.yaml"));
const running = (...ids: string[]): L[] => ids.map(id => ({ id, status: "running" }));
const pick = (q: ReturnType<typeof parseQueue>) => planPick(q);
const ids = (q: ReturnType<typeof parseQueue>) => pick(q).admitted.map(a => a.id);

describe("reserve_slots: who takes a slot above the window", () => {
  const FULL = [...running("R1", "R2", "R3")];

  it("an answered wait is admitted into the reserve of a full window, marked `reserve`", () => {
    const q = queueOf("batch_size: 3\nreserve_slots: 1\n", [
      ...FULL,
      { id: "W", status: "awaiting", answered: true },
    ]);
    const r = pick(q);
    expect(r.admitted.map(a => [a.id, a.resume, a.reserve])).toEqual([["W", "s-W", true]]);
    expect(formatTask(r.admitted[0])).toMatch(/\tresume=s-W\treserve$/u);
    expect(formatQueueNext({ ...r, dryRun: false }, false)).toContain("| reserve | resume: s-W");
  });

  it("without reserve_slots the same answered wait waits for a free slot", () => {
    const q = queueOf("batch_size: 3\n", [
      ...FULL,
      { id: "W", status: "awaiting", answered: true },
    ]);
    expect(ids(q)).toEqual([]);
    expect(pick(q).awaiting).toEqual(["W (answered go, resumes first)"]);
  });

  it("an urgent pending line is admitted into the reserve, a high one is not", () => {
    const urgent = queueOf("batch_size: 3\nreserve_slots: 1\n", [
      ...FULL,
      { id: "U", priority: "urgent" },
    ]);
    expect(pick(urgent).admitted.map(a => [a.id, a.reserve])).toEqual([["U", true]]);
    expect(formatTask(pick(urgent).admitted[0])).toMatch(/\treserve$/u);
    expect(formatQueueNext({ ...pick(urgent), dryRun: false }, false)).toContain(" | reserve");
    const high = queueOf("batch_size: 3\nreserve_slots: 1\n", [
      ...FULL,
      { id: "H", priority: "high" },
    ]);
    expect(ids(high)).toEqual([]);
    expect(pick(high).reasons).toEqual([{ id: "H", why: RESERVE_WHY }]);
    expect(RESERVE_WHY).toBe("not admitted: reserve is for answered/urgent lines");
    expect(explainLines(pick(high).reasons, true)).toEqual([`  H: ${RESERVE_WHY}`]);
  });

  it("normal and low lines never take a reserve slot", () => {
    const q = queueOf("batch_size: 3\nreserve_slots: 2\n", [
      ...FULL,
      { id: "N" },
      { id: "L", priority: "low" },
    ]);
    expect(ids(q)).toEqual([]);
  });

  it("an urgent line that fits the ordinary window is not marked reserve", () => {
    const q = queueOf("batch_size: 3\nreserve_slots: 1\n", [
      ...running("R1", "R2"),
      { id: "U", priority: "urgent" },
    ]);
    expect(pick(q).admitted.map(a => [a.id, a.reserve])).toEqual([["U", undefined]]);
  });

  it("the reserve holds at most N running lines above the window, the other pick rules unchanged", () => {
    const two = queueOf("batch_size: 3\nreserve_slots: 2\n", [
      ...FULL,
      { id: "U1", priority: "urgent" },
      { id: "U2", priority: "urgent" },
      { id: "U3", priority: "urgent" },
    ]);
    expect(ids(two)).toEqual(["U1", "U2"]);
    expect(pick(two).reasons).toEqual([{ id: "U3", why: "window full" }]);
    // an urgent line that overlaps a running line is refused in the reserve as it is outside it
    const overlap = queueOf("batch_size: 3\nreserve_slots: 1\n", [
      ...FULL,
      { id: "U", priority: "urgent", touches: "src/R1" },
    ]);
    expect(ids(overlap)).toEqual([]);
    expect(pick(overlap).reasons[0]?.why).toMatch(/^overlaps R1/u);
    // an `after:` that is not done refuses it too
    const waiting = parseQueue(
      `batch_size: 3\nreserve_slots: 1\ntasks:\n${FULL.map(lineYaml).join("")}${lineYaml({ id: "U", priority: "urgent" })}    after: [ R1 ]\n`,
      path.join(tmp(), "queue.yaml"),
    );
    expect(pick(waiting).reasons[0]?.why).toMatch(/^after: R1/u);
  });

  it("the ordinary window fills first: a normal line takes the free ordinary slot, then the urgent one the reserve", () => {
    const q = queueOf("batch_size: 3\nreserve_slots: 1\n", [
      ...running("R1", "R2"),
      { id: "N" },
      { id: "U", priority: "urgent" },
      { id: "U2", priority: "urgent" },
    ]);
    // urgent lines come first in the pick's order: U fills the ordinary slot, U2 the reserve, N waits
    expect(pick(q).admitted.map(a => [a.id, a.reserve])).toEqual([
      ["U", undefined],
      ["U2", true],
    ]);
    expect(pick(q).reasons).toEqual([{ id: "N", why: "window full" }]);
  });

  it("an answered line takes the ordinary slot first, the reserve after it", () => {
    const q = queueOf("batch_size: 3\nreserve_slots: 1\n", [
      ...running("R1", "R2"),
      { id: "A", status: "awaiting", answered: true },
      { id: "B", status: "awaiting", answered: true },
    ]);
    expect(pick(q).admitted.map(a => [a.id, a.reserve])).toEqual([
      ["A", undefined],
      ["B", true],
    ]);
  });
});

describe("reserve_slots: the count is what matters", () => {
  const REST = [{ id: "P" }];
  it("a line ending above the window frees the reserve, not an ordinary slot; the ordinary line enters once the count is below the window", () => {
    const head = "batch_size: 3\nreserve_slots: 1\n";
    // 3 ordinary + 1 in reserve: nothing for a normal line
    expect(ids(queueOf(head, [...running("A", "B", "C", "U"), ...REST]))).toEqual([]);
    // the reserve line ends: 3 run, the window is full, the reserve is free again (a normal line still waits)
    expect(ids(queueOf(head, [...running("A", "B", "C"), ...REST]))).toEqual([]);
    expect(
      ids(queueOf(head, [...running("A", "B", "C"), { id: "U", priority: "urgent" }])),
    ).toEqual(["U"]);
    // an ordinary line ends instead: two run, the ordinary line is admitted into the freed ordinary slot
    expect(ids(queueOf(head, [...running("A", "B"), ...REST]))).toEqual(["P"]);
    // a line of the window ends while the reserve line runs: 3 run, the window is full
    expect(ids(queueOf(head, [...running("A", "B", "U"), ...REST]))).toEqual([]);
  });

  it("reserve_slots 0, absent or not a whole number changes nothing", () => {
    const lines = [
      ...running("R1", "R2", "R3"),
      { id: "U", priority: "urgent" },
      { id: "W", status: "awaiting", answered: true },
    ];
    for (const head of [
      "batch_size: 3\n",
      "batch_size: 3\nreserve_slots: 0\n",
      "batch_size: 3\nreserve_slots: x\n",
      "batch_size: 3\nreserve_slots: -1\n",
    ]) {
      const q = queueOf(head, lines);
      expect(q.reserveSlots).toBe(0);
      expect(ids(q)).toEqual([]);
      expect(pick(q).reasons).toEqual([{ id: "U", why: "window full" }]);
      expect(pick(q).reserveSlots).toBeUndefined();
      expect(formatPickSummary({ ...pick(q), dryRun: false }, false)).not.toContain("(+");
      expect(describeQueue(q).reserveSlots).toBeUndefined();
    }
  });

  it("window 0 admits urgent work and explains why ordinary priorities wait", () => {
    const head = "batch_size: 0\nreserve_slots: 1\n";
    for (const priority of ["high", "normal", "low"]) {
      const ordinary = pick(queueOf(head, [{ id: "P", priority }]));
      // only the window keeps it out: a pause, though the reserve is open
      expect(ordinary.code).toBe(QUEUE_EXIT.PAUSED);
      expect(explainLines(ordinary.reasons, true)).toEqual([`  P: ${RESERVE_WHY}`]);
    }
    const r = pick(queueOf(head, [{ id: "U", priority: "urgent" }]));
    expect(r.admitted.map(a => [a.id, a.reserve])).toEqual([["U", true]]);
    expect(formatPickSummary({ ...r, dryRun: false }, true)).toContain(
      "ordinary lines paused; answered waits and urgent lines use the reserve",
    );
    expect(ids(queueOf(head, [...running("R"), { id: "U", priority: "urgent" }]))).toEqual([]);
  });

  it("window and reserve 0 fully pause the pick", () => {
    for (const head of ["batch_size: 0\n", "batch_size: 0\nreserve_slots: 0\n"]) {
      const r = pick(queueOf(head, [{ id: "U", priority: "urgent" }]));
      expect(r.admitted).toEqual([]);
      expect(r.code).toBe(QUEUE_EXIT.PAUSED);
      expect(r.reasons).toEqual([{ id: "U", why: "paused (batch_size 0)" }]);
      expect(formatPickSummary({ ...r, dryRun: false }, true)).toContain("window 0 — paused");
    }
  });

  it("window 0 resumes an answered wait through the reserve, including direct take", async () => {
    const head = "batch_size: 0\nreserve_slots: 1\n";
    const line = { id: "W", status: "awaiting", answered: true };
    const q = queueOf(head, [line, { id: "U", priority: "urgent" }]);
    expect(pick(q).admitted.map(a => [a.id, a.resume, a.reserve])).toEqual([["W", "s-W", true]]);
    const file = path.join(tmp(), "queue.yaml");
    fs.writeFileSync(file, `${head}tasks:\n${lineYaml(line)}`);
    expect(await takeAwaiting(file, "W", "s-W")).toBe("taken");
    fs.writeFileSync(file, `batch_size: 0\nreserve_slots: 0\ntasks:\n${lineYaml(line)}`);
    expect(await takeAwaiting(file, "W", "s-W")).toBe("full");
  });

  it("the window ignored (describeQueue) marks nothing reserve, and the summary names the reserve", () => {
    const q = queueOf("batch_size: 1\nreserve_slots: 1\n", [...running("R"), { id: "N" }]);
    expect(describeQueue(q).reserveSlots).toBe(1);
    expect(describeQueue(q).lines.find(l => l.id === "N")?.reason).toBe("ready");
    const text = formatPickSummary({ ...pick(q), dryRun: false }, false);
    expect(text).toContain("batch_size 1 (+1 reserve), running 1");
    expect(text).toContain("nothing admitted");
  });
});

describe("reserve_slots: the header key", () => {
  it("is set, changed and removed under the lock, a bad value refused", async () => {
    const file = path.join(tmp(), "queue.yaml");
    fs.writeFileSync(file, "batch_size: 2\ntasks: []\n");
    expect((await setQueueHeaderKey(file, "reserve_slots", 1)).to).toBe(1);
    expect(readQueue(file).reserveSlots).toBe(1);
    expect((await setQueueHeaderKey(file, "reserve_slots", 0)).from).toBe("1");
    expect(readQueue(file).reserveSlots).toBe(0);
    await setQueueHeaderKey(file, "reserve_slots", null);
    expect(fs.readFileSync(file, "utf8")).not.toContain("reserve_slots");
    await expect(setQueueHeaderKey(file, "reserve_slots", -1)).rejects.toThrow(/whole number ≥ 0/u);
    await expect(setQueueHeaderKey(file, "reserve_slots", "1")).rejects.toThrow(
      /whole number ≥ 0/u,
    );
  });
});

describe("reserve_slots: a resumed session's pool priority", () => {
  const WF = {
    look: {
      name: "look",
      initial: "work",
      states: {
        work: { prompt: "work", transitions: { done: "hold" } },
        hold: {
          prompt: "the owner looks",
          human: { question: "Look", show: [], answer_key: "owner_words", passes: ["go"] },
          transitions: { go: "done", fix: "hold" },
        },
        done: { terminal: true, outcome: "complete" },
      },
    },
  };
  it("takes the urgent task offset (+20) when it leaves its human wait", async () => {
    const d = tmp();
    const queue = path.join(d, "queue.yaml");
    fs.writeFileSync(
      queue,
      "batch_size: 1\ntasks:\n  - id: A\n    status: running\n    difficulty: 3\n    priority: low\n    text: x\n",
    );
    const t = createTestEngine(WF);
    const engine: Engine = t.engine;
    const s = await engine.start("look", undefined, undefined, d, undefined, {
      task: "A",
      queue_file: queue,
    });
    expect(t.storage.read(s.sessionId)?.task_offset).toBe(-10);
    await engine.transition(s.sessionId, "done");
    expect(t.storage.read(s.sessionId)?.task_offset).toBe(-10);
    await engine.answer(s.sessionId, "go", "ok");
    await engine.transition(s.sessionId, "go");
    expect(t.storage.read(s.sessionId)?.task_offset).toBe(20);
  });
});
