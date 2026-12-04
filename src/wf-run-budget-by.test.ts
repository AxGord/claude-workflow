import { describe, it, expect, beforeAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const SRC = path.dirname(fileURLToPath(import.meta.url));

describe("wf-run --budget-by", () => {
  let cli = "";
  beforeAll(async () => {
    cli = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-run-bin-")), "wf-run.cjs");
    await build({
      entryPoints: [path.join(SRC, "wf-run.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      target: "node18",
      outfile: cli,
      logLevel: "silent",
    });
  });

  it("moves the pool's budget by N, prints the step, and refuses 0 and a non-integer", () => {
    const pool = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pool-"));
    fs.writeFileSync(path.join(pool, "config.yaml"), "budget: 3\n");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], {
        env: { ...process.env, WF_POOL_DIR: pool },
        encoding: "utf8",
      });
    const up = run("--budget-by", "1");
    expect([up.status, up.stdout]).toEqual([0, "budget 3 → 4\n"]);
    const down = run("--budget-by=-3");
    expect([down.status, down.stdout]).toEqual([0, "budget 4 → 1\n"]);
    const floor = run("--budget-by", "-1");
    expect([floor.status, floor.stdout]).toEqual([0, "budget 1 (the minimum)\n"]);
    expect(fs.readFileSync(path.join(pool, "config.yaml"), "utf8")).toBe("budget: 1\n");
    for (const bad of ["0", "x", "1.5"]) {
      const res = run("--budget-by", bad);
      expect(res.status).toBe(64);
      expect(res.stderr).toContain("--budget-by: expected a non-zero integer");
    }
  });
});
