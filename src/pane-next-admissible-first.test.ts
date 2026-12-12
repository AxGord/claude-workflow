// ENG-PANE-NEXT-ADMISSIBLE-FIRST: the pane's Next lists the lines the picker would admit, in its order; a line blocked
// only by `window full` is admissible, a line kept out by `after:` follows admissible lines. Built from a real queue file through
// the engine's own describeQueue, the pane's queueView and planLayout.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeQueue, parseQueue } from "./queue.js";
vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const line = (id: string, status: string, extra = ""): string =>
  `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    touches: [ ${id.toLowerCase()} ]\n${extra}    text: line ${id}\n`;

interface Layout {
  next: { ids: string[] }[];
  waiting: { ids: string[]; entries: { line: { id: string; why: string } }[] }[];
  nextCount: number;
  waitingCount: number;
}

/** The pane's Plan layout of a real queue of window 4 held full by four running lines, `blocked` pending lines kept out by `after:` a running one, then `free` pending lines no rule keeps out but the window. */
async function layoutOf(
  blocked: number,
  free: number,
): Promise<{ layout: Layout; pending: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-next-"));
  dirs.push(dir);
  const run = ["RUN-1", "RUN-2", "RUN-3", "RUN-4"];
  const body =
    run.map(id => line(id, "running")).join("") +
    Array.from({ length: blocked }, (_, i) =>
      line(`BLOCKED-${i + 1}`, "pending", `    after: [ ${run[i % 4]} ]\n`),
    ).join("") +
    Array.from({ length: free }, (_, i) => line(`FREE-${i + 1}`, "pending")).join("");
  const queue = parseQueue(`batch_size: 4\ntasks:\n${body}`, path.join(dir, "queue.yaml"));
  const api = JSON.parse(JSON.stringify(describeQueue(queue))) as unknown;
  const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
    queueView: (file: string, api: unknown) => { pending: number };
  };
  const { planLayout } = (await import("../hooks/pane-view.ts")) as unknown as {
    planLayout: (q: unknown) => Layout;
  };
  const view = queueView("/q", api);
  return { layout: planLayout(view), pending: view.pending };
}

const idsOf = (gs: { ids: string[] }[]): string[] => gs.flatMap(g => g.ids);

describe("ENG-PANE-NEXT-ADMISSIBLE-FIRST", () => {
  it("six lines blocked by after: ahead of two admissible ones in file order: Next fills after the two admissible lines", async () => {
    const { layout } = await layoutOf(6, 2);
    expect(idsOf(layout.next)).toEqual(["FREE-1", "FREE-2", "BLOCKED-1", "BLOCKED-2", "BLOCKED-3"]);
    expect(idsOf(layout.waiting)).toEqual(["BLOCKED-4", "BLOCKED-5", "BLOCKED-6"]);
  });

  it("seven admissible lines: five in Next and two in Waiting", async () => {
    const { layout, pending } = await layoutOf(0, 7);
    expect(idsOf(layout.next)).toEqual(["FREE-1", "FREE-2", "FREE-3", "FREE-4", "FREE-5"]);
    expect(idsOf(layout.waiting)).toEqual(["FREE-6", "FREE-7"]);
    expect(
      layout.waiting.map(group => [group.entries[0]?.line.id, group.entries[0]?.line.why]),
    ).toEqual([
      ["FREE-6", "ready"],
      ["FREE-7", "ready"],
    ]);
    expect(layout.nextCount).toBe(5);
    expect(layout.waitingCount).toBe(2);
    expect(layout.nextCount + layout.waitingCount).toBe(pending);
  });
});
