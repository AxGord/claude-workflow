import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

describe("a test run under a delegated owner", () => {
  it("does not inherit WF_OWNER_PID: the owner suites pass with it set in the run's env", () => {
    // the gate runs inside a process whose env carries the owner of a delegate server
    const r = spawnSync(
      process.execPath,
      [
        path.join(root, "node_modules/vitest/vitest.mjs"),
        "run",
        "src/owner-pid-reuse.test.ts",
        "src/suspend.test.ts",
      ],
      {
        cwd: root,
        env: { ...process.env, WF_OWNER_PID: "6035", WF_THREADS: "1" },
        encoding: "utf8",
      },
    );
    expect(r.stdout + r.stderr).toContain("Test Files");
    expect(r.status).toBe(0);
  }, 180_000);
});
