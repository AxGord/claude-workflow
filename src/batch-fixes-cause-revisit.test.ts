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
import { formatStatus } from "./tools.js";
import type { StateDefinition } from "./types.js";

const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// (copied fixture) A Codex line whose reviewer ends its message with a verdict line carrying fields of its own
// (`design=` / `open=`, asked for by an extending workflow's reviewer prompt).
async function line(verdictLine: string, workflow = "batch-task") {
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
    workflow: ${workflow}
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
  // An heir like a project's own: its `work` and its Claude fallback replace the bundled states whole
  // (no `signal_vars`, no `full_on_revisit`, `fix` straight to `work`).
  fs.mkdirSync(path.join(dir, "workflows"));
  fs.writeFileSync(
    path.join(dir, "workflows", "heir.yaml"),
    JSON.stringify({
      name: "heir",
      extends: "batch-task",
      states: {
        work: {
          max_visits: 10,
          prompt: "{{stderr}}\nheir work, visit {{visits.work}}",
          transitions: {
            check: "work_check",
            blocked: "blocked",
            codex: "work_codex",
            codex_fix: "fix_codex",
          },
        },
        batch_codex_review_claude: {
          claude_fallback: true,
          full_on_revisit: true,
          prompt: "heir review",
          transitions: { land: "look_route", fix: "work", reject: "blocked" },
        },
      },
    }),
  );
  const storage = new InMemoryStorage();
  const loader = new Loader(path.join(root, "templates"), path.join(dir, "workflows"), null);
  const executor = new FixtureExecutor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start(workflow, undefined, undefined, picked.repo, undefined, {
    task: picked.id,
    executor: "codex",
    difficulty: "5",
    queue_file: queue,
  });
  return {
    task,
    move: (route: string, set?: Record<string, unknown>) =>
      engine.transition(sessionId, route, undefined, set),
    context: () => storage.read(sessionId)!.context,
  };
}

const VERDICT = "VERDICT FIXES the retry loop drops the cause design=no";

async function toReview() {
  const { move, context } = await line(VERDICT);
  await move("prepare");
  await move("codex");
  const base = git(String(context().cwd), "rev-parse", "HEAD");
  git(String(context().wt), "reset", "-q", "--hard", base);
  return { move, context, base };
}

function causeLine(prompt: string): string {
  const m = /A cause already recorded by the workflow is shown here: (.*)/.exec(prompt);
  return m ? m[1] : "";
}

it("a Codex FIXES review -> work revisit renders the cause in the work prompt", async () => {
  const { move, base } = await toReview();
  const next = await move("codex", { review_model: "codex:fixture", reviewed_sha: base });
  expect(next.history.map(h => h.to)).toContain("work");
  expect(causeLine(next.prompt)).toContain(VERDICT);
  expect(causeLine(next.prompt)).toContain("review=");
}, 30_000);

it("a Claude FIXES review -> work revisit renders the cause in the work prompt", async () => {
  const { move, base } = await toReview();
  expect(base).toBeTruthy();
  const review = `${VERDICT} review=/tmp/wf-batch-logs/x/review.md design=no`;
  const next = await move("fix", { review_text: review });
  expect(causeLine(next.prompt)).toContain(VERDICT);
  expect(causeLine(next.prompt)).toContain("review=");
}, 30_000);

// The heir's `work` has neither `signal_vars` nor `full_on_revisit`: its revisit reply is the short one.
async function toHeirReview() {
  const { move, context, task } = await line(VERDICT, "heir");
  await move("prepare");
  await move("codex");
  const base = git(String(context().cwd), "rev-parse", "HEAD");
  git(String(context().wt), "reset", "-q", "--hard", base);
  return { move, context, base, task };
}

function shortReply(next: Parameters<typeof formatStatus>[0]): string {
  expect(next.currentStateName).toBe("work");
  expect(next.currentState.full_on_revisit).toBeUndefined();
  return formatStatus(next);
}

function expectCause(reply: string, task: string) {
  expect(reply).toContain("Revisit #2");
  expect(reply).toContain(`SIGNAL context.fix_cause: ${VERDICT}`);
  expect(reply).toContain(`SIGNAL context.review_file: /tmp/wf-batch-logs/${task}/review.md`);
}

it("a Codex FIXES review -> the short revisit reply of work carries the verdict and the review path", async () => {
  const { move, base, task } = await toHeirReview();
  const next = await move("codex", { review_model: "codex:fixture", reviewed_sha: base });
  expectCause(shortReply(next), task);
}, 30_000);

// The documented Claude route: the reviewer files /tmp/wf-batch-logs/<task>/review.md and the driver takes `fix`
// with no `set` (its worker's cause is the verdict line plus "read <that file> whole").
it("a Claude FIXES review taken by `fix` with no set -> the short revisit reply of work carries the filed verdict and path", async () => {
  const { move, task } = await toHeirReview();
  const file = path.join("/tmp/wf-batch-logs", task, "review.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `# Review of ${task}\n\n## ${VERDICT}\n\n1. keep the cause\n\n## Notes (non-blocking)\nnone\n`,
  );
  const next = await move("fix");
  expectCause(shortReply(next), task);
}, 30_000);

it("a Claude fallback review of a Codex line: FIXES records the cause and the path", async () => {
  const { move, base, task } = await toHeirReview();
  const review = await move("codex", { review_model: "sonnet", reviewed_sha: base });
  expect(review.currentStateName).toBe("batch_codex_review_claude");
  // the handback names another file: the filed path is the engine's, not the reviewer's text
  const next = await move("fix", {
    review_text: `${VERDICT} review=/tmp/wf-batch-logs/other/review.md`,
  });
  expectCause(shortReply(next), task);
}, 30_000);
