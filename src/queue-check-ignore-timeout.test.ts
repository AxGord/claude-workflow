import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatPickSummary, ignoreProbes, pickQueue, probeGit, probeLimits } from "./queue.js";

const dirs: string[] = [];
const savedLimit = probeLimits.timeoutMs;
const savedGit = { command: probeGit.command, prefix: probeGit.prefix };
afterEach(() => {
  probeGit.command = savedGit.command;
  probeGit.prefix = savedGit.prefix;
  probeLimits.timeoutMs = savedLimit;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * Points the probes at a child that never answers and never exits: `node` running a script that sits on a timer.
 * No shell script and no `git` on PATH, so it launches the same on every host (a native Windows `spawnSync`
 * runs no extensionless script). Only the probe at `sub` stalls; the other probe runs the real git.
 */
function stallProbe(root: string, sub: "check-ignore" | "check-attr"): void {
  const script = path.join(root, "stall.js");
  fs.writeFileSync(
    script,
    `const { spawnSync } = require("node:child_process");\n` +
      `const args = process.argv.slice(2);\n` +
      `if (args.includes(${JSON.stringify(sub)})) setTimeout(() => {}, 60000);\n` +
      `else {\n` +
      `  const r = spawnSync("git", args, { stdio: "inherit" });\n` +
      `  process.exit(r.status ?? 1);\n` +
      `}\n`,
  );
  probeGit.command = process.execPath;
  probeGit.prefix = [script];
}

/** A queue of two lines in a fresh repo; `shared` makes both touch the same file (the `merge=union` probe asks about it). */
function fixture(shared: boolean): { repo: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-check-ignore-hang-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
  for (const f of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(repo, f), "x\n");
  const line = (id: string, t: string): string =>
    `  - id: ${id}\n    status: pending\n    difficulty: 3\n    repo: ${repo}\n    touches: [ ${t} ]\n    text: Do ${id}.\n`;
  const file = path.join(root, "q.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 3\noverlap: files\ntasks:\n${line("A", "a.ts")}${line("B", shared ? "a.ts" : "b.ts")}`,
  );
  return { repo, file };
}

describe("touches probes: a git that never answers", () => {
  it("check-ignore: pickQueue returns within the probe timeout, plans the lines and says so once", async () => {
    const { file } = fixture(false);
    const root = path.dirname(file);
    probeLimits.timeoutMs = 1500;
    stallProbe(root, "check-ignore");
    ignoreProbes.count = 0;
    const t0 = Date.now();
    const r = await pickQueue(file, { dryRun: true });
    const elapsed = Date.now() - t0;

    // 'No answer', not fatal: the pick completes, the entries count as not ignored, no per-entry re-probe stalls again.
    expect(r.admitted.map(t => t.id)).toEqual(["A", "B"]);
    expect(elapsed).toBeLessThan(15_000);
    expect(ignoreProbes.count).toBe(1);
    expect(r.probeStalls).toHaveLength(1);
    const text = formatPickSummary(r, false);
    expect(text.match(/git probe of touches timed out/g)).toHaveLength(1);
  });

  it("check-attr: a stalled merge=union read is 'no answer' and the pick proceeds", async () => {
    const { file } = fixture(true);
    const root = path.dirname(file);
    probeLimits.timeoutMs = 1500;
    stallProbe(root, "check-attr");
    const t0 = Date.now();
    const r = await pickQueue(file, { dryRun: true });
    const elapsed = Date.now() - t0;

    expect(r.admitted.map(t => t.id)).toEqual(["A"]);
    expect(elapsed).toBeLessThan(15_000);
    expect(r.probeStalls).toHaveLength(1);
  });
});
