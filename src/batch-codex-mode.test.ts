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

// A line whose header executor is codex but whose worker changed docs only: review_scope
// classes it `light`, the model_table gives the review stage a Claude model, and the
// driver's `codex` route (the header says executor: codex) reaches batch_codex_mode.
// With `empty`, the worker's commit changes nothing (a research line: its deliverable is the report).
async function lightCodexLine(empty = false) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-mode-")));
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
  '--header sync_build') printf '%s\n' 'true';;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(scripts, "wf-codex"),
    `#!/bin/sh
set -eu
case "$1" in
  --failure-mode)
    [ "$(cat "${dir}/mode" 2>/dev/null)" != fail ] || exit 3
    cat "${dir}/mode" 2>/dev/null || echo claude
    exit 0;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --cwd) wt=$2;;
    --last-message) last=$2;;
    --result) result=$2;;
    --prompt) prompt=$2; printf '%s' "$2" > "${dir}/prompt.txt";;
    --add-dir) adddir=$2;;
  esac
  shift 2
done
case "$(basename "$last" .last.md)" in
  codex-execute)
    ${
      empty
        ? `mkdir -p "$wt.log"
    printf 'research findings\\n' > "$wt.log/report.md"
    git -C "$wt" commit -qm work --allow-empty`
        : `mkdir -p "$wt/docs"
    printf 'report\\n' > "$wt/docs/report.md"
    git -C "$wt" add docs/report.md
    git -C "$wt" commit -qm work`
    }
    echo DONE > "$last"
    ;;
  codex-review)
    ${
      empty
        ? `# The reviewer is granted the log directory and the brief names the report in it: MERGE only
    # when the report is readable there, else FIXES.
    report="$adddir/report.md"
    case "$prompt" in
      *"$report"*) [ -s "$report" ] && echo MERGE > "$last" || echo "FIXES: the report is unreadable" > "$last";;
      *) echo "FIXES: the brief does not name the report" > "$last";;
    esac`
        : 'echo MERGE > "$last"'
    }
    ;;
  *) exit 2;;
esac
printf '{"account":"fixture"}\n' > "$result"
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
    {
      task: picked.id,
      executor: "codex",
      difficulty: "5",
      queue_file: queue,
    },
  );
  return {
    move: (route: string, set?: Record<string, unknown>) =>
      engine.transition(sessionId, route, undefined, set),
    context: () => storage.read(sessionId)!.context,
    prompt: () => fs.readFileSync(path.join(dir, "prompt.txt"), "utf8"),
    failureMode: (mode: string) => fs.writeFileSync(path.join(dir, "mode"), mode),
  };
}

it("takes the Claude review route for a docs-only line of an executor: codex header (review model resolves to sonnet)", async () => {
  const { move, context } = await lightCodexLine();
  await move("prepare");
  const review = await move("codex");
  expect(review.currentStateName).toBe("review");
  expect(String(context().review_class).trim()).toBe("light");
  expect(context().review_model).toBe("sonnet");

  // The driver took `codex` (the header says executor: codex). The review of a Claude model must
  // follow the Claude route (reach a verdict step), not stop at blocked.
  const next = await move("codex");
  expect(next.currentStateName).toBe("batch_codex_review_claude");
  expect(next.history.map(h => h.to)).toContain("batch_codex_mode");
  expect(next.prompt).toContain("is not a Codex model: reviewing with Claude");
}, 30_000);

// Every other way batch_codex_mode ends in `blocked` names its reason in the prompt the parent reads.
it.each([
  [
    "a non-Codex execute model",
    undefined,
    "No Codex model selected for the execute stage (model 'sonnet')",
  ],
  ["a failing wf-codex --failure-mode", "fail", "wf-codex --failure-mode failed (exit 3)"],
  ["an unknown failure mode", "bogus", "Unknown Codex failure mode 'bogus'"],
])(
  "names the reason at blocked for %s",
  async (_name, mode, reason) => {
    const { move, failureMode } = await lightCodexLine();
    await move("prepare");
    if (mode) failureMode(mode);
    const blocked = await move("codex", mode ? undefined : { model: "sonnet" });
    expect(blocked.currentStateName).toBe("blocked");
    expect(blocked.prompt).toContain(reason);
  },
  30_000,
);

it("names the reason at blocked when the review brief refuses the task id", async () => {
  const { move } = await lightCodexLine(true);
  await move("prepare");
  await move("codex");
  const blocked = await move("codex", { review_model: "codex:fixture", task: "bad id" });
  expect(blocked.currentStateName).toBe("blocked");
  expect(blocked.prompt).toContain("The task id 'bad id' is empty or has a character outside");
}, 30_000);

// A research line commits nothing reviewable: the bundled classifier calls an empty diff `code`, the
// Codex review runs on the report named in its brief, and the verdict reaches the owner gate or land.
it("reviews an empty-diff executor: codex line by its report on the Codex route", async () => {
  const { move, context, prompt } = await lightCodexLine(true);
  await move("prepare");
  const review = await move("codex");
  expect(review.currentStateName).toBe("review");
  expect(String(context().review_class).trim()).toBe("code");
  expect(review.prompt).toContain("When that diff is empty");
  expect(review.prompt).toContain("report.md");

  // The research handoff: the worker's report is in its log directory and the branch holds nothing
  // beyond the base (the fixture's empty commit only passes work_check), so the reviewed tip is the base.
  const base = git(String(context().cwd), "rev-parse", "HEAD");
  git(String(context().wt), "reset", "-q", "--hard", base);
  expect(git(String(context().cwd), "diff", "--name-only", `HEAD...${base}`)).toBe("");
  expect(fs.readFileSync(`${String(context().wt)}.log/report.md`, "utf8")).toContain(
    "research findings",
  );

  const next = await move("codex", { review_model: "codex:fixture", reviewed_sha: base });
  expect(next.currentStateName).not.toBe("blocked");
  expect(context().review_text).not.toContain("FIXES");
  expect(next.history.map(h => h.to)).toContain("batch_codex_review_end");
  expect(String(context().review_text).startsWith("MERGE review=")).toBe(true);
  expect(context().codex_brief).toContain("When that diff is empty");
  expect(prompt()).toContain("report.md");
}, 30_000);
