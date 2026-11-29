// Repro of ENG-POOL-OFFSET-SHOWN-IN-PANE: a lease's task offset (`task_offset` of its pool entry) is shown
// beside its level in `pool_status` (formatEntry) but not in the plan pane's Pool tab nor in the dashboard's.
// Wanted: `high+10` for a lease with a +10 offset, the bare level for one with none.
import vm from "node:vm";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));
import { formatEntry, poolSnapshot, type PoolEntry, type PoolView } from "./pool.js";

type Node = { el: string; children?: Node[] } | string | null | Node[];
interface ViewModule {
  paneTree: (input: unknown) => Node;
  nodeText: (n: Node) => string;
}
interface PaneModule {
  poolView: (api: unknown) => unknown;
}

const NOW = new Date(2026, 10, 29, 12, 0).getTime();
const entry = (id: string, pid: number, over: Partial<PoolEntry>): PoolEntry => ({
  id,
  pid,
  threads: 2,
  priority: 10,
  label: `job-${id}`,
  cwd: "/w/proj",
  project: "/w/proj",
  session_id: `sess${id}-aaaa`,
  arrived: NOW - 60_000,
  started: NOW - 30_000,
  ...over,
});
const OFFSET = entry("off", 101, { priority: 40, level: "high", task_offset: 10 });
const PLAIN = entry("plain", 102, { priority: 30, level: "normal" });
const view = {
  budget: 6,
  load_threshold: 0,
  starve_after: 900,
  load: 0,
  external: 0,
  held: 4,
  leases: [OFFSET, PLAIN],
  waiting: [],
  work: {},
  runs: {},
} as unknown as PoolView;
const API: unknown = JSON.parse(JSON.stringify(poolSnapshot(view, NOW)));

describe("a lease's task offset is shown beside its level", () => {
  it("pool_status (formatEntry) shows it: the reference", () => {
    expect(formatEntry(OFFSET, NOW)).toContain("high+10");
    expect(formatEntry(PLAIN, NOW)).not.toMatch(/normal[+-]/);
  });

  it("the plan pane's Pool tab draws `high+10` for the offset lease and `normal` for the plain one", async () => {
    const { paneTree, nodeText } = (await import("../hooks/pane-view.ts")) as unknown as ViewModule;
    const { poolView } = (await import("../hooks/plan-pane.tsx")) as unknown as PaneModule;
    const queue = {
      file: "/q",
      window: 3,
      done: 0,
      failed: 0,
      pending: 0,
      running: [],
      awaiting: [],
      ready: [],
      unblocked: [],
      waiting: [],
      failedLines: [],
      marks: {},
    };
    const tree = paneTree({
      snapshot: { at: 0, sessions: [], queue, lands: [], recent: 0, days: {}, error: "" },
      tab: "pool",
      expanded: "",
      folded: [],
      now: NOW,
      columns: 140,
      rows: 40,
      poolCounts: null,
      pool: { at: NOW, pool: poolView(API), error: "" },
    });
    const texts: string[] = [];
    const walk = (n: Node): void => {
      if (n === null || typeof n === "string") return;
      if (Array.isArray(n)) return void n.forEach(walk);
      if (n.el === "text") texts.push(nodeText(n));
      if (n.el !== "link") (n.children ?? []).forEach(walk);
    };
    walk(tree);
    const drawn = texts.filter(t => t.includes("prio"));
    expect(drawn).toHaveLength(2);
    expect(drawn.find(t => t.includes("prio 40"))).toContain("high+10");
    expect(drawn.find(t => t.includes("prio 30"))).toMatch(/prio 30 normal(?![+-])/);
  });

  it("the dashboard's Pool tab (renderPool) draws `high+10` for the offset lease and `normal` for the plain one", () => {
    const page = fs.readFileSync(
      fileURLToPath(new URL("../dashboard/index.html", import.meta.url)),
      "utf8",
    );
    const script = page.split("<script>")[1]?.split("</script>")[0] ?? "";
    const start = script.indexOf("function renderPool(");
    const end = script.indexOf("async function refreshPool");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const context = vm.createContext({});
    vm.runInContext(
      `const escapeHtml = s => String(s); const tlSpan = ms => ms + 'ms';
       const Routes = { routePath: v => '/session/' + v.id };
       const ui = { plaque: t => t, label: t => t, empty: t => t };
       ${script.slice(start, end)}`,
      context,
    );
    const html = vm.runInContext(`renderPool(${JSON.stringify(API)})`, context) as string;
    const cells = [...html.matchAll(/<td>(\d+(?: \w+[+\-\d]*)?)<\/td>/g)].map(m => m[1]);
    expect(cells).toContain("40 high+10");
    expect(cells).toContain("30 normal");
  });
});
