import { expect, it, vi } from "vitest";
import { describeQueue, parseQueue, type QueueLineView } from "./queue.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));
const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
  queueView: (
    file: string,
    api: { batchSize: number; lines: QueueLineView[] },
    now: number,
  ) => { pending: number; parked?: unknown[] };
};
const { nodeText, paneTree } = (await import("../hooks/pane-view.ts")) as {
  nodeText: (node: unknown) => string;
  paneTree: (input: unknown) => unknown;
};

it("counts parked pending lines separately in the pane header", () => {
  const tasks = [
    { id: "READY" },
    { id: "WAIT", after: ["READY"] },
    { id: "PARKED", parked: true },
    { id: "MODEL", model: "—" },
  ].map(task => ({ status: "pending", repo: "/tmp", touches: [`src/${task.id}.ts`], ...task }));
  const file = "/tmp/pane-queue.yaml";
  const api = describeQueue(parseQueue(JSON.stringify({ batch_size: 3, tasks }), file));
  const queue = queueView(file, api, 0);
  const render = (tab: "plan" | "waiting") =>
    nodeText(
      paneTree({
        snapshot: { at: 0, sessions: [], queue, lands: [], recent: 0, days: {}, error: "" },
        tab,
        expanded: "",
        folded: ["parked"],
        now: 0,
        columns: 120,
        rows: 60,
        poolCounts: null,
        pool: null,
      }),
    );
  const header = render("plan");
  expect(queue.pending + (queue.parked?.length ?? 0)).toBe(tasks.length);
  expect(header).toContain("pending 2 · parked 2");
  expect(header).not.toMatch(/pending \d+ \(/);
  expect(render("waiting")).toContain("Parked 2");
});
