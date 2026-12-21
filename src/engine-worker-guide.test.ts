import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { ROOT } from "./site-browser-helpers.js";

// ENG-TASK-ENGINE-WORKER-GUIDE: an agent of an engine slice run from another project's session loaded that
// project's CLAUDE.md and memory and never saw this repository's rules. The engine-task prompts that spawn an agent
// now name the worker guide and the engine's memory index, and say the other project's rules do not apply.

const read = (rel: string): string => readFileSync(path.join(ROOT, rel), "utf8");
const states = (
  parse(read(".claude/workflows/engine-task.yaml")) as {
    states: Record<string, { prompt: string; context_set?: Record<string, string> }>;
  }
).states;

/** The spawned agent's own prompt: the indented block under the state prompt's first "prompt:" line. */
const spawned = (state: string): string => {
  const text = states[state]?.prompt ?? "";
  const from = text.search(/^ {2}\S/m);
  expect(from, `${state}: no indented agent prompt`).toBeGreaterThanOrEqual(0);
  return text.slice(from);
};

describe("the engine worker guide", () => {
  it("is a file under 7 KB", () => {
    expect(Buffer.byteLength(read("docs/worker-guide.md"))).toBeLessThan(7 * 1024);
  });

  it("says where the code rules, the commit rules, the public rules and the decisions record live", () => {
    const guide = read("docs/worker-guide.md");
    for (const needle of [
      "check-leased.sh",
      "check:ci",
      "CHANGELOG.md",
      "docs/decisions.md",
      "MEMORY.md",
      "Never push",
      "/Users/",
      "do not apply",
    ])
      expect(guide, needle).toContain(needle);
  });

  it("holds the engine's placement map: a check goes to a pin, memory only by the last row, never status", () => {
    const guide = read("docs/worker-guide.md");
    for (const needle of [
      "knowledge-placement",
      "a vitest pin or a script check, never a prose rule or a memory file",
      "`why-memory:`",
      "Status of work (what shipped, what is left) goes to the commit message, never to memory",
    ])
      expect(guide, needle).toContain(needle);
    expect(guide).toContain(
      "| A call of the user | his quote and the date in the slice's queue line |",
    );
    expect(read("docs/development.md")).toContain("the engine's own placement map");
    expect(read("docs/concepts.md")).not.toContain("an open question, not solved");
  });

  it.each(["repro", "work", "review"])(
    "the %s agent prompt names the guide and the memory index",
    state => {
      const prompt = spawned(state);
      expect(prompt).toContain("{{context.wt}}/docs/worker-guide.md");
      expect(prompt).toContain("memory/MEMORY.md");
      expect(prompt).toMatch(/\.hx` gates\) do not apply to engine code/);
    },
  );

  // ENG-WIN-WORKER-VM-RUN-BEFORE-REVIEW: five fix rounds of six Windows lines held a "fails on the Windows VM"
  // finding that `scripts/test-windows.sh` shows the worker first.
  const flat = (text: string): string => text.replace(/\s+/g, " ");
  const VM_RULES = [
    /a Windows-related line \(its change or tests touch Windows paths, hooks, process handling, the VM runner, or a test file that spawns `sh` or `git`\)/,
    /scripts\/test-windows\.sh <its new and changed test files>` from the worktree before its first review handback, and again on the test files a fix round touches/,
    /Your report says the result/,
    /\(exit 69[^)]*\), write `VM not reachable` in the report and go on; never start or change the VM, and write only C:\\Users\\build\\engine and C:\\Users\\build\\wt\\\.\.\. on it/,
  ];

  it("the Claude work brief and the Codex brief (the fix rounds reuse both) run the VM tests before the first review", () => {
    const claude = flat(spawned("work"));
    const codex = flat(states.work_codex?.context_set?.codex_brief ?? "");
    expect(codex.length).toBeGreaterThan(0);
    for (const rule of VM_RULES) {
      expect(claude, String(rule)).toMatch(rule);
      expect(codex, String(rule)).toMatch(rule);
    }
  });

  it("the guide says the same: run it, report the result, an unreachable VM is the user's", () => {
    const guide = flat(read("docs/worker-guide.md"));
    for (const needle of [
      "A Windows-related line (its change or tests touch Windows paths, hooks, process handling, the VM runner, or a test file that spawns `sh` or `git`) runs that script on its new and changed test files before its first review handback, and again on the test files a fix round touches",
      "Report the result",
      "The VM is the user's. Exit 69 (or a sandbox that blocks ssh): write `VM not reachable` in the report and go on. Never start or change the VM; write only `C:\\Users\\build\\engine` and `C:\\Users\\build\\wt\\...`",
    ])
      expect(guide, needle).toContain(needle);
  });

  it("a fresh worker of the rebase conflict reads the guide too", () => {
    expect(states.rebase_fix?.prompt).toContain("{{context.wt}}/docs/worker-guide.md");
  });

  it("the guide and the decisions record are not pages of the site", () => {
    const config = read("docs/.vitepress/config.mts");
    expect(config).toMatch(/srcExclude:[^\]]*"worker-guide\.md"[^\]]*"decisions\.md"/);
  });
});

describe("docs/decisions.md", () => {
  const lines = read("docs/decisions.md")
    .split("\n")
    .filter(l => l.trim() !== "" && !l.startsWith("#"));

  it("holds the seed line for the worker-liveness refutation", () => {
    expect(
      lines.some(
        l =>
          l.includes("link_agent(P, worker)") &&
          l.includes("refuted") &&
          l.endsWith("→ ENG-REVISIT-WORKER-LIVENESS"),
      ),
    ).toBe(true);
  });

  it("keeps every record line to 300 characters", () => {
    for (const l of lines.slice(1)) expect(l.length, l.slice(0, 40)).toBeLessThanOrEqual(300);
  });
});
