// Reproduces ENG-PANE-TREE-TRANSITIVE-AFTER: a line after [A, B] where B is itself after [A] stands as a root of the
// Waiting tree with two blockers, though its one real blocker is B.
import { describe, expect, it, vi } from "vitest";
import { describeQueue, parseQueue } from "./queue.js";
import { markdownToYaml } from "./queue-convert.js";
vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const line = (id: string, rest = "") =>
  `- [ ] ${id} | repo: /tmp | touches: src/${id}.ts${rest} | text of ${id} is long enough to be prose here`;

async function waitingText(): Promise<string> {
  const md = [
    "# x",
    "batch_size: 3",
    "## Tasks",
    // the ready lines are Next's; the chain below waits behind REACH-MAP
    ...["F-1", "F-2", "F-3", "F-4", "F-5"].map(id => line(id)),
    line("MUT-REACH-MAP"),
    line("MUT-SURVIVOR-LEDGER", " | after: MUT-REACH-MAP"),
    line("MUT-AUTO-GATE", " | after: MUT-REACH-MAP, MUT-SURVIVOR-LEDGER"),
    line("MUT-AUTO-KILLER", " | after: MUT-AUTO-GATE"),
    "",
  ].join("\n");
  const api = JSON.parse(
    JSON.stringify(describeQueue(parseQueue(markdownToYaml(md), "/tmp/q.md"))),
  ) as unknown;
  const pane = (await import("../hooks/plan-pane.tsx")) as {
    queueView: (f: string, a: unknown) => unknown;
  };
  const view = (await import("../hooks/pane-view.ts")) as {
    paneTree: (i: unknown) => unknown;
    nodeText: (n: unknown) => string;
  };
  const q = pane.queueView("/tmp/q.md", api);
  return view.nodeText(
    view.paneTree({
      snapshot: { at: 0, sessions: [], queue: q, lands: [], recent: 0, days: {}, error: "" },
      tab: "waiting",
      expanded: "",
      folded: [],
      now: Date.now(),
      columns: 100,
      rows: 60,
      poolCounts: null,
      pool: null,
    }),
  );
}

describe("ENG-PANE-TREE-TRANSITIVE-AFTER", () => {
  it("the Waiting tree nests a line under its one real blocker when its other blocker is implied through it", async () => {
    const text = await waitingText();
    const at = (id: string) => text.indexOf(id);
    // REACH-MAP is Next's (the picker admits it), so SURVIVOR-LEDGER is the root, AUTO-GATE hangs under it and AUTO-KILLER under that
    expect(text).toMatch(
      /MUT-SURVIVOR-LEDGER[^\n]*after: MUT-REACH-MAP \(pending\)[^]*└ [^\n]*MUT-AUTO-GATE[^]*└ [^\n]*MUT-AUTO-KILLER/,
    );
    expect(text).not.toContain("MUT-REACH-MAP\n");
    expect(at("MUT-AUTO-GATE")).toBeGreaterThan(at("MUT-SURVIVOR-LEDGER"));
    // not a root: no `after:` row listing both blockers
    expect(text).not.toMatch(/after: MUT-REACH-MAP \(pending\), MUT-SURVIVOR-LEDGER \(pending\)/);
  });
});
