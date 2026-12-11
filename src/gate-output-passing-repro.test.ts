import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

test("retains the real Vitest failure ahead of passing tests mentioning failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-passing-repro-"));
  try {
    const log = join(dir, "gate.log");
    const passing = Array.from(
      { length: 300 },
      (_, i) => ` ✓ passing test ${i} logs a failed build\n`,
    ).join("");
    writeFileSync(
      log,
      `${passing}\n⎯⎯ Failed Tests 1 ⎯⎯\n FAIL  src/example.test.ts > real failure\nAssertionError: expected 1 to be 2\n`,
    );
    execFileSync(process.execPath, [
      resolve("scripts/keep-gate-output.mjs"),
      join(dir, "batch", "queue.yaml"),
      "REPRO",
      log,
    ]);
    const retained = readFileSync(
      join(dir, "backups", "slice-logs", "REPRO", "gate-1.txt"),
      "utf8",
    );
    const body = retained.slice(retained.indexOf("\n") + 1);
    expect(body.startsWith("⎯⎯ Failed Tests 1 ⎯⎯\n")).toBe(true);
    expect(body).toContain("AssertionError: expected 1 to be 2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
