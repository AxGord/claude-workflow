import { describe, expect, it, vi } from "vitest";
import { describeQueue, parseQueue } from "./queue.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

describe("Next keeps only five pending picks", () => {
  it("puts the remaining 174 admissible lines in Waiting", async () => {
    const lines = Array.from(
      { length: 179 },
      (_, i) =>
        `  - id: ITEM-${i + 1}\n    status: pending\n    difficulty: 3\n    touches: [ item-${i + 1} ]\n    text: item ${i + 1}\n`,
    ).join("");
    const queue = parseQueue(`batch_size: 4\ntasks:\n${lines}`, "/tmp/pane-repro-queue.yaml");
    const api = JSON.parse(JSON.stringify(describeQueue(queue))) as unknown;
    const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
      queueView: (file: string, api: unknown) => { pending: number };
    };
    const { planLayout } = (await import("../hooks/pane-view.ts")) as unknown as {
      planLayout: (view: unknown) => {
        next: { ids: string[] }[];
        waiting: { ids: string[] }[];
        nextPending: number;
        waitingCount: number;
      };
    };
    const view = queueView("/tmp/pane-repro-queue.yaml", api);
    const layout = planLayout(view);
    const next = layout.next.flatMap(group => group.ids);
    const waiting = layout.waiting.flatMap(group => group.ids);

    expect(next).toEqual(Array.from({ length: 5 }, (_, i) => `ITEM-${i + 1}`));
    expect(waiting).toEqual(Array.from({ length: 174 }, (_, i) => `ITEM-${i + 6}`));
    expect(layout.nextPending + layout.waitingCount).toBe(view.pending);
    expect(new Set([...next, ...waiting]).size).toBe(179);
  });
});
