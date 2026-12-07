import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseCodexArgs, runCodex } from "./codex-cli.js";

vi.mock("./codex-processes.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./codex-processes.js")>()),
  reapAttempt: () => Promise.resolve(undefined),
}));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("records the local reset named in Codex's dated usage-limit message", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-reset-parse-"));
  dirs.push(dir);
  const repo = path.join(dir, "repo");
  const home = path.join(dir, "home");
  const pool = path.join(dir, "pool");
  const result = path.join(dir, "result.json");
  const fakeCodex = path.join(dir, "codex");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".claude", "workflows"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".claude", "workflows", "settings.json"),
    JSON.stringify({ codex: { accounts: { "codex-w1": home } } }),
  );
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. ... or try again at Dec 8th, 2026 12:40 AM." } }));
  process.exit(1);
});
`,
    { mode: 0o755 },
  );
  const env = { ...process.env };
  Object.assign(process.env, {
    WF_POOL_DIR: pool,
    WF_CODEX_BIN: fakeCodex,
    WF_OWNER_PID: String(process.pid),
  });
  try {
    const code = await runCodex(
      parseCodexArgs(
        [
          "--account",
          "codex-w1",
          "--model",
          "codex:gpt-6-luna",
          "--effort",
          "high",
          "--prompt",
          "reproduce",
          "--result",
          result,
        ],
        repo,
      ),
    );
    const recorded = JSON.parse(fs.readFileSync(result, "utf8")) as {
      limit: { resets_at?: string };
    };
    expect(code).toBe(76);
    expect(recorded.limit.resets_at).toBe(new Date(2026, 11, 8, 0, 40).toISOString());
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
});
