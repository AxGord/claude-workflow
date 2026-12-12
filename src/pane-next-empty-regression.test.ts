import { describe, expect, it, vi } from "vitest";
import { describeQueue, parseQueue } from "./queue.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

interface Layout {
  next: { ids: string[]; entries: { line: { wait?: string } }[] }[];
  waiting: { ids: string[] }[];
  nextPending: number;
  waitingCount: number;
}

async function pane(batch_size: number, tasks: object[], reserve_slots = 0) {
  const api = describeQueue(
    parseQueue(JSON.stringify({ batch_size, reserve_slots, tasks }), "/tmp/repro-queue.yaml"),
  );
  const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
    queueView: (file: string, api: unknown) => { pending: number };
  };
  const { planLayout } = (await import("../hooks/pane-view.ts")) as unknown as {
    planLayout: (view: unknown) => Layout;
  };
  const view = queueView("/tmp/repro-queue.yaml", api);
  return { api, view, layout: planLayout(view) };
}
const task = (id: string, extra: object = {}) => ({
  id,
  status: "pending",
  difficulty: 3,
  text: id,
  touches: [id],
  ...extra,
});
const ids = (groups: { ids: string[] }[]) => groups.flatMap(group => group.ids);

describe("plan pane Next with no immediately admissible work", () => {
  it("shows urgent and ordinary pending work when the window is paused", async () => {
    const tasks = Array.from({ length: 12 }, (_, i) =>
      task(`P${i}`, i === 0 ? { priority: "urgent" } : {}),
    );
    const { api, view, layout } = await pane(0, tasks, 1);
    expect(ids(layout.next)).toEqual(api.next.slice(0, 5).map(l => l.id));
    expect(layout.nextPending + layout.waitingCount).toBe(view.pending);
  });

  it("fills Next with blocked picks and keeps their reasons", async () => {
    const tasks = [
      task("RUN", { status: "running" }),
      ...Array.from({ length: 8 }, (_, i) => task(`B${i}`, { after: ["RUN"] })),
    ];
    const { view, layout } = await pane(2, tasks);
    expect(ids(layout.next)).toEqual(tasks.slice(1, 6).map(t => t.id));
    expect(layout.next.every(group => group.entries[0]?.line.wait === "after RUN (running)")).toBe(
      true,
    );
    expect(ids(layout.waiting)).toEqual(tasks.slice(6).map(t => t.id));
    expect(layout.nextPending + layout.waitingCount).toBe(view.pending);
    expect(new Set([...ids(layout.next), ...ids(layout.waiting)]).size).toBe(view.pending);
  });

  it("keeps real blockers visible while the window and reserve are paused", async () => {
    const tasks = [
      task("RUN", { status: "running" }),
      task("BLOCKED", { after: ["RUN"] }),
      task("FREE"),
    ];
    const { api, layout } = await pane(0, tasks, 1);
    expect(api.next).toEqual([{ id: "BLOCKED", wait: "after RUN (running)" }, { id: "FREE" }]);
    expect(ids(layout.next)).toEqual(["FREE", "BLOCKED"]);
    expect(ids(layout.waiting)).toEqual([]);
  });

  it("puts admissible work ahead of earlier blocked work", async () => {
    const tasks = [
      task("RUN", { status: "running" }),
      ...Array.from({ length: 6 }, (_, i) => task(`B${i}`, { after: ["RUN"] })),
      task("FREE1"),
      task("FREE2"),
    ];
    const { view, layout } = await pane(2, tasks);
    expect(ids(layout.next)).toEqual(["FREE1", "FREE2", "B0", "B1", "B2"]);
    expect(layout.nextPending + layout.waitingCount).toBe(view.pending);
  });
});
