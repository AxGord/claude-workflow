// ENG-CLOUD-LIMIT-FAILS-A-LIVE-RUN: the time limit of a cloud run must not fail a session that still tells of its step, and a
// result pushed after a line was failed for time is still taken.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMark } from "./cloud-account.js";
import { CloudWatch } from "./cloud-run.js";
import { STATUS_FILE } from "./cloud-status.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { handbacksOf } from "./handback.js";
import { Loader } from "./loader.js";
import { readQueue } from "./queue.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { TrustStore } from "./trust.js";
import type { SessionState } from "./types.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const OWNER = 4242;
const LINK = "https://claude.ai/code/session_01AbCdEfGh";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ENV = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
];
const SETTINGS =
  "cloud: { run: { brief: 'echo do {{id}}', model: haiku, permission_mode: auto, result_branch: 'cloud/{{id}}-result', status_branch: 'cloud/{{id}}-status', time_limit_hours: 2 } }\n";

const dirs: string[] = [];
const envBefore = { ...process.env };
beforeEach(() => {
  for (const name of ENV) delete process.env[name];
});
afterEach(() => {
  for (const name of ENV)
    if (envBefore[name] === undefined) delete process.env[name];
    else process.env[name] = envBefore[name];
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

/** A queue with one line `A` in the cloud window of a trusted project, its session started by the first pass. */
async function started() {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cloud-limit-")));
  dirs.push(parent);
  process.env.CLAUDE_CONFIG_DIR = path.join(parent, "config");
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  fs.writeFileSync(
    path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: "one", emailAddress: "one@example.com" } }),
  );
  const [root, origin, state] = ["app", "origin.git", "state"].map(d => path.join(parent, d));
  fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(root, ".claude", "workflows", "settings.yaml"), SETTINGS);
  git(parent, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, ".gitignore"), "queue.yaml*\n.claude/\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "first");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "main");
  const file = path.join(root, "queue.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 1\ncloud_slots: 3\ncloud_account: ${accountMark()}\ntasks:\n  - { id: A, status: running, window: cloud, cloud: true, repo: ${root}, touches: [ A.ts ], difficulty: 3, text: do it }\n`,
  );
  const trust = new TrustStore(path.join(state, "trust.json"));
  trust.addProject(root);
  const storage = new InMemoryStorage();
  const now = new Date().toISOString();
  void storage.write("d1", {
    session_id: "d1",
    stack: [{ workflow: "batch", current_state: "collect", started_at: now }],
    active_frame: 0,
    history: [],
    context: { queue_file: file, task_workflow: "batch-task", claude_code_pid: OWNER },
    started_at: now,
    updated_at: now,
  } as unknown as SessionState);
  const engine = new Engine(storage, new Loader(state, state, null), new Executor());
  const w = {
    clock: Date.parse("2026-05-01T13:35:00Z"),
    pass: () =>
      new CloudWatch({
        storage,
        engine,
        trust,
        stateDir: state,
        owner: OWNER,
        now: () => w.clock,
        platform: "linux",
        launch: () => Promise.resolve({ kind: "started", link: LINK }),
      }).pass(),
    line: () => readQueue(file).lines.find(l => l.id === "A")!,
    said: () => handbacksOf(storage.read("d1")!.context).map(h => h.text),
    /** The cloud session tells its step, changed just now by the clock of the test. */
    tell: () => {
      const at = path.join(parent, "teller");
      if (!fs.existsSync(at)) git(parent, "clone", "-q", origin, at);
      git(at, "checkout", "-q", "--orphan", "told");
      git(at, "rm", "-rfq", "--ignore-unmatch", ".");
      fs.writeFileSync(
        path.join(at, STATUS_FILE),
        JSON.stringify({
          v: 1,
          task: "A",
          run: w.line().meta.cloud_started,
          workflow: "slice-worker",
          state: "gate",
          since: new Date(w.clock).toISOString(),
          limit_s: 3600,
          changed: new Date(w.clock).toISOString(),
        }),
      );
      git(at, "add", "-A");
      git(at, "commit", "-qm", "told");
      git(at, "push", "-qf", "origin", "told:cloud/A-status");
      git(at, "checkout", "-q", "main");
      git(at, "branch", "-qD", "told");
    },
    /** The cloud session leaves a READY result. */
    result: () => {
      const at = path.join(parent, "result");
      git(parent, "clone", "-q", origin, at);
      git(at, "checkout", "-qb", "cloud/A-result");
      fs.writeFileSync(path.join(at, "run.md"), "RESULT: READY\n");
      git(at, "add", "-A");
      git(at, "commit", "-qm", "result");
      git(at, "push", "-q", "origin", "cloud/A-result");
    },
  };
  await w.pass();
  expect(w.line().meta.cloud_session).toBe(LINK);
  return w;
}

describe("the time limit of a cloud run", () => {
  it("does not fail a run whose status changed minutes before the limit", async () => {
    const w = await started();
    const start = w.clock;
    w.clock = start + 2 * HOUR - 4 * MINUTE;
    w.tell();
    await w.pass();
    w.clock = start + 2 * HOUR;
    await w.pass();
    expect({ status: w.line().status, said: w.said() }).toEqual({ status: "running", said: [] });
  });

  it("takes a result pushed after the line was failed for time", async () => {
    const w = await started();
    // silent since its start, far past any limit
    w.clock += 100 * HOUR;
    await w.pass();
    expect(w.line().status).toBe("failed");
    w.result();
    w.clock += MINUTE;
    await w.pass();
    const { status, meta } = w.line();
    expect([status, meta.cloud_result]).toEqual(["pending", "cloud/A-result"]);
  });
});
