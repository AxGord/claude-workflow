import { expect, it, vi } from "vitest";
import { describeQueue, parseQueue, type QueueLineView } from "./queue.js";
import { markdownToYaml } from "./queue-convert.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
  queueView: (
    file: string,
    api: { batchSize: number; lines: QueueLineView[] },
    now: number,
  ) => unknown;
};

const { nodeText, paneTree } = (await import("../hooks/pane-view.ts")) as {
  nodeText: (node: unknown) => string;
  paneTree: (input: unknown) => unknown;
};

it("fills Next after the admissible task with blocked tasks and their reasons", () => {
  const markdown = [
    "# Plan",
    "batch_size: 3",
    "## Tasks",
    "- [>] SCENE | repo: /tmp | touches: scene | Build the final position scene",
    "- [>] LEVERS | repo: /tmp | touches: levers | Build the tail levers",
    "- [ ] SYNC | repo: /tmp | touches: docs | Sync the project documentation",
    ...["A", "B", "C", "D"].map(
      id =>
        `- [ ] SCENE-${id} | repo: /tmp | touches: scene/${id}.ts | Extend the final position scene`,
    ),
    "- [ ] FOLLOWUP | repo: /tmp | touches: followup | after: LEVERS | Polish the tail lever controls",
    "",
  ].join("\n");
  const file = "/tmp/pane-next.yaml";
  const api = describeQueue(parseQueue(markdownToYaml(markdown), file));
  const now = Date.UTC(2026, 11, 4);
  const queue = queueView(file, { ...api, lines: [...api.lines] }, now);
  const render = (tab: "plan" | "waiting") =>
    nodeText(
      paneTree({
        snapshot: { at: now, sessions: [], queue, lands: [], recent: 0, days: {}, error: "" },
        tab,
        expanded: "",
        folded: [],
        now,
        columns: 100,
        rows: 60,
        poolCounts: null,
        pool: null,
      }),
    );

  const rendered = render("plan");
  expect(rendered).toContain("pending 6 · done");
  expect(rendered).toContain("▾ ⏭ Next (5)");
  expect(rendered).toContain("SYNC");
  expect(rendered).toMatch(/SCENE-A.*overlap SCENE.*SCENE-D/s);
  expect(rendered).not.toContain("FOLLOWUP");
  const waiting = render("waiting");
  expect(waiting).toContain("Waiting 1");
  expect(waiting).not.toMatch(/SCENE-[A-D]/);
  expect(waiting).toMatch(/FOLLOWUP.*after: LEVERS \(running\)/s);
  expect(waiting).not.toContain("SYNC");
});
