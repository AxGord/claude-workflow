import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { pickQueue } from "./queue.js";
import { InMemoryStorage } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// A Codex line whose reviewer ends its message with a verdict line carrying fields of its own
// (`design=` / `open=`, asked for by an extending workflow's reviewer prompt).
async function line(verdictLine: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-verdict-")));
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
  fs.writeFileSync(
    path.join(settings, "settings.local.yaml"),
    JSON.stringify({
      codex: { accounts: { fixture: path.join(dir, "account") }, on_failure: "claude" },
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

  const scripts = path.join(dir, "scripts");
  fs.mkdirSync(scripts);
  for (const name of ["batch-sync.sh", "review-class.sh"])
    fs.copyFileSync(path.join(root, "scripts", name), path.join(scripts, name));
  fs.writeFileSync(
    path.join(scripts, "wf-queue"),
    `#!/bin/sh
case "$2 $3" in
  '--header sync_build') printf '%s\\n' 'true';;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(dir, "verdict.txt"), `${verdictLine}\n`);
  fs.writeFileSync(
    path.join(scripts, "wf-codex"),
    `#!/bin/sh
set -eu
case "$1" in
  --failure-mode) echo claude; exit 0;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --cwd) wt=$2;;
    --last-message) last=$2;;
    --result) result=$2;;
  esac
  shift 2
done
case "$(basename "$last" .last.md)" in
  codex-execute)
    mkdir -p "$wt.log"
    printf 'research findings\\n' > "$wt.log/report.md"
    git -C "$wt" commit -qm work --allow-empty
    echo DONE > "$last"
    ;;
  codex-review)
    { printf 'Reviewed the report.\\n'; cat "${dir}/verdict.txt"; } > "$last"
    ;;
  *) exit 2;;
esac
printf '{"account":"fixture"}\\n' > "$result"
echo 1
`,
    { mode: 0o755 },
  );
  class FixtureExecutor extends Executor {
    override execute(state: StateDefinition, vars: Record<string, unknown>, ctx?: ExecContext) {
      return super.execute(
        { ...state, resource: undefined, env: { ...state.env, WF_PLUGIN_ROOT: dir } },
        vars,
        ctx && { ...ctx, onDetached: undefined },
      );
    }
  }
  const storage = new InMemoryStorage();
  const loader = new Loader(path.join(root, "templates"), path.join(dir, "workflows"), null);
  const executor = new FixtureExecutor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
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
    move: (route: string, set?: Record<string, unknown>) =>
      engine.transition(sessionId, route, undefined, set),
    context: () => storage.read(sessionId)!.context,
  };
}

async function review(verdict: string) {
  const { move, context } = await line(verdict);
  await move("prepare");
  await move("codex");
  const base = git(String(context().cwd), "rev-parse", "HEAD");
  git(String(context().wt), "reset", "-q", "--hard", base);
  const next = await move("codex", { review_model: "codex:fixture", reviewed_sha: base });
  const states = next.history.map(h => h.to);
  const end = states.lastIndexOf("batch_codex_review_end");
  expect(end).toBeGreaterThan(-1);
  // The reviewer's line, byte for byte, then the engine's own fields.
  expect(String(context().review_text).startsWith(`${verdict} review=`)).toBe(true);
  expect(String(context().fix_cause).startsWith(`${verdict} review=`)).toBe(true);
  return states.slice(end + 1);
}

it("files the reviewer's verdict line with its own fields unchanged", async () => {
  await review("VERDICT MERGE design=ok open=none");
}, 30_000);

it("files a FIXES line with a colon and wide spacing as written and still routes to the fix", async () => {
  const states = await review("VERDICT FIXES:   design=ok  open=none");
  expect(states).toContain("work");
}, 30_000);

it("files a bare MERGE line unchanged and still routes it as a MERGE", async () => {
  const states = await review("MERGE:  design=ok open=none");
  expect(states).not.toContain("work");
  expect(states).not.toContain("blocked");
}, 30_000);
