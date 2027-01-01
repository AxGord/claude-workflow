// ENG-CLOUD-SILENT-RUN-TOLD-AT-ITS-STEP-LIMIT: a cloud run whose told step stands past its state's own limit is told to the
// main conversation once per told step, long before the time limit, and is not failed for it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMark } from "./cloud-account.js";
import { CloudWatch } from "./cloud-run.js";
import type { CloudStatus } from "./cloud-status.js";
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
const TOKENS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const RUN =
  "cloud: { run: { brief: 'echo do {{id}}', model: haiku, permission_mode: auto, result_branch: 'cloud/{{id}}-result', time_limit_hours: 8 } }\n";
const WITH_STATUS = RUN.replace("time_limit_hours", "status_branch: 'cloud/{{id}}-status', $&");

const dirs: string[] = [];
const envBefore = { ...process.env };
beforeEach(() => {
  for (const name of TOKENS) delete process.env[name];
});
afterEach(() => {
  for (const name of [...TOKENS, "CLAUDE_CONFIG_DIR"])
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

/** One started cloud line `A`, with a teller for its status branch. */
async function started(settings: string) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cloud-silent-")));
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
  fs.writeFileSync(path.join(root, ".claude", "workflows", "settings.yaml"), settings);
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
  await storage.write("d1", {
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
    clock: Date.parse("2026-05-01T10:00:00Z"),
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
    said: () =>
      handbacksOf(storage.read("d1")!.context)
        .filter(h => h.kind === "CLOUD" && h.acked === undefined)
        .map(h => h.text),
    ack: async () => {
      await storage.update("d1", s => ({
        ...s!,
        context: {
          ...s!.context,
          handbacks: handbacksOf(s!.context).map(h => ({ ...h, acked: new Date().toISOString() })),
        },
      }));
    },
    tell: (more: Partial<CloudStatus> = {}) => {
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
          workflow: "slice-pipeline",
          state: "orient",
          since: new Date(w.clock).toISOString(),
          limit_s: 3600,
          changed: new Date(w.clock).toISOString(),
          ...more,
        }),
      );
      git(at, "add", "-A");
      git(at, "commit", "-qm", "told");
      git(at, "push", "-qf", "origin", "told:cloud/A-status");
      git(at, "checkout", "-q", "main");
      git(at, "branch", "-qD", "told");
    },
  };
  await w.pass();
  expect(w.line().meta.cloud_session).toBe(LINK);
  return w;
}

describe("a silent cloud run", () => {
  it("is told to the main conversation once per told step, and is not failed", async () => {
    const w = await started(WITH_STATUS);
    w.tell();
    await w.pass();
    w.clock += 59 * MINUTE;
    await w.pass();
    expect(w.said()).toEqual([]);

    w.clock += 2 * MINUTE;
    await w.pass();
    await w.pass();
    expect(w.said()).toEqual([expect.stringMatching(/^CLOUD task=A: [\s\S]*orient/)]);
    expect(w.said()[0]).toContain(LINK);
    expect(w.line().status).toBe("running");
    await w.ack();
    await w.pass();
    expect(w.said()).toEqual([]);

    // a later step clears it, and is told in its turn once it stands too long
    w.tell({ state: "plan_spawn", limit_s: 1800 });
    await w.pass();
    expect(w.said()).toEqual([]);
    w.clock += 31 * MINUTE;
    await w.pass();
    expect(w.said()).toEqual([expect.stringMatching(/^CLOUD task=A: [\s\S]*plan_spawn/)]);

    // a record nobody took yet is retired by a later step
    w.tell({ state: "write" });
    await w.pass();
    expect(w.said()).toEqual([]);
  });

  it("is told when it took an answer and shows no new step, counted from the take", async () => {
    const w = await started(WITH_STATUS);
    const since = new Date(w.clock).toISOString();
    w.clock += 60 * MINUTE;
    w.tell({
      state: "plan_spawn",
      since,
      limit_s: 1800,
      took: { ask: "0123456789ab", route: "go" },
    });
    await w.pass();
    expect(w.said()).toEqual([]);
    w.clock += 31 * MINUTE;
    await w.pass();
    expect(w.said()).toEqual([expect.stringMatching(/^CLOUD task=A: [\s\S]*plan_spawn/)]);
  });

  it("says nothing without a status_branch", async () => {
    const w = await started(RUN);
    w.clock += 4 * 60 * MINUTE;
    await w.pass();
    expect(w.said()).toEqual([]);
    expect(w.line().status).toBe("running");
  });
});
