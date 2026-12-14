import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("runs the land restart test successfully in a depth-one checkout", () => {
  const root = process.cwd();
  const scratch = mkdtempSync(path.join(os.tmpdir(), "wf-ci-history-"));
  const clone = path.join(scratch, "clone");
  try {
    execFileSync("git", ["clone", "--quiet", "--depth", "1", `file://${root}`, clone]);
    // Exercise the current test, including an uncommitted repair, in the CI checkout.
    copyFileSync(
      path.join(root, "src/land-restart-line-precise.test.ts"),
      path.join(clone, "src/land-restart-line-precise.test.ts"),
    );
    symlinkSync(path.join(root, "node_modules"), path.join(clone, "node_modules"));
    execFileSync("npm", ["run", "build"], { cwd: clone, stdio: "pipe" });
    const result = spawnSync(
      path.join(root, "node_modules/.bin/vitest"),
      [
        "run",
        "src/land-restart-line-precise.test.ts",
        "--configLoader",
        "runner",
        "--no-cache",
        "--maxWorkers",
        "1",
      ],
      { cwd: clone, encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 90_000);
