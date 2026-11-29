// ENG-QUEUE-RESERVE-SLOTS, ENG-PANE-RUNNING-COUNT-FORMAT: the plan pane's count reads `3 / 3+1` with a reserve (the same text the `claude plugin test`
// pin in hooks/plan-pane.test.tsx draws, kept here too because that runner is skipped without `claude` on PATH).
import { describe, expect, it, vi } from "vitest";
vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

interface ViewModule {
  runningOfWindow: (q: { running: readonly unknown[]; window: number; reserve?: number }) => string;
  runningOverAllowed: (q: {
    running: readonly unknown[];
    window: number;
    reserve?: number;
  }) => boolean;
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
  it("is the running count over the allowed: `n / window`, `n / window+reserve`", async () => {
    const { runningOfWindow, runningOverAllowed } = (await import(
      "../hooks/pane-view.ts"
    )) as ViewModule;
    const run = (n: number) => Array.from({ length: n }, (_, i) => i);
    expect(runningOfWindow({ running: run(3), window: 3, reserve: 1 })).toBe("3 / 3+1");
    expect(runningOfWindow({ running: run(4), window: 3, reserve: 1 })).toBe("4 / 3+1");
    expect(runningOfWindow({ running: run(4), window: 2, reserve: 1 })).toBe("4 / 2+1");
    expect(runningOfWindow({ running: run(3), window: 3 })).toBe("3 / 3");
    expect(runningOfWindow({ running: run(3), window: 3, reserve: 0 })).toBe("3 / 3");
    expect(runningOverAllowed({ running: run(4), window: 3, reserve: 1 })).toBe(false);
    expect(runningOverAllowed({ running: run(4), window: 2, reserve: 1 })).toBe(true);
    expect(runningOverAllowed({ running: run(4), window: 3 })).toBe(true);
  });

  it("queueView carries the engine's reserveSlots only when above 0", async () => {
    const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as PaneModule;
    const lines = [{ id: "A", status: "running" as const, exclusive: false, paused: false }];
    expect(queueView("/q", { batchSize: 3, reserveSlots: 1, lines }).reserve).toBe(1);
    expect(queueView("/q", { batchSize: 3, reserveSlots: 0, lines }).reserve).toBeUndefined();
    expect(queueView("/q", { batchSize: 3, lines }).reserve).toBeUndefined();
  });
});
