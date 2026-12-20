import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

it("runs the docs-width pre-commit tests successfully in a standalone CI checkout", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docs-width-ci-")));
  try {
    const checkout = path.join(dir, "checkout");
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("GIT_") || key === "WF_ENGINE_USER_COMMIT") delete env[key];
    }
    execFileSync("git", ["clone", "--quiet", "--no-hardlinks", root, checkout], { env });
    for (const file of [
      "src/docs-width-precommit.test.ts",
      "scripts/pre-commit.sh",
      "scripts/check-commit-scope.sh",
      "scripts/check-docs-width.mjs",
    ]) {
      fs.copyFileSync(path.join(root, file), path.join(checkout, file));
    }
    fs.symlinkSync(path.join(root, "node_modules"), path.join(checkout, "node_modules"));
    const result = spawnSync(
      "npm",
      [
        "test",
        "--",
        "src/docs-width-precommit.test.ts",
        "--configLoader",
        "runner",
        "--no-cache",
        "--maxWorkers",
        "1",
      ],
      {
        cwd: checkout,
        env,
        encoding: "utf8",
        timeout: 30000,
      },
    );
    expect(result.stdout + result.stderr).not.toContain("commit-scope: REFUSED");
    expect(result.status).toBe(0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
