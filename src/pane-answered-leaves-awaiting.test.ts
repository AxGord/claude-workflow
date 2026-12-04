// ENG-PANE-ANSWERED-LEAVES-AWAITING: a task the owner already answered (its line carries humanWait.answered) waits for a
// slot; the plan pane must list it once, under Next as «answered <route>, resumes first», not also under «⏸ Awaiting you».
import { describe, expect, it, vi } from "vitest";
vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

type Node = { el: string; children?: Node[] } | string | null | Node[];
interface ViewModule {
  paneTree: (input: unknown) => Node;
  nodeText: (n: Node) => string;
}
interface AwaitedModule {
  awaitedOf: (a: { id: string; answered?: string }[]) => { id: string }[];
}
interface PaneModule {
  queueView: (file: string, api: unknown, now?: number) => unknown;
}

const NOW = new Date(2026, 11, 3, 17, 30).getTime();
const api = {
  batchSize: 3,
  lines: [
    { id: "RUN-A", status: "running", exclusive: false, paused: false },
    { id: "RUN-B", status: "running", exclusive: false, paused: false },
    { id: "RUN-C", status: "running", exclusive: false, paused: false },
    {
      id: "BARON-DUCK",
      status: "awaiting",
      difficulty: "3",
      exclusive: false,
      paused: false,
      priority: "high",
      humanWait: {
        since: new Date(NOW - 20 * 60_000).toISOString(),
        session: "991f457a",
        question: "Which crop do you keep?",
        route: "fix",
        answered: new Date(NOW - 10 * 60_000).toISOString(),
      },
    },
  ],
};

describe("ENG-PANE-ANSWERED-LEAVES-AWAITING", () => {
  it("an answered, unslotted line is drawn once: under Next, not under Awaiting you", async () => {
    const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as PaneModule;
    const { paneTree, nodeText } = (await import("../hooks/pane-view.ts")) as ViewModule;
    const queue = queueView("/q", api, NOW);
    const snapshot = { at: 0, sessions: [], queue, lands: [], recent: 0, days: {}, error: "" };
    const tree = paneTree({
      snapshot,
      tab: "plan",
      expanded: "",
      folded: [],
      now: NOW,
      columns: 100,
      rows: 40,
      poolCounts: null,
      pool: null,
    });
    const texts: string[] = [];
    const walk = (n: Node): void => {
      if (n === null || typeof n === "string") return;
      if (Array.isArray(n)) return void n.forEach(walk);
      if (n.el === "text") texts.push(nodeText(n));
      if (n.el !== "link") (n.children ?? []).forEach(walk);
    };
    walk(tree);
    const drawn = texts.filter(t => t.includes("BARON-DUCK"));
    expect(texts.some(t => t.includes("Awaiting you"))).toBe(false);
    expect(drawn.length).toBe(1);
    expect(drawn[0]).toContain("answered fix, resumes first");
  });

  it("the Awaiting section and its count read one predicate: only the lines still unanswered", async () => {
    const { awaitedOf } = (await import("../hooks/pane-view.ts")) as unknown as AwaitedModule;
    const kept = awaitedOf([
      { id: "WAITS" },
      { id: "ANSWERED", answered: "fix" },
      { id: "ALSO-WAITS" },
    ]);
    expect(kept.map(a => a.id)).toEqual(["WAITS", "ALSO-WAITS"]);
  });

  it("with one waiting and one answered line the section counts one and Next lists the answered one", async () => {
    const { queueView } = (await import("../hooks/plan-pane.tsx")) as unknown as PaneModule;
    const { paneTree, nodeText } = (await import("../hooks/pane-view.ts")) as ViewModule;
    const waiting = {
      ...api.lines[3],
      id: "STILL-WAITS",
      humanWait: {
        since: new Date(NOW - 5 * 60_000).toISOString(),
        session: "s9",
        question: "Land it?",
      },
    };
    const queue = queueView("/q", { ...api, lines: [...api.lines, waiting] }, NOW);
    const snapshot = { at: 0, sessions: [], queue, lands: [], recent: 0, days: {}, error: "" };
    const tree = paneTree({
      snapshot,
      tab: "plan",
      expanded: "",
      folded: [],
      now: NOW,
      columns: 100,
      rows: 40,
      poolCounts: null,
      pool: null,
    });
    const texts: string[] = [];
    const walk = (n: Node): void => {
      if (n === null || typeof n === "string") return;
      if (Array.isArray(n)) return void n.forEach(walk);
      if (n.el === "text") texts.push(nodeText(n));
      if (n.el !== "link") (n.children ?? []).forEach(walk);
    };
    walk(tree);
    expect(texts.some(t => t.includes("Awaiting you (1)"))).toBe(true);
    expect(texts.filter(t => t.includes("STILL-WAITS")).length).toBe(1);
    expect(texts.filter(t => t.includes("BARON-DUCK")).length).toBe(1);
  });
});
