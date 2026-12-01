// ENG-PANE-WINDOW-BUTTONS-ON-RUNNING: the plan pane's window buttons sit on the `▶ Running N/M+R` row of the Plan tab,
// not in the tab label line, and the reserve has no button anywhere. The pane is drawn by the real paneTree.
import { describe, expect, it, vi } from "vitest";
vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

interface El {
  el: string;
  key?: string;
  action?: { kind?: string; delta?: number };
  children?: Node[];
}
type Node = El | string | null | Node[];
interface ViewModule {
  paneTree: (input: unknown) => Node;
  nodeText: (n: Node) => string;
}

const NOW = new Date(2026, 10, 27, 12, 0).getTime();
const LINE = {
  id: "T-RUN",
  status: "running",
  difficulty: "3",
  isParked: false,
  isExclusive: false,
  isParentRun: false,
  after: [],
};

async function draw(reserve: number): Promise<Node> {
  const view = (await import("../hooks/pane-view.ts")) as ViewModule;
  const queue = {
    file: "/q",
    window: 2,
    ...(reserve > 0 ? { reserve } : {}),
    done: 0,
    failed: 0,
    pending: 0,
    running: [LINE],
    awaiting: [],
    ready: [],
    unblocked: [],
    waiting: [],
    failedLines: [],
    marks: {},
  };
  return view.paneTree({
    snapshot: { at: 0, sessions: [], queue, lands: [], recent: 0, days: {}, error: "" },
    tab: "plan",
    expanded: "",
    folded: [],
    now: NOW,
    columns: 120,
    rows: 40,
    poolCounts: null,
    pool: null,
  });
}

/** Every button (key, action) below a node, and the text it shows. */
function buttonsOf(n: Node): El[] {
  if (n === null || typeof n === "string") return [];
  if (Array.isArray(n)) return n.flatMap(buttonsOf);
  const here = n.el === "button" ? [n] : [];
  return [...here, ...(n.el === "link" ? [] : (n.children ?? []).flatMap(buttonsOf))];
}

/** The lines of the pane: the children of every column box, a row box (or a lone element) being one line. */
function linesOf(n: Node, out: Node[] = []): Node[] {
  if (n === null || typeof n === "string") return out;
  if (Array.isArray(n)) {
    for (const c of n) linesOf(c, out);
    return out;
  }
  const props = (n as unknown as { props?: { flexDirection?: string } }).props;
  if (n.el === "box" && props?.flexDirection === "column") {
    for (const c of n.children ?? []) linesOf(c, out);
    return out;
  }
  out.push(n);
  return out;
}

const lineWith = async (
  tree: Node,
  key: string,
): Promise<{ line: Node; keys: string[]; shown: string }> => {
  const { nodeText } = (await import("../hooks/pane-view.ts")) as ViewModule;
  const line = linesOf(tree).find(l => buttonsOf(l).some(b => b.key === key));
  expect(line, `a line holding button ${key}`).toBeDefined();
  return { line: line!, keys: buttonsOf(line!).map(b => b.key!), shown: nodeText(line!) };
};

describe("the plan pane's window buttons", () => {
  it("sit on the Running row, after its count, not in the tab label line", async () => {
    const tree = await draw(1);
    const running = await lineWith(tree, "fold-running");
    const tabs = await lineWith(tree, "tab-plan");
    expect(running.shown, "the Running row shows its count").toMatch(/Running 1 \/ 2\+1/);
    expect(running.keys, `the Running row (${running.shown}) holds the window buttons`).toEqual(
      expect.arrayContaining(["window-dec", "window-inc"]),
    );
    expect(tabs.keys, `the tab line (${tabs.shown}) holds no knob button`).toEqual(
      expect.not.arrayContaining(["window-dec"]),
    );
  });

  it("has no reserve button anywhere", async () => {
    const tree = await draw(1);
    const kinds = buttonsOf(tree).map(b => b.action?.kind);
    expect(kinds).toContain("window");
    expect(kinds).not.toContain("reserve");
  });
});
