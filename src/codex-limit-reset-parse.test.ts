import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseCodexArgs, runCodex } from "./codex-cli.js";
import { publishCodexLaunch } from "./codex-processes.js";
import { runCommand } from "./pool-command.js";

vi.mock("./pool-command.js", { spy: true });

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it("records the local reset named in Codex's dated usage-limit message", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-reset-parse-"));
  dirs.push(dir);
  const repo = path.join(dir, "repo");
  const home = path.join(dir, "home");
  const pool = path.join(dir, "pool");
  const result = path.join(dir, "result.json");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".claude", "workflows"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".claude", "workflows", "settings.json"),
    JSON.stringify({ codex: { accounts: { "codex-w1": home } } }),
  );
  vi.mocked(runCommand).mockImplementation(
    (_cmd, _args, _options, _threads, _attach, _quiet, io) => {
      publishCodexLaunch(io!.env);
      io!.stdout(
        Buffer.from(
          JSON.stringify({
            type: "turn.failed",
            error: {
              message: "You've hit your usage limit. ... or try again at Dec 8th, 2026 12:40 AM.",
            },
          }),
        ),
      );
      return Promise.resolve({ code: 1 });
    },
  );
  const env = { ...process.env };
  Object.assign(process.env, {
    WF_POOL_DIR: pool,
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

it("classifies a failed rollout's reached type even without a limit message", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-rollout-limit-"));
  dirs.push(dir);
  const repo = path.join(dir, "repo"),
    home = path.join(dir, "home"),
    pool = path.join(dir, "pool");
  const result = path.join(dir, "result.json");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".claude", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(home, "sessions", "2026", "12", "11"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".claude", "workflows", "settings.json"),
    JSON.stringify({ codex: { accounts: { test: home } } }),
  );
  fs.writeFileSync(
    path.join(home, "sessions", "2026", "12", "11", "rollout-test-thread.jsonl"),
    JSON.stringify({
      payload: {
        type: "token_count",
        rate_limits: { rate_limit_reached_type: "workspace_member_credits_depleted" },
      },
    }),
  );
  vi.mocked(runCommand).mockImplementation(
    (_cmd, _args, _options, _threads, _attach, _quiet, io) => {
      publishCodexLaunch(io!.env);
      io!.stdout(Buffer.from(JSON.stringify({ type: "thread.started", thread_id: "thread" })));
      return Promise.resolve({ code: 1 });
    },
  );
  const env = { ...process.env };
  Object.assign(process.env, { WF_POOL_DIR: pool, WF_OWNER_PID: String(process.pid) });
  try {
    expect(
      await runCodex(
        parseCodexArgs(
          [
            "--account",
            "test",
            "--model",
            "codex:gpt-6-luna",
            "--effort",
            "high",
            "--prompt",
            "test",
            "--result",
            result,
          ],
          repo,
        ),
      ),
    ).toBe(76);
    const recorded = JSON.parse(fs.readFileSync(result, "utf8")) as { limit: { reason: string } };
    expect(recorded.limit.reason).toContain("workspace_member_credits_depleted");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
});
