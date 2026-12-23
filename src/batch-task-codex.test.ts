import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { pickQueue } from "./queue.js";
import { createFixtureDir, InMemoryStorage } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function fixture(
  workflow: string,
  mode: "wait" | "claude" = "wait",
  taskExecutor: "codex" | "claude" = "codex",
) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-batch-codex-")));
  const task = path.basename(dir);
  scratch.push(dir, path.join("/tmp/wf-batch-logs", task));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "commit", "-qm", "base", "--allow-empty");

  const workflows = path.join(dir, "workflows");
  fs.mkdirSync(workflows);
  fs.writeFileSync(path.join(workflows, "heir.yaml"), "name: heir\nextends: batch-task\n");
  fs.writeFileSync(
    path.join(workflows, "heir-without-fix.yaml"),
    `name: heir-without-fix
extends: batch-task
model_table:
  stages:
    execute: {1-10: sonnet high}
    review: {1-10: opus high}
    review_verify: {1-10: sonnet high}
`,
  );
  const settings = path.join(repo, ".claude", "workflows");
  fs.mkdirSync(settings, { recursive: true });
  fs.writeFileSync(
    path.join(settings, "settings.local.yaml"),
    JSON.stringify({
      codex: {
        accounts: { fixture: path.join(dir, "account") },
        on_failure: mode,
        stage_bands: {
          fix: { "1-10": { model: "fixture-fix", effort: "high", account: "fixture" } },
          review_verify: {
            "1-10": { model: "fixture-verify", effort: "high", account: "fixture" },
          },
        },
      },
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
    executor: ${taskExecutor}
    text: Make a change.
`,
  );
  const [picked] = (await pickQueue(queue)).admitted;
  expect(picked).toMatchObject({ executor: taskExecutor, difficulty: 5, workflow });

  const scripts = path.join(dir, "scripts");
  const events = path.join(dir, "events");
  fs.mkdirSync(scripts);
  for (const name of ["batch-sync.sh", "review-class.sh"])
    fs.copyFileSync(path.join(root, "scripts", name), path.join(scripts, name));
  fs.writeFileSync(
    path.join(scripts, "wf-queue"),
    `#!/bin/sh
case "$2 $3" in
  '--header sync_build') printf '%s\n' 'printf "gate %s\n" "$(git rev-parse HEAD)" >> "$FIXTURE_EVENTS"';;
esac
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(scripts, "wf-codex"),
    `#!/bin/sh
set -eu
case "$1" in
  --failure-mode) echo "${mode}"; exit 0;;
  --wait-reset) printf 'wait %s\n' "$2" >> "$FIXTURE_EVENTS"; exit 0;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --cwd) wt=$2;;
    --prompt) brief=$2;;
    --last-message) last=$2;;
    --result) result=$2;;
    --model) model=$2;;
    --chain) model=$(node -p '"codex:" + JSON.parse(process.argv[1])[0].model.replace(/^codex:/, "")' "$2");;
    --agent-type) agent_type=$2;;
  esac
  shift 2
done
stage=$(basename "$last" .last.md)
case "$stage" in
  codex-execute)
    printf 'first\n' > "$wt/feature.ts"
    git -C "$wt" add feature.ts
    git -C "$wt" commit -qm work
    echo DONE > "$last"
    ;;
  codex-fix)
    printf '%s\n' "$brief" > "$wt.log/fix-brief"
    if printf '%s' "$brief" | grep -q 'directed by the parent' && [ ! -f "$wt.log/limited" ]; then
      touch "$wt.log/limited"
      echo '{"all_accounts_limited":true,"limit_answers":[{"account":"fixture","resets_at":"2100-01-01T00:00:00Z"}],"limit":{"resets_at":"2100-01-01T00:00:00Z"}}' > "$result"
      exit 76
    fi
    if ! printf '%s' "$brief" | grep -q 'leave the existing tip'; then
      printf 'fixed\n' > "$wt/feature.ts"
      git -C "$wt" commit -qam fixed --amend
    fi
    echo DONE > "$last"
    ;;
  codex-review|codex-review_verify)
    [ "$agent_type" = workflow:reviewer ]
    sha=$(git -C "$wt" rev-parse HEAD)
    printf '%s' "$brief" | grep -Fq "$sha"
    if grep -q '^codex-review ' "$FIXTURE_EVENTS"; then
      echo MERGE > "$last"
    else
      printf 'FIXES:\n1. Fix the fixture.\n' > "$last"
    fi
    ;;
  *) exit 2;;
esac
printf '%s %s %s\n' "$stage" "$model" "$(git -C "$wt" rev-parse HEAD)" >> "$FIXTURE_EVENTS"
printf '{"account":"fixture","model":"%s"}\n' "$model" > "$result"
echo 17
`,
    { mode: 0o755 },
  );

  // The actual workflow execs use the fake plugin. Pool leases and exec recovery
  // are exercised on the host by their own tests.
  class FixtureExecutor extends Executor {
    override execute(state: StateDefinition, vars: Record<string, unknown>, ctx?: ExecContext) {
      return super.execute(
        {
          ...state,
          resource: undefined,
          env: { ...state.env, WF_PLUGIN_ROOT: dir, FIXTURE_EVENTS: events },
        },
        vars,
        ctx && { ...ctx, onDetached: undefined },
      );
    }
  }
  const storage = new InMemoryStorage();
  const loader = new Loader(path.join(root, "templates"), workflows, null);
  const executor = new FixtureExecutor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start(workflow, undefined, undefined, picked.repo, undefined, {
    task: picked.id,
    executor: picked.executor!,
    difficulty: String(picked.difficulty),
    queue_file: queue,
  });
  const move = (route: string, set?: Record<string, string>) =>
    engine.transition(sessionId, route, undefined, set);
  const context = () => storage.read(sessionId)!.context;
  return {
    engine,
    storage,
    sessionId,
    move,
    context,
    events: () => fs.readFileSync(events, "utf8").trim().split("\n"),
    worktree: path.join(dir, ".wt", "repo", task),
  };
}

it.each([
  ["batch-task", "codex:fixture-fix"],
  ["heir", "codex:fixture-fix"],
  ["heir-without-fix", "codex:gpt-6.2-sol"],
])(
  "runs an opted-in %s through Codex work, review FIXES, fix and verification",
  async (workflow, fixModel) => {
    const { move, context, events, worktree } = await fixture(workflow, "claude");
    const work = await move("prepare");
    expect(work.prompt).toContain("codex:gpt-6.2-sol");
    expect(work.availableTransitions).toHaveProperty("codex", "work_codex");
    const review = await move("codex");
    const first = git(worktree, "rev-parse", "HEAD");
    expect(review.currentStateName).toBe("review");
    expect(review.availableTransitions).toHaveProperty("codex", "review_codex");
    expect((await move("codex")).currentStateName).toBe("work");
    const cause = String(context().fix_cause);
    expect(cause.startsWith("FIXES: review=")).toBe(true);
    const verify = await move("codex_fix", { fix_cause: cause });
    const fixed = git(worktree, "rev-parse", "HEAD");
    expect(fixed).not.toBe(first);
    expect(fs.readFileSync(`${worktree}.log/fix-brief`, "utf8")).toContain(cause);
    expect(verify.prompt).toContain("Review 2 of 3");
    expect(verify.availableTransitions).toHaveProperty("codex_verify", "review_verify_codex");
    const landed = await move("codex_verify");
    expect(landed.currentStateName).toBe("(completed)");
    expect(landed.history.some(entry => entry.to === "done")).toBe(true);
    expect(events()).toEqual([
      `codex-execute codex:gpt-6.2-sol ${first}`,
      `gate ${first}`,
      `codex-review codex:gpt-6.2-sol ${first}`,
      `codex-fix ${fixModel} ${fixed}`,
      `gate ${fixed}`,
      `codex-review_verify codex:fixture-verify ${fixed}`,
    ]);
    expect(context().tokens_codex).toBe("68");
  },
  30_000,
);

it("keeps the execute row available to a Claude heir without a fix stage", async () => {
  const { move, context, worktree } = await fixture("heir-without-fix", "claude", "claude");
  const work = await move("prepare");
  expect(work.prompt).toContain("model sonnet, effort high");
  fs.writeFileSync(path.join(worktree, "feature.ts"), "fixture\n");
  git(worktree, "add", "feature.ts");
  git(worktree, "commit", "-qm", "work");
  await move("check");
  const fix = await move("fix", { review_text: "VERDICT FIXES: correct the fixture" });
  expect(fix.prompt).toContain("empty = `model` / `effort`");
  expect(context()).toMatchObject({ model: "sonnet", effort: "high" });
  expect(context()).not.toHaveProperty("model_fix");
});

it("records the first Claude worker link and row as execute", async () => {
  const { move, context, engine, storage, sessionId, worktree } = await fixture(
    "batch-task",
    "claude",
    "claude",
  );
  await move("prepare");
  const worker = await engine.start("subagent", undefined, sessionId, worktree);
  await engine.linkAgent(worker.sessionId, "aebad64149cc767ba");
  expect(storage.read(worker.sessionId)?.agent_links).toEqual([
    expect.objectContaining({ state: "work", stage: "execute" }),
  ]);
  expect(context().stages_first).toEqual({ execute: { model: "sonnet", effort: "high" } });
  expect(context().stages_executors).toEqual({ execute: ["claude"] });
});

it.each([
  ["custom", undefined],
  ["batch-task", undefined],
  ["heir", "batch-task"],
])("lets %s consume a stored brief in its own repair action", async (workflow, base) => {
  const dir = createFixtureDir({
    [workflow]: {
      extends: base,
      initial: "blocked",
      states: {
        blocked: { prompt: "Blocked", transitions: { parent_fix: "parent_fix" } },
        parent_fix: {
          type: "exec",
          command: "true",
          context_set: {
            fix_cause: "{{context.parent_fix_brief}}",
            parent_fix_brief: "",
          },
          on_success: "repaired",
          on_error: "blocked",
        },
        repaired: { prompt: "Repaired", transitions: { done: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
  });
  scratch.push(dir);
  const storage = new InMemoryStorage();
  const loader = new Loader(path.join(root, "templates"), dir, null);
  const executor = new Executor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
  vi.spyOn(executor, "execute").mockResolvedValue({
    type: "exec",
    success: true,
    exit_code: 0,
    stdout: "",
    stderr: "",
  });
  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start(workflow, undefined, undefined, dir);
  const brief = "Repair the task";
  await engine.setContext(sessionId, "parent_fix_brief", brief);
  expect((await engine.transition(sessionId, "parent_fix")).currentStateName).toBe("repaired");
  expect(storage.read(sessionId)?.context).toMatchObject({
    fix_cause: brief,
    parent_fix_brief: "",
  });
});

it.each(["batch-task", "heir"])(
  "requires a fresh parent brief in %s and sends a changed tip through check, build and exact review",
  async workflow => {
    const { engine, sessionId, move, context, events, worktree } = await fixture(workflow);
    await move("prepare");
    await move("codex");
    await move("codex");
    await move("blocked");
    await engine.setContext(sessionId, "parent_fix_brief", "a stored brief");
    await expect(move("parent_fix")).rejects.toThrow("supply a nonempty parent_fix_brief");
    await expect(move("parent_fix", { parent_fix_brief: " " })).rejects.toThrow(
      "supply a nonempty parent_fix_brief",
    );
    const first = git(worktree, "rev-parse", "HEAD");
    const unchanged = await move("parent_fix", { parent_fix_brief: "leave the existing tip" });
    expect(unchanged.currentStateName).toBe("work_unverified");
    expect(unchanged.prompt).toContain("left");
    expect(events().filter(event => event.startsWith("gate "))).toEqual([`gate ${first}`]);
    await move("blocked");

    const brief = "Amend the feature as directed by the parent.";
    const review = await move("parent_fix", { parent_fix_brief: brief });
    const amended = git(worktree, "rev-parse", "HEAD");
    expect(amended).not.toBe(first);
    expect(review.currentStateName).toBe("review");
    expect(review.prompt).toContain("Review 1 of 3");
    expect(review.history.flatMap(entry => (entry.to ? [entry.to] : [])).slice(-6)).toEqual([
      "work_check",
      "sync",
      "sync_rebuild",
      "review_scope",
      "fix_scope",
      "review",
    ]);
    expect(context()).toMatchObject({
      reviewed_sha: amended,
      built_sha: amended,
      parent_fix_brief: "",
    });
    expect(events()).toContain("wait 2100-01-01T00:00:00Z");
    expect(fs.readFileSync(`${worktree}.log/fix-brief`, "utf8")).toContain(brief);
    expect((await move("codex")).history.some(entry => entry.to === "done")).toBe(true);
    expect(events().slice(-3)).toEqual([
      `codex-fix codex:fixture-fix ${amended}`,
      `gate ${amended}`,
      `codex-review codex:gpt-6.2-sol ${amended}`,
    ]);
  },
  30_000,
);
