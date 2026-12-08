import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseCodexArgs, runCodex } from "./codex-cli.js";
import { cleanupDir } from "./test-helpers.js";

vi.mock("./codex-processes.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./codex-processes.js")>()),
  reapAttempt: () => Promise.resolve(undefined),
}));

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

it("tries the first Codex account even when a previous run recorded a future reset", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-stale-limit-"));
  dirs.push(root);
  const settings = path.join(root, ".claude", "workflows");
  const pool = path.join(root, "pool");
  const fakeCodex = path.join(root, "codex");
  const attempts = path.join(root, "attempts.txt");
  const accounts = {
    "codex-main": path.join(root, "codex-main"),
    "codex-w1": path.join(root, "codex-w1"),
  };
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(settings, { recursive: true });
  for (const home of Object.values(accounts)) fs.mkdirSync(home);
  fs.writeFileSync(
    path.join(settings, "settings.json"),
    JSON.stringify({ codex: { accounts, on_failure: "wait" } }),
  );
  fs.mkdirSync(path.join(pool, "codex"), { recursive: true });
  fs.writeFileSync(
    path.join(pool, "codex", "codex-main.limit.json"),
    JSON.stringify({
      account: "codex-main",
      at: "2026-12-08T10:14:00.000Z",
      resets_at: "2100-01-01T00:00:00.000Z",
      reason: "You've hit your usage limit.",
    }),
  );
  fs.writeFileSync(
    fakeCodex,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "process.stdin.resume();",
      'process.stdin.on("end", () => {',
      '  fs.appendFileSync(path.join(__dirname, "attempts.txt"), path.basename(process.env.CODEX_HOME) + "\\n");',
      "});",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  vi.stubEnv("WF_POOL_DIR", pool);
  vi.stubEnv("WF_CODEX_BIN", fakeCodex);
  vi.stubEnv("WF_OWNER_PID", String(process.pid));

  const exit = await runCodex(
    parseCodexArgs(
      [
        "--account",
        "codex-main,codex-w1",
        "--model",
        "codex:gpt-6-luna",
        "--effort",
        "high",
        "--prompt",
        "Reply with OK.",
      ],
      root,
    ),
  );

  expect(exit).toBe(0);
  expect(fs.readFileSync(attempts, "utf8").trim().split("\n")).toEqual(["codex-main"]);
});
