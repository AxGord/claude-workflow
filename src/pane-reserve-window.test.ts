// ENG-QUEUE-RESERVE-SLOTS: the plan pane's window reads `3/3+1` with a reserve (the same text the `claude plugin test`
// pin in hooks/plan-pane.test.tsx draws, kept here too because that runner is skipped without `claude` on PATH).
import { describe, expect, it, vi } from "vitest";
vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

interface ViewModule {
  runningOfWindow: (q: { running: readonly unknown[]; window: number; reserve?: number }) => string;
}
interface PaneModule {
  queueView: (
    file: string,
    api: {
      batchSize: number;
      reserveSlots?: number;
      lines: { id: string; status: "running"; exclusive: boolean; paused: boolean }[];
    },
  ) => { reserve?: number };
}

describe("the window text of the plan pane", () => {
  it("is running/window without a reserve, ordinary/window+reserve-running with one", async () => {
    const { runningOfWindow } = (await import("../hooks/pane-view.ts")) as ViewModule;
    const four = { running: [1, 2, 3, 4], window: 3 };
    expect(runningOfWindow(four)).toBe("4/3");
    expect(runningOfWindow({ ...four, reserve: 0 })).toBe("4/3");
    expect(runningOfWindow({ ...four, reserve: 1 })).toBe("3/3+1");
    expect(runningOfWindow({ running: [1, 2], window: 3, reserve: 1 })).toBe("2/3+0");
  });

  it("queueView carries the engine's reserveSlots only when above 0", async () => {
    const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as PaneModule;
    const lines = [{ id: "A", status: "running" as const, exclusive: false, paused: false }];
    expect(queueView("/q", { batchSize: 3, reserveSlots: 1, lines }).reserve).toBe(1);
    expect(queueView("/q", { batchSize: 3, reserveSlots: 0, lines }).reserve).toBeUndefined();
    expect(queueView("/q", { batchSize: 3, lines }).reserve).toBeUndefined();
  });
});
