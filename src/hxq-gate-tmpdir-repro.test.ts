import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

it("passes the no-node hook test when TMPDIR contains .hx", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-check-ci.hx"));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.resolve("node_modules/vitest/vitest.mjs"),
        "run",
        "src/hxq-gate.test.ts",
        "-t",
        "passes a command that names no .hx or grep word without starting node",
        "--configLoader",
        "runner",
        "--no-cache",
        "--maxWorkers",
        "1",
      ],
      { env: { ...process.env, TMPDIR: tmp }, encoding: "utf8", timeout: 30000 },
    );
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 40000);
