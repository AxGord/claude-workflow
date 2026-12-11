import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expect, it, vi } from "vitest";
import type { PaneNode } from "../hooks/pane-view.js";
import type { Snapshot } from "../types/index.js";
import { describeQueue, parseQueue } from "./queue.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as {
  queueView: (
    file: string,
    api: {
      batchSize: number;
      lines: ReturnType<typeof describeQueue>["lines"];
      next: ReturnType<typeof describeQueue>["next"];
    },
    now: number,
  ) => Snapshot["queue"];
};
const { nodeText, paneTree } = await import("../hooks/pane-view.ts");

function textRows(node: PaneNode): string[] {
  if (node === null || typeof node === "string") return [];
  if (!("el" in node)) return node.flatMap(textRows);
  if (node.el === "link") return [];
  if (node.el === "text") return [nodeText(node)];
  return node.children.flatMap(textRows);
}

it("keeps the dependency and overlap rows out of Next, in Waiting with the picker's reason, when two tasks await an answer", () => {
  const file = "/tmp/repro-queue.yaml";
  const now = Date.parse("2026-12-10T18:25:00Z");
  const tasks = [
    ...["WAIT-A", "WAIT-B"].map((id, index) => ({
      id,
      status: "awaiting",
      touches: [index === 0 ? "src/shared.ts" : "src/other.ts"],
      human_wait: {
        since: "2026-12-10T18:00:00Z",
        session: `s-${id}`,
        state: "review",
        question: `Approve ${id}?`,
      },
    })),
    { id: "AFTER-A", after: ["WAIT-A"], touches: ["src/a.ts"] },
    { id: "AFTER-B", priority: "high", after: ["WAIT-B"], touches: ["src/b.ts"] },
    { id: "OVERLAP-B", touches: ["src/other.ts"] },
    ...Array.from({ length: 7 }, (_, index) => ({
      id: `CHAIN-${index + 1}`,
      after: [index === 0 ? "AFTER-A" : `CHAIN-${index}`],
      touches: [`src/chain-${index}.ts`],
    })),
  ].map(task => ({ repo: "/tmp", ...task }));

  const api = describeQueue(parseQueue(JSON.stringify({ batch_size: 3, tasks }), file));
  const queue = queueView(file, api, now);
  const render = (rows: number, folded: string[] = [], tab = "plan") =>
    textRows(
      paneTree({
        snapshot: { at: now, sessions: [], queue, lands: [], recent: 0, days: {}, error: "" },
        tab,
        expanded: "",
        folded,
        now,
        columns: 100,
        rows,
        poolCounts: null,
        pool: null,
      }),
    );

  const rows = render(60);
  const rendered = rows.join("\n");
  expect(rendered).toContain("pending 10 · done");
  expect(rendered).toContain("Running 0 / 3");
  expect(rendered).toContain("Awaiting you (2)");
  // nothing is admissible: every pending line waits on an awaiting line or on the chain behind one
  const next = rows.slice(
    rows.findIndex(row => row.includes("⏭ Next (")),
    rows.findIndex(row => row.includes("✓ Done")),
  );
  expect(next[0]).toContain("Next (0)");
  expect(next.join("\n")).not.toMatch(/AFTER-|OVERLAP-B|CHAIN-/);
  expect(queue?.next?.map(l => [l.id, l.wait])).toEqual(
    expect.arrayContaining([
      ["AFTER-A", "after WAIT-A (awaiting you)"],
      ["AFTER-B", "after WAIT-B (awaiting you)"],
      ["OVERLAP-B", "overlap WAIT-B: src/other.ts"],
      ["CHAIN-1", "after AFTER-A (pending)"],
    ]),
  );
  const waiting = render(60, [], "waiting").join("\n");
  expect(waiting).toContain("Waiting 10");
  expect(waiting).toMatch(/AFTER-B.*after: WAIT-B \(awaiting\)/);
  expect(waiting).toMatch(/AFTER-A.*after: WAIT-A \(awaiting\)/);
  expect(waiting).toMatch(/OVERLAP-B/);
  expect(waiting).toMatch(/└ .*CHAIN-1/s);
});

it("shows a single running dependency or a pause and leaves a ready row bare", () => {
  const tasks = [
    { id: "RUN", status: "running" },
    { id: "FIRST", after: ["RUN", "READY"] },
    { id: "READY" },
    { id: "PARK", parked: true },
  ].map(task => ({ repo: "/tmp", touches: [`src/${task.id}.ts`], ...task }));
  const next = (batch_size: number) =>
    describeQueue(parseQueue(JSON.stringify({ batch_size, tasks }), "/tmp/repro-queue.yaml")).next;
  expect(next(2)).toEqual([{ id: "FIRST", wait: "after RUN (running)" }, { id: "READY" }]);
  expect(next(0)).toEqual([
    { id: "FIRST", wait: "paused" },
    { id: "READY", wait: "paused" },
  ]);
});

it.each(["model", "git-ignored touches"])("keeps parent-run %s out of Next", reason => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-parent-run-"));
  try {
    execFileSync("git", ["init", "-q", repo]);
    fs.writeFileSync(path.join(repo, ".gitignore"), "local/\n");
    const file = path.join(repo, "queue.yaml");
    const parent = reason === "model" ? { model: "—" } : { touches: ["local/settings.json"] };
    const ready = Array.from({ length: 5 }, (_, i) => ({
      id: `READY-${i}`,
      repo,
      touches: [`src/task-${i}.ts`],
    }));
    const tasks = [{ id: "MANUAL", priority: "urgent", repo, ...parent }, ...ready];
    const api = describeQueue(parseQueue(JSON.stringify({ batch_size: 5, tasks }), file));
    const queue = queueView(file, api, 0);
    expect(queue?.next?.map(l => l.id)).toEqual(ready.map(l => l.id));
    if (reason === "model") {
      expect(queue?.parked?.map(l => l.id)).toEqual(["MANUAL"]);
    } else {
      expect(queue?.waiting.map(l => l.id)).toEqual(["MANUAL"]);
      expect(queue?.waiting[0]?.why).toMatch(/^parent-run/);
    }

    // A window pause or dependency can mask the parent-run reason in the picker's report.
    const paused = describeQueue(parseQueue(JSON.stringify({ batch_size: 0, tasks }), file));
    expect(paused.next.map(l => l.id)).toEqual(ready.map(l => l.id));
    const after = [{ ...tasks[0], after: [ready[0]?.id] }, ...ready];
    const dependent = describeQueue(
      parseQueue(JSON.stringify({ batch_size: 5, tasks: after }), file),
    );
    expect(dependent.next.map(l => l.id)).toEqual(ready.map(l => l.id));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
