import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { InMemoryStorage } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

// The reviewer briefs bundled batch-task hands out, as rendered by a run that goes review → FIXES →
// fix → re-review: the Claude prompt of the `review` state and the brief Codex is launched with.
const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function renderedReviewBriefs() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-fixes-scope-")));
  const task = path.basename(dir);
  scratch.push(dir, path.join("/tmp/wf-batch-logs", task));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  const settings = path.join(repo, ".claude", "workflows");
  fs.mkdirSync(settings, { recursive: true });
  const row = (model: string) => ({ "1-10": { model, effort: "high", account: "fixture" } });
  fs.writeFileSync(
    path.join(settings, "settings.local.yaml"),
    JSON.stringify({
      codex: {
        accounts: { fixture: path.join(dir, "account") },
        on_failure: "claude",
        stage_bands: { fix: row("fixture-fix"), review_verify: row("fixture-verify") },
      },
    }),
  );
  git(repo, "add", ".claude");
  git(repo, "commit", "-qm", "base");

  const queue = path.join(dir, "queue.yaml");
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
    text: Make a change.
`,
  );

  const scripts = path.join(dir, "scripts");
  const workflows = path.join(dir, "workflows");
  fs.mkdirSync(scripts);
  fs.mkdirSync(workflows);
  for (const name of ["batch-sync.sh", "review-class.sh", "fixes-docs-only.sh"])
    fs.copyFileSync(path.join(root, "scripts", name), path.join(scripts, name));
  fs.writeFileSync(path.join(scripts, "wf-queue"), "#!/bin/sh\n", { mode: 0o755 });
  // Stands in for Codex: keeps each review brief it is launched with.
  fs.writeFileSync(
    path.join(scripts, "wf-codex"),
    `#!/bin/sh
set -eu
case "$1" in --failure-mode) echo claude; exit 0;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    --cwd) wt=$2;;
    --prompt) brief=$2;;
    --last-message) last=$2;;
    --result) result=$2;;
  esac
  shift 2
done
stage=$(basename "$last" .last.md)
case "$stage" in
  codex-execute)
    printf 'first\\n' > "$wt/feature.ts"
    git -C "$wt" add feature.ts
    git -C "$wt" commit -qm work
    echo DONE > "$last";;
  codex-fix)
    printf 'fixed\\n' > "$wt/feature.ts"
    git -C "$wt" commit -qam fixed --amend
    echo DONE > "$last";;
  codex-review)
    printf '%s\\n' "$brief" > "$FIXTURE_BRIEFS/$stage"
    printf 'FIXES:\\n1. Fix the fixture.\\n' > "$last";;
  codex-review_verify)
    printf '%s\\n' "$brief" > "$FIXTURE_BRIEFS/$stage"
    echo MERGE > "$last";;
esac
echo '{"account":"fixture","model":"codex:fixture"}' > "$result"
echo 1
`,
    { mode: 0o755 },
  );

  class FixtureExecutor extends Executor {
    override execute(state: StateDefinition, vars: Record<string, unknown>, ctx?: ExecContext) {
      return super.execute(
        {
          ...state,
          resource: undefined,
          env: { ...state.env, WF_PLUGIN_ROOT: dir, FIXTURE_BRIEFS: dir },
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
  const { sessionId } = await engine.start("batch-task", undefined, undefined, repo, undefined, {
    task,
    executor: "codex",
    difficulty: "5",
    queue_file: queue,
  });
  const move = (route: string, set?: Record<string, string>) =>
    engine.transition(sessionId, route, undefined, set);

  await move("prepare");
  const first = await move("codex");
  expect(first.currentStateName).toBe("review");
  await move("codex");
  const cause = String(storage.read(sessionId)?.context.fix_cause);
  const second = await move("codex_fix", { fix_cause: cause });
  expect(second.currentStateName).toBe("review");
  expect(second.prompt).toContain("Review 2 of 3");
  await move("codex_verify");

  const codex = (stage: string) => fs.readFileSync(path.join(dir, stage), "utf8");
  return {
    "claude round 1": first.prompt,
    "claude re-review": second.prompt,
    "codex round 1": codex("codex-review"),
    "codex re-review": codex("codex-review_verify"),
  };
}

// What the line asks each brief to say, matched loosely so the wording stays free.
const RULE: Record<string, RegExp> = {
  "restricts what may be a FIXES item": /FIXES only for/i,
  "sends the rest to `## Follow-up lines`": /## Follow-up lines/,
  "narrows FIXES on re-review": /FIXES only for[^.]*unresolved[^.]*regression/i,
};

it("every batch-task reviewer brief limits FIXES to the line's own defects", async () => {
  const briefs = await renderedReviewBriefs();
  const missing = Object.fromEntries(
    Object.entries(briefs).map(([name, text]) => {
      const flat = text.replace(/\s+/g, " ");
      return [name, Object.keys(RULE).filter(rule => !RULE[rule].test(flat))];
    }),
  );
  expect(missing).toEqual({
    "claude round 1": [],
    "claude re-review": [],
    "codex round 1": [],
    "codex re-review": [],
  });
  // The re-review clause applies by round number, so each brief has to name its own.
  const rounds = Object.values(briefs).map(
    text => /This is review round (\d)/.exec(text.replace(/\s+/g, " "))?.[1],
  );
  expect(rounds).toEqual(["1", "2", "1", "2"]);
}, 60_000);
