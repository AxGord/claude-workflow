import { expect, it, vi } from "vitest";
import type { QueueView, SessionRow } from "../types/index.js";
import { nodeText, paneTree } from "../hooks/pane-view.js";
import { createTestEngine } from "./test-helpers.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

it("an answered driverless human wait moves or tells main which route to take", async () => {
  const { parseSession, queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
    parseSession: (text: string) => { row: SessionRow | null } | null;
    queueView: (file: string, api: unknown, now: number) => QueueView;
  };
  const { engine, storage } = createTestEngine({
    review: {
      initial: "work",
      states: {
        work: { prompt: "Prepare", transitions: { ready: "present" } },
        present: {
          prompt: "Present choices",
          human: { question: "Queue it?" },
          transitions: { queue: "queued" },
        },
        queued: { terminal: true, outcome: "complete" },
      },
    },
  });
  const { sessionId } = await engine.start("review");
  await engine.transition(sessionId, "ready");
  await engine.answer(sessionId, "queue", "yes");
  const session = storage.read(sessionId)!;
  expect(session.agent_id).toBeUndefined();
  expect(session.human_wait?.answer?.route).toBe("queue");
  const row = parseSession(JSON.stringify(session))!.row!;
  const pane = nodeText(
    paneTree({
      snapshot: {
        at: Date.now(),
        sessions: [row],
        queue: null,
        lands: [],
        recent: 0,
        days: {},
        error: "",
      },
      tab: "plan",
      expanded: sessionId,
      folded: [],
      now: Date.now(),
      columns: 120,
      rows: 60,
      poolCounts: null,
      pool: null,
    }),
  );
  const render = (queue: QueueView | null, columns: number, rows = 60) =>
    nodeText(
      paneTree({
        snapshot: {
          at: Date.now(),
          sessions: [row],
          queue,
          lands: [],
          recent: 0,
          days: {},
          error: "",
        },
        tab: "plan",
        expanded: "",
        folded: [],
        now: Date.now(),
        columns,
        rows,
        poolCounts: null,
        pool: null,
      }),
    );
  // The warning survives clipping and the single-task view's most compact height.
  expect(render(null, 32, 8)).toContain("main: transition queue");
  const queue = queueView(
    "/queue.yaml",
    {
      batchSize: 1,
      lines: [{ id: "TASK", status: "running", difficulty: "3", exclusive: false, paused: false }],
    },
    Date.now(),
  );
  // The default Plan tab shows even an untagged driverless session with a queue present.
  expect(render(queue, 32)).toContain("main: transition queue");
  const state = session.stack[session.active_frame]?.current_state;
  console.log(
    `answer route=queue; state=${state}; linked driver=${session.agent_id ?? "none"}\nplan pane:\n${pane}`,
  );
  expect(state === "queued" || /main: transition queue/i.test(pane)).toBe(true);
  const parsed = (change: object) => parseSession(JSON.stringify({ ...session, ...change }))!.row!;
  expect(parsed({ agent_id: "driver" }).answerRoute).toBeUndefined();
  expect(parsed({ suspended_at: new Date().toISOString() }).answerRoute).toBeUndefined();
  expect(
    parsed({ human_wait: { ...session.human_wait, state: "old" } }).answerRoute,
  ).toBeUndefined();
  expect(
    parsed({ human_wait: { ...session.human_wait, answer: undefined } }).answerRoute,
  ).toBeUndefined();
  await engine.transition(sessionId, "queue");
  expect(parseSession(JSON.stringify(storage.read(sessionId)))!.row?.answerRoute).toBeUndefined();
});

it("shows routes for answered child and other root sessions in a narrow single-task pane", () => {
  const base: SessionRow = {
    id: "main",
    parent: "",
    workflow: "a-long-main-workflow",
    state: "working",
    tag: "",
    since: Date.now(),
    isWorking: false,
    agent: "",
    visit: 1,
    recent: [],
    next: [],
  };
  const sessions: SessionRow[] = [
    base,
    {
      ...base,
      id: "child",
      parent: "main",
      workflow: "a-long-child-workflow",
      state: "present",
      answerRoute: "queue",
    },
    {
      ...base,
      id: "other",
      workflow: "a-long-other-workflow",
      state: "present",
      answerRoute: "approve",
    },
  ];
  const pane = nodeText(
    paneTree({
      snapshot: {
        at: Date.now(),
        sessions,
        queue: null,
        lands: [],
        recent: 0,
        days: {},
        error: "",
      },
      tab: "plan",
      expanded: "",
      folded: [],
      now: Date.now(),
      columns: 32,
      rows: 60,
      poolCounts: null,
      pool: null,
    }),
  );
  expect(pane).toContain("main: transition queue");
  expect(pane).toContain("main: transition approve");
});
