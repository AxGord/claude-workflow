// ENG-CODEX-REVIEW-NO-ACCOUNT-WAIT: in failure mode `claude`, a Codex review of batch-task whose only
// account another run holds takes the Claude route at once, not after the account frees; in failure
// mode `wait` it still waits for that account. The real template, scripts/wf-codex and its CLI against
// a stub `codex` binary (WF_CODEX_BIN) and a private pool. The Codex supervisor needs macOS or Linux.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accountLock } from "./codex.js";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { pickQueue } from "./queue.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) cleanupDir(dir);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// The plugin the exec states see: the real wf-codex wrapper over a build of the current sources.
async function buildPlugin(plugin: string): Promise<void> {
  const scripts = path.join(plugin, "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of ["wf-codex", "batch-sync.sh", "review-class.sh"])
    fs.copyFileSync(path.join(root, "scripts", name), path.join(scripts, name));
  fs.chmodSync(path.join(scripts, "wf-codex"), 0o755);
  fs.writeFileSync(
    path.join(scripts, "wf-queue"),
    `#!/bin/sh
case "$2 $3" in
  '--header sync_build') printf '%s\\n' 'true';;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
  fs.symlinkSync(path.join(root, "node_modules"), path.join(plugin, "node_modules"), "dir");
  for (const entry of ["codex-cli", "codex-supervisor", "pool-command", "wf-run"])
    await build({
      entryPoints: [path.join(root, "src", `${entry}.ts`)],
      bundle: true,
      external: ["koffi"],
      platform: "node",
      format: "esm",
      target: "node18",
      banner: {
        js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
      },
      outfile: path.join(plugin, "build", `${entry}.js`),
      logLevel: "silent",
    });
}

async function codexLine(onFailure: "claude" | "wait") {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-held-")));
  const task = path.basename(dir);
  scratch.push(dir, path.join("/tmp/wf-batch-logs", task));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "commit", "-qm", "base", "--allow-empty");
  const settings = path.join(repo, ".claude", "workflows");
  fs.mkdirSync(settings, { recursive: true });
  fs.mkdirSync(path.join(dir, "account"));
  fs.writeFileSync(
    path.join(settings, "settings.local.yaml"),
    JSON.stringify({
      codex: { accounts: { fixture: path.join(dir, "account") }, on_failure: onFailure },
    }),
  );
  git(repo, "add", ".claude");
  git(repo, "commit", "-qm", "fixture settings");

  const queue = path.join(dir, "queue", "queue.yaml");
  fs.mkdirSync(path.dirname(queue));
  fs.writeFileSync(
    queue,
    `batch_size: 1
tasks:
  - id: ${task}
    status: pending
    repo: ${repo}
    workflow: batch-task
    difficulty: 5
    executor: codex
    text: Research it.
`,
  );
  const [picked] = (await pickQueue(queue)).admitted;

  const plugin = path.join(dir, "plugin");
  await buildPlugin(plugin);

  // The stub `codex`: logs the stage it was launched for, then commits (execute) or says MERGE.
  const launchLog = path.join(dir, "launches");
  const stub = path.join(dir, "codex");
  fs.writeFileSync(
    stub,
    `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -C) wt=$2; shift;;
    -o) last=$2; shift;;
  esac
  shift
done
cat >/dev/null
stage=$(basename "$last" .last.md)
echo "$stage" >> "${launchLog}"
case "$stage" in
  codex-execute)
    mkdir -p "$wt/src" && printf 'export {};\\n' > "$wt/src/work.ts"
    git -C "$wt" add src/work.ts && git -C "$wt" commit -qm work || exit 1
    echo DONE > "$last";;
  *) echo MERGE > "$last";;
esac
printf '%s\\n' '{"type":"thread.started","thread_id":"fixture"}'
printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}'
`,
    { mode: 0o755 },
  );

  const poolDir = path.join(dir, "pool");
  class FixtureExecutor extends Executor {
    override execute(state: StateDefinition, vars: Record<string, unknown>, ctx?: ExecContext) {
      return super.execute(
        {
          ...state,
          resource: undefined,
          env: {
            ...state.env,
            WF_PLUGIN_ROOT: plugin,
            WF_POOL_DIR: poolDir,
            WF_CODEX_BIN: stub,
            // The fixture repo's own settings, also from its worktree outside the repo directory.
            WF_TEST_SETTINGS_ROOT: "",
          },
        },
        vars,
        ctx && { ...ctx, onDetached: undefined },
      );
    }
  }
  const storage = new InMemoryStorage();
  const loader = new Loader(path.join(root, "templates"), path.join(dir, "workflows"), null);
  const pool = new Pool(poolDir);
  const executor = new FixtureExecutor(pool, path.join(dir, "runs"));
  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start(
    "batch-task",
    undefined,
    undefined,
    picked.repo,
    undefined,
    { task: picked.id, executor: "codex", difficulty: "5", queue_file: queue },
  );
  return {
    dir,
    pool,
    move: (route: string, set?: Record<string, unknown>) =>
      engine.transition(sessionId, route, undefined, set),
    context: () => storage.read(sessionId)!.context,
    launches: () =>
      fs.existsSync(launchLog) ? fs.readFileSync(launchLog, "utf8").trim().split("\n") : [],
  };
}

// The review row of the line, as model_table sets it for a Codex review.
const CODEX_REVIEW = {
  review_model: "codex:fixture",
  review_effort: "high",
  accounts_review: "fixture",
};

async function atReview(onFailure: "claude" | "wait") {
  const line = await codexLine(onFailure);
  await line.move("prepare");
  // The execute stage finds the account free: Codex starts at once.
  const review = await line.move("codex");
  expect({ state: review.currentStateName, launches: line.launches() }).toEqual({
    state: "review",
    launches: ["codex-execute"],
  });
  return line;
}

// The only account, held as another Codex run holds it.
async function holdAccount({ dir, pool }: Awaited<ReturnType<typeof codexLine>>) {
  const holder = await pool.acquire(
    { threads: 0, locks: [accountLock("fixture")], cwd: dir, label: "another codex run" },
    { waitTimeoutMs: 1000 },
  );
  if (holder.status !== "granted") throw new Error("could not hold the account");
  return holder.lease;
}

describe.skipIf(process.platform === "win32")("batch-task Codex review and a busy account", () => {
  // Also the control of the next test: this fixture's review does reach Codex.
  it("launches Codex when the account is free", async () => {
    const { move, context, launches } = await atReview("claude");
    await move("codex", CODEX_REVIEW);
    expect(launches()).toEqual(["codex-execute", "codex-review"]);
    expect(String(context().review_text)).toContain("MERGE");
  }, 90_000);

  it("takes the Claude route at once in failure mode claude when the account is held", async () => {
    const line = await atReview("claude");
    const lease = await holdAccount(line);
    let timer: NodeJS.Timeout | undefined;
    let next: ReturnType<typeof line.move> | undefined;
    try {
      next = line.move("codex", CODEX_REVIEW);
      // Seconds, with room for a loaded host: the step's own limit is three hours.
      const state = await Promise.race([
        next.then(result => result.currentStateName),
        new Promise<string>(resolve => {
          timer = setTimeout(() => resolve("batch_codex_run, still waiting after 20 s"), 20_000);
        }),
      ]);
      expect({ state, launches: line.launches() }).toEqual({
        state: "batch_codex_review_claude",
        launches: ["codex-execute"],
      });
    } finally {
      clearTimeout(timer);
      await lease.release();
      // A run still waiting gets the account now; let it end before the fixture is removed.
      await next;
    }
  }, 90_000);

  it("still waits for a held account in failure mode wait", async () => {
    const line = await atReview("wait");
    const lease = await holdAccount(line);
    let ended = false;
    const next = line.move("codex", CODEX_REVIEW).finally(() => (ended = true));
    try {
      await vi.waitFor(
        async () => expect(ended || (await line.pool.status()).waiting.length > 0).toBe(true),
        { timeout: 30_000, interval: 100 },
      );
      // Longer than claude mode's one second, twice over: that bound here would end both attempts.
      await new Promise(resolve => setTimeout(resolve, 3_000));
      expect({ ended, launches: line.launches() }).toEqual({
        ended: false,
        launches: ["codex-execute"],
      });
    } finally {
      await lease.release();
      await next;
    }
    expect(line.launches()).toEqual(["codex-execute", "codex-review"]);
    expect(String(line.context().review_text)).toContain("MERGE");
  }, 90_000);
});
