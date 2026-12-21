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

// The optional recon of the bundled batch-task: off until a project gives the `recon` stage a row, then
// facts hook -> a Claude or Codex recon -> recon.md -> proceed / premise_failed / split. The flow runs on a
// real repo; only the Codex launcher is a fake script.
const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];
const recons: string[] = [];

// The recon's file lives under the shell's /tmp, which is not node's "/tmp" on Windows: the test reaches it
// through `sh`, as the workflow does.
function sh(script: string, file: string, input?: string): string {
  return execFileSync("sh", ["-c", script, "sh", file], { encoding: "utf8", input });
}

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  for (const dir of recons.splice(0)) sh('rm -rf "$1"', dir);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const CLAUDE_ROW = { "4-10": "sonnet high" };
const CODEX_ROW = {
  "4-10": {
    model: "codex:fixture-recon",
    effort: "high",
    account: "fixture",
    fallback: "opus high",
  },
};

interface Options {
  /** The project's `recon` rows for batch-task; absent = no setting at all. */
  rows?: Record<string, unknown>;
  executor?: "codex" | "claude";
  /** null = a line without a difficulty. */
  difficulty?: number | null;
  hook?: boolean;
  /** A heir puts its own planner after the recon (replaces `recon_next`); "own-table*" also replace the model_table. */
  workflow?: "batch-task" | "heir" | "own-table" | "own-table-undeclared";
  /** Context keys passed to `start` (the threshold override). */
  context?: Record<string, string>;
}

async function fixture({
  rows,
  executor = "claude",
  difficulty = 5,
  hook = true,
  workflow = "batch-task",
  context = {},
}: Options = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-batch-recon-")));
  const task = path.basename(dir);
  scratch.push(dir);
  recons.push(`/tmp/wf-batch-logs/${task}`);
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
      ...(rows && { model_table: { [workflow]: { recon: rows } } }),
    }),
  );
  if (hook) {
    fs.writeFileSync(
      path.join(settings, "recon-facts"),
      `#!/bin/sh
printf 'hook %s %s\\n' "$1" "$(basename "$2")" >> "$FIXTURE_EVENTS"
printf 'FACT: the line of %s, cwd %s\\n' "$1" "$(basename "$(pwd)")"
`,
      { mode: 0o755 },
    );
  }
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
${difficulty === null ? "" : `    difficulty: ${difficulty}\n`}    executor: ${executor}
    text: Make a change.
`,
  );
  const [picked] = (await pickQueue(queue)).admitted;

  const scripts = path.join(dir, "scripts");
  const events = path.join(dir, "events");
  const recon = `/tmp/wf-batch-logs/${task}/recon.md`; // the shell's path, never a path.join (backslashes on Windows)
  fs.mkdirSync(scripts);
  // The real `wf-trust --check` is pinned in trust-check.test.ts; here a flag file says "untrusted".
  fs.writeFileSync(
    path.join(scripts, "wf-trust"),
    `#!/bin/sh
[ "$1" = --check ] || exit 2
[ ! -f "$FIXTURE_EVENTS.untrusted" ] || { echo "the project is not trusted"; exit 1; }
`,
    { mode: 0o755 },
  );
  fs.mkdirSync(path.join(dir, "workflows"));
  // A heir with its own planner; "own-table" also replaces the whole model_table, as a project's task
  // workflow does, so only a `recon: {}` it declares itself makes the stage settable.
  const planner = `states:
  recon_next:
    type: exec
    station: false
    command: "true"
    on_success: plan_route
    on_error: plan_route
  plan_route:
    prompt: "Plan {{context.task}}; read {{context.wt}}.log/recon.md first when it exists."
    transitions:
      planned: work
`;
  const ownTable = (declaresRecon: boolean) => `model_table:
  stages:
${declaresRecon ? "    recon: {}\n" : ""}    execute: {1-10: sonnet high}
    review: {1-10: opus high}
    review_verify: {1-10: sonnet high}
  escalate:
    work: 3
`;
  for (const [name, table] of [
    ["heir", ""],
    ["own-table", ownTable(true)],
    ["own-table-undeclared", ownTable(false)],
  ])
    fs.writeFileSync(
      path.join(dir, "workflows", `${name}.yaml`),
      `name: ${name}\nextends: batch-task\n${table}${planner}`,
    );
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
    --prompt) brief=$2;;
    --last-message) last=$2;;
    --result) result=$2;;
    --model) model=$2;;
    --agent-type) agent_type=$2;;
    --expect-verdict) exit 2;;
  esac
  shift 2
done
stage=$(basename "$last" .last.md)
[ "$stage" = codex-recon ] || exit 2
[ "$agent_type" = workflow:recon ] || exit 2
printf '%s' "$brief" | grep -Fq "$wt.log/facts.md" || exit 2
if [ -f "$FIXTURE_EVENTS.recon-fails" ]; then echo "recon crashed" >&2; exit 1; fi
printf 'chatter before the recon\\nrecon: proceed score: 4\\n## Facts\\nfrom codex\\n' > "$last"
printf '%s %s\\n' "$stage" "$model" >> "$FIXTURE_EVENTS"
printf '{"account":"fixture","model":"%s"}\\n' "$model" > "$result"
echo 17
`,
    { mode: 0o755 },
  );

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
  const loader = new Loader(path.join(root, "templates"), path.join(dir, "workflows"), null);
  const engine = new Engine(
    storage,
    loader,
    new FixtureExecutor(new Pool(path.join(dir, "pool")), path.join(dir, "runs")),
  );
  const { sessionId } = await engine.start(workflow, undefined, undefined, picked.repo, undefined, {
    ...context,
    task: picked.id,
    executor: picked.executor!,
    ...(picked.difficulty !== undefined && { difficulty: String(picked.difficulty) }),
    queue_file: queue,
  });
  const worktree = path.join(dir, ".wt", "repo", task);
  return {
    task,
    recon,
    worktree,
    flag: `${events}.recon-fails`,
    untrusted: `${events}.untrusted`,
    move: (route: string, set?: Record<string, string>) =>
      engine.transition(sessionId, route, undefined, set),
    context: () => storage.read(sessionId)!.context,
    events: () => (fs.existsSync(events) ? fs.readFileSync(events, "utf8").trim().split("\n") : []),
    write: (text: string) => {
      sh('mkdir -p "$(dirname "$1")" && cat > "$1"', recon, text);
    },
    readRecon: () => sh('cat "$1"', recon),
  };
}

it("is off with no recon row: the prepare goes straight to the work, keeps its message and runs no hook", async () => {
  const { move, context, events, worktree, task } = await fixture();
  const work = await move("prepare");
  expect(work.currentStateName).toBe("work");
  // the preparation message names the path the shell printed (a Windows shell prints it POSIX-style)
  expect(work.prompt).toMatch(new RegExp(`made .*${task} on batch/${task}`));
  expect(context()).not.toHaveProperty("model_recon");
  expect(events()).toEqual([]);
  expect(fs.existsSync(`${worktree}.log/facts.md`)).toBe(false);
});

it("is off for a line whose difficulty has no row", async () => {
  const { move, events } = await fixture({ rows: { "7-10": "sonnet high" } });
  expect((await move("prepare")).currentStateName).toBe("work");
  expect(events()).toEqual([]);
});

it.each([
  [3, {}, "work"],
  [4, {}, "recon_spawn"],
  [3, { recon_min_difficulty: "2" }, "recon_spawn"],
  [5, { recon_min_difficulty: "7" }, "work"],
  [5, { recon_min_difficulty: "soon" }, "recon_spawn"],
])(
  "a row over 1-10 runs the recon from difficulty 4 by default; difficulty %i with %j goes to %s",
  async (difficulty, context, expected) => {
    const { move, events } = await fixture({
      rows: { "1-10": "sonnet high" },
      difficulty,
      context,
    });
    expect((await move("prepare")).currentStateName).toBe(expected);
    expect(events().length).toBe(expected === "work" ? 0 : 1);
  },
);

it("keeps the preparation message in the work prompt when the recon ran", async () => {
  const { move, write, task } = await fixture({ rows: CLAUDE_ROW });
  await move("prepare");
  write("recon: proceed score: 5\n");
  const work = await move("done");
  expect(work.prompt).toMatch(new RegExp(`made .*${task} on batch/${task}`));
});

it("puts a heir's planner after the recon, and before the work, whether the recon is on or off", async () => {
  const on = await fixture({ rows: CLAUDE_ROW, workflow: "heir" });
  expect((await on.move("prepare")).currentStateName).toBe("recon_spawn");
  on.write("recon: proceed score: 5\n");
  const planned = await on.move("done");
  expect(planned.currentStateName).toBe("plan_route");
  expect(planned.prompt).toContain(`${on.task}.log/recon.md first`);
  expect((await on.move("planned")).currentStateName).toBe("work");

  const parent = await fixture({ rows: CLAUDE_ROW, workflow: "heir" });
  await parent.move("prepare");
  parent.write("recon: premise_failed score: 5\n");
  expect((await parent.move("done")).currentStateName).toBe("recon_blocked");
  expect((await parent.move("proceed")).currentStateName).toBe("plan_route");

  const off = await fixture({ workflow: "heir" });
  expect((await off.move("prepare")).currentStateName).toBe("plan_route");
  expect(off.events()).toEqual([]);

  const below = await fixture({ rows: CLAUDE_ROW, workflow: "heir", difficulty: 3 });
  expect((await below.move("prepare")).currentStateName).toBe("plan_route");
});

it("a heir that replaces the model_table declares `recon: {}` itself: then the planner follows the recon on and off", async () => {
  const on = await fixture({ rows: CLAUDE_ROW, workflow: "own-table" });
  expect((await on.move("prepare")).currentStateName).toBe("recon_spawn");
  on.write("recon: proceed score: 5\n");
  expect((await on.move("done")).currentStateName).toBe("plan_route");

  const off = await fixture({ workflow: "own-table" });
  expect((await off.move("prepare")).currentStateName).toBe("plan_route");
  expect(off.events()).toEqual([]);

  const own = await fixture({ rows: CLAUDE_ROW, workflow: "own-table", difficulty: 3 });
  expect((await own.move("prepare")).currentStateName).toBe("plan_route");
});

it("a replaced model_table without `recon: {}` refuses the settings row at start, naming the stage", async () => {
  await expect(fixture({ rows: CLAUDE_ROW, workflow: "own-table-undeclared" })).rejects.toThrow(
    /stage "recon" is not a stage of the workflow's model_table/,
  );
  const off = await fixture({ workflow: "own-table-undeclared" });
  expect((await off.move("prepare")).currentStateName).toBe("plan_route");
});

it("does not run an untrusted facts hook: facts.md says so and the recon still runs", async () => {
  const { move, untrusted, events, worktree } = await fixture({ rows: CLAUDE_ROW });
  fs.writeFileSync(untrusted, "");
  expect((await move("prepare")).currentStateName).toBe("recon_spawn");
  expect(events()).toEqual([]);
  const facts = fs.readFileSync(`${worktree}.log/facts.md`, "utf8");
  expect(facts).toContain("was NOT run");
  expect(facts).toContain("the project is not trusted");
});

it("is off for a line with no difficulty even when a row is set", async () => {
  const { move, events } = await fixture({ rows: CLAUDE_ROW, difficulty: null });
  expect((await move("prepare")).currentStateName).toBe("work");
  expect(events()).toEqual([]);
});

it("runs the facts hook, spawns the read-only recon on a Claude row and proceeds to the work", async () => {
  const { move, task, recon, write, worktree, events } = await fixture({ rows: CLAUDE_ROW });
  const spawn = await move("prepare");
  expect(spawn.currentStateName).toBe("recon_spawn");
  expect(spawn.prompt).toContain('subagent_type: "workflow:recon"');
  expect(spawn.prompt).toContain("model sonnet, effort high");
  expect(spawn.prompt).toContain(`${task}.log/facts.md`);
  expect(spawn.prompt).toContain(recon);
  expect(events()).toEqual([`hook ${task} ${task}`]);
  expect(fs.readFileSync(`${worktree}.log/facts.md`, "utf8")).toContain(`cwd ${task}`);

  write("recon: proceed score: 5\n## Facts\nthe owner is X\n");
  const work = await move("done", { tokens_recon: "1200" });
  expect(work.currentStateName).toBe("work");
  expect(work.prompt).toContain("recon: proceed score: 5");
  expect(work.prompt).toContain(`${task}.log/recon.md`);
  expect(fs.readFileSync(`${worktree}.log/recon.md`, "utf8")).toContain("the owner is X");
});

it.each([
  ["recon: premise_failed score: 4\n## Premise\nthe file is gone\n", "recon_blocked"],
  ["recon: split score: 6\n## Split advice\ntwo pieces\n", "recon_split"],
  ["recon: proceed score: 9\n## Facts\nwhole-tree\n", "recon_split"],
  ["the recon forgot its first line\n", "recon_missing"],
  ["recon: proceed score: many\n", "recon_missing"],
])("routes the recon file %j to %s, a question to the parent", async (text, expected) => {
  const { move, write } = await fixture({ rows: CLAUDE_ROW });
  await move("prepare");
  write(text);
  const asked = await move("done");
  expect(asked.currentStateName).toBe(expected);
  expect(asked.prompt).toContain("NEEDS-PARENT");
  expect(asked.prompt).toMatch(/NO\s+transition/);
});

it("asks the parent when the recon wrote no file", async () => {
  const { move } = await fixture({ rows: CLAUDE_ROW });
  await move("prepare");
  const asked = await move("done");
  expect(asked.currentStateName).toBe("recon_missing");
  expect(asked.availableTransitions).toMatchObject({ retry: "recon_route", skip: "recon_next" });
});

it("lets the parent proceed past a premise_failed, or retry it into a fresh recon", async () => {
  const { move, write, worktree } = await fixture({ rows: CLAUDE_ROW });
  await move("prepare");
  write("recon: premise_failed score: 4\n");
  const blocked = await move("done");
  expect(blocked.availableTransitions).toMatchObject({
    retry: "recon_route",
    proceed: "recon_next",
    close: "closed",
    stop: "stop_state",
  });
  const again = await move("retry");
  expect(again.currentStateName).toBe("recon_spawn");
  write("recon: split score: 7\n");
  const split = await move("done");
  expect(split.currentStateName).toBe("recon_split");
  expect(split.availableTransitions).toMatchObject({ close: "closed", proceed: "recon_next" });
  expect((await move("proceed")).currentStateName).toBe("work");
  expect(fs.readFileSync(`${worktree}.log/recon.md`, "utf8")).toContain("recon: split score: 7");
});

it("does not run the recon again when an earlier run's recon.md said proceed", async () => {
  const { move, worktree, events } = await fixture({ rows: CLAUDE_ROW });
  fs.mkdirSync(`${worktree}.log`, { recursive: true });
  fs.writeFileSync(`${worktree}.log/recon.md`, "recon: proceed score: 3\n");
  const work = await move("prepare");
  expect(work.currentStateName).toBe("work");
  expect(work.prompt).toContain("recon: proceed score: 3");
  expect(events()).toEqual([]);
});

it("does not reuse a recon.md that said proceed with a score of 9 (it was a split)", async () => {
  const { move, worktree, events } = await fixture({ rows: CLAUDE_ROW });
  fs.mkdirSync(`${worktree}.log`, { recursive: true });
  fs.writeFileSync(`${worktree}.log/recon.md`, "recon: proceed score: 9\n");
  expect((await move("prepare")).currentStateName).toBe("recon_spawn");
  expect(events().length).toBe(1);
});

it("runs without a facts hook and records its absence in facts.md", async () => {
  const { move, worktree } = await fixture({ rows: CLAUDE_ROW, hook: false });
  expect((await move("prepare")).currentStateName).toBe("recon_spawn");
  expect(fs.readFileSync(`${worktree}.log/facts.md`, "utf8")).toContain("No facts hook");
});

it("runs a Codex row through wf-codex as the read-only recon and files its message", async () => {
  const { move, context, events, worktree, readRecon } = await fixture({
    rows: CODEX_ROW,
    executor: "codex",
  });
  const work = await move("prepare");
  expect(work.currentStateName).toBe("work");
  expect(events().at(-1)).toBe("codex-recon codex:fixture-recon");
  expect(context()).toMatchObject({ codex_ran_stage: "recon", tokens_codex: "17" });
  const filed = fs.readFileSync(`${worktree}.log/recon.md`, "utf8");
  expect(filed.startsWith("recon: proceed score: 4\n")).toBe(true);
  expect(readRecon()).toBe(filed);
  expect(work.prompt).toContain("recon: proceed score: 4");
});

it("falls back to the Claude recon when the Codex recon fails in claude mode", async () => {
  const { move, flag, write } = await fixture({ rows: CODEX_ROW, executor: "codex" });
  fs.writeFileSync(flag, "");
  const spawn = await move("prepare");
  expect(spawn.currentStateName).toBe("batch_codex_recon_claude");
  expect(spawn.prompt).toContain('subagent_type: "workflow:recon"');
  expect(spawn.prompt).toContain("model opus, effort high");
  write("recon: proceed score: 5\n");
  expect((await move("done")).currentStateName).toBe("work");
});

it("takes the Claude path of a Codex-form row for a line that did not opt in to Codex", async () => {
  const { move } = await fixture({ rows: CODEX_ROW, executor: "claude" });
  const spawn = await move("prepare");
  expect(spawn.currentStateName).toBe("recon_spawn");
  expect(spawn.prompt).toContain("model opus, effort high");
});
