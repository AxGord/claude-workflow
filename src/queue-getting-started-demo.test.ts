import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";

// The demo queue docs/getting-started.md prints, added by the wf-queue CLI in an empty project as a new reader
// would, then picked dry: the page's claims (T3 waits for the window, admitted 2) hold.
const PAGE = path.resolve(import.meta.dirname, "..", "docs", "getting-started.md");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

/** The tasks of the page's demo queue: its yaml block with `batch_size: 2`. */
function demoTasks(): unknown[] {
  const block = [...fs.readFileSync(PAGE, "utf8").matchAll(/```yaml\r?\n([\s\S]*?)```/g)]
    .map(m => m[1] ?? "")
    .find(b => b.includes("batch_size: 2"));
  expect(block, "the page has a demo queue").toBeDefined();
  return (YAML.parse(block ?? "") as { tasks: unknown[] }).tasks;
}

/** One `wf-queue <args>` run with `cwd` as its directory. */
async function wfQueue(cwd: string, args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const argv = process.argv;
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => (out.push(String(chunk)), true));
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => (err.push(String(chunk)), true));
  process.argv = [argv[0] ?? "node", "wf-queue", ...args];
  process.exitCode = undefined;
  try {
    vi.resetModules();
    await import("./queue-cli.js");
    while (process.exitCode === undefined) await new Promise(r => setTimeout(r, 10));
    return { code: process.exitCode, out: out.join(""), err: err.join("") };
  } finally {
    process.argv = argv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  }
}

describe("docs/getting-started.md demo queue", () => {
  it("is added as printed in an empty project and picks what the page says", async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-demo-queue-")));
    dirs.push(base);
    const home = path.join(base, "home");
    const project = path.join(base, "project");
    for (const d of [home, project]) fs.mkdirSync(d);
    expect(spawnSync("git", ["init", "-q"], { cwd: project }).status).toBe(0);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("STATE_DIR", path.join(home, ".claude", "workflow-state"));
    vi.stubEnv("WF_POOL_DIR", path.join(home, ".claude", "workflow-pool"));
    const q = (...args: string[]) => wfQueue(project, ["--queue", "demo", ...args]);

    const tasks = demoTasks();
    expect(tasks.length).toBe(3);
    const refused: string[] = [];
    for (const task of tasks) {
      const added = await q("--add", JSON.stringify(task));
      if (added.code !== 0) refused.push(added.err);
    }
    expect(refused).toEqual([]);

    await q("--batch-size", "2", "--reason", "two at once");
    const pick = await q("--dry-run", "--explain");
    expect(pick.code, pick.err).toBe(0);
    expect(pick.err).toContain("T3: window full");
    expect(pick.err).toContain("batch_size 2, running 0, pending 3, admitted 2 (dry run)");
  });
});
