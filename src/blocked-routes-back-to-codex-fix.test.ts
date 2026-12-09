import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { render } from "./template.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { hashContent, TrustStore } from "./trust.js";

const root = resolve(__dirname, "..");
const brief = "FIXES:\n1. Correct the failing case.\n2. Keep the existing behavior.";
const chain = JSON.stringify([
  { account: "first", model: "codex:fix-a", effort: "high" },
  { account: "second", model: "codex:fix-b", effort: "medium" },
]);
const reset = "2100-01-01T14:25:00.000Z";
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "wf-blocked-codex-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(scratch);
});

async function fixture({ limitWaits = 0, gateExits = [0], parentReviewVisits = 0 } = {}) {
  const project = join(scratch, "workflows");
  const queueDir = join(scratch, "batch");
  const worktree = join(scratch, "worktree");
  const scripts = join(scratch, "scripts");
  mkdirSync(project);
  mkdirSync(queueDir);
  mkdirSync(worktree);
  mkdirSync(scripts);
  const workflow = join(project, "engine-task.yaml");
  copyFileSync(join(root, ".claude/workflows/engine-task.yaml"), workflow);
  const queue = join(queueDir, "queue.yaml");
  writeFileSync(queue, "  - id: T-BLOCKED\n    kind: bug\n    executor: codex\n");
  writeFileSync(
    join(scripts, "wf-codex"),
    `#!/bin/sh
case "$1" in
  --limit-mode) echo wait; exit 0;;
  --wait-reset)
    [ "$2" = "$RESET" ] || exit 1
    waits=$(cat "$FIXTURE/waits" 2>/dev/null) || waits=0
    echo "$((waits + 1))" > "$FIXTURE/waits"; exit $?;;
esac
[ "$1" = --chain ] && [ "$2" = "$CHAIN" ] || exit 2
while [ "$#" -gt 0 ]; do
  case "$1" in
    --prompt) prompt=$2;;
    --result) result=$2;;
    --last-message) last=$2;;
  esac
  shift
done
[ "$prompt" = "$BRIEF" ] || exit 3
waits=$(cat "$FIXTURE/waits" 2>/dev/null) || waits=0
if [ "$waits" -lt "$LIMIT_WAITS" ]; then
  printf '%s\n' '${JSON.stringify({
    all_accounts_limited: true,
    limit: { resets_at: reset },
    limit_answers: ["first", "second"].map(account => ({ account, resets_at: reset })),
  })}' > "$result"
  exit 76
fi
printf '%s\n' DONE > "$last"
echo 10
`,
    { mode: 0o755 },
  );
  const trust = new TrustStore(join(scratch, "trusted-workflows.json"));
  trust.add(hashContent(readFileSync(workflow)), workflow);
  const loader = new Loader(join(root, "templates"), join(scratch, "global"), project, trust);
  const storage = new InMemoryStorage();
  const executor = new Executor(new Pool(join(scratch, "pool")), join(scratch, "exec"));
  let gateRuns = 0;

  // Execute the workflow's shell actions without host supervision. Stub the host
  // checks and supply the review tip in place of reading a fixture git branch.
  const calls = vi.spyOn(executor, "execute").mockImplementation((state, vars, ctx) => {
    const env = Object.fromEntries(
      Object.entries(state.env ?? {}).map(([key, value]) => [key, render(value, vars)]),
    );
    const context = vars.context as Record<string, unknown>;
    if (ctx?.step === "engine-task/codex_run_wait") {
      expect(env.CHAIN).toBe(chain);
      expect(env.S).toBe("fix");
      expect(env.BRIEF).toContain(brief);
    }
    if (ctx?.step === "engine-task/codex_wait") {
      expect(context.codex_retry_at).toBe(reset);
      expect(env.LIMIT_WAIT).toContain("codex limit wait: fix");
      expect(env.LIMIT_WAIT).toContain(`first ${reset}, second ${reset}`);
    }

    let command = render(state.command!, vars);
    if (ctx?.step === "engine-task/work_check") command = "exit 0";
    if (ctx?.step === "engine-task/project_gate") {
      command = `exit ${gateExits[gateRuns++] ?? 0}`;
    }
    if (ctx?.step === "engine-task/parent_review_route") command = "printf %s new-tip";
    const result = spawnSync("sh", ["-c", command], {
      cwd: worktree,
      encoding: "utf8",
      env: {
        ...process.env,
        ...env,
        WF_PLUGIN_ROOT: scratch,
        FIXTURE: scratch,
        LIMIT_WAITS: String(limitWaits),
        RESET: reset,
      },
    });
    expect(result.error).toBeUndefined();
    return Promise.resolve({
      type: "exec",
      success: result.status === 0,
      exit_code: result.status ?? -1,
      stdout: result.stdout,
      stderr: result.stderr,
    });
  });
  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start(
    "engine-task",
    undefined,
    undefined,
    scratch,
    undefined,
    {
      task: "T-BLOCKED",
      queue_file: queue,
      executor: "codex",
    },
  );

  // Restore the third review with all three ordinary work visits already used.
  const session = storage.read(sessionId)!;
  await storage.write(sessionId, {
    ...session,
    context: {
      ...session.context,
      wt: worktree,
      codex_account_chain_fix: chain,
    },
    stack: [
      {
        ...session.stack[0],
        current_state: "review",
        state_visits: { work: 3, review: 3, parent_review: parentReviewVisits },
      },
    ],
  });
  const blocked = await engine.transition(sessionId, "filed", undefined, {
    review_text: "FIXES:\n1. The test is red.",
  });
  expect(calls).toHaveBeenCalledTimes(1);
  expect(blocked.currentStateName).toBe("blocked");

  return {
    engine,
    storage,
    sessionId,
    blocked,
    fix: () => engine.transition(sessionId, "parent_fix", undefined, { parent_fix_brief: brief }),
  };
}

it("offers the parent a workflow-managed Codex fix after an exhausted FIXES round", async () => {
  const { blocked, fix, storage, sessionId } = await fixture();
  const routes = Object.keys(blocked.availableTransitions);
  expect(routes, `Available transitions from blocked: ${routes.join(", ")}`).toContain(
    "parent_fix",
  );

  const reviewed = await fix();
  expect(reviewed.currentStateName).toBe("parent_review");
  expect(reviewed.history.map(entry => entry.to)).toEqual(
    expect.arrayContaining([
      "parent_fix",
      "fix_codex",
      "work_check",
      "project_gate",
      "parent_review",
    ]),
  );
  expect(storage.read(sessionId)?.context).toMatchObject({
    fix_cause: brief,
    parent_fix_brief: "",
    review_pending_sha: "new-tip",
  });
});

it("waits for the limited fix chain and resumes the same round", async () => {
  const { fix, storage, sessionId } = await fixture({ limitWaits: 1 });
  const reviewed = await fix();
  expect(reviewed.currentStateName).toBe("parent_review");
  const path = reviewed.history.map(entry => entry.to);
  const wait = path.indexOf("codex_wait");
  expect(wait).toBeGreaterThan(path.indexOf("codex_run_wait"));
  expect(path.slice(wait, wait + 3)).toEqual(["codex_wait", "codex_run_mode", "codex_run_wait"]);
  expect(storage.read(sessionId)?.context).toMatchObject({
    codex_retry_at: "",
    codex_limit_wait: "",
  });
  expect(storage.read(sessionId)?.stack[0].state_visits.parent_fix).toBe(1);
});

it("reviews the gated fix tip after both earlier parent review visits were spent", async () => {
  const { fix, storage, sessionId } = await fixture({ parentReviewVisits: 2 });
  const reviewed = await fix();
  expect(reviewed.currentStateName).toBe("parent_review");
  expect(storage.read(sessionId)?.context.review_pending_sha).toBe("new-tip");
  expect(storage.read(sessionId)?.stack[0].state_visits.parent_review).toBe(3);
});

it("reaches review after two Codex limit waits and gate exits 137 then 0", async () => {
  const { fix, storage, sessionId } = await fixture({ limitWaits: 2, gateExits: [137, 0] });
  const reviewed = await fix();
  expect(reviewed.currentStateName).toBe("parent_review");
  expect(reviewed.history.filter(entry => entry.to === "codex_wait")).toHaveLength(2);
  expect(
    reviewed.history.filter(entry => entry.from === "project_gate").map(entry => entry.exit_code),
  ).toEqual([137, 0]);
  expect(storage.read(sessionId)?.context).toMatchObject({
    codex_retry_at: "",
    review_pending_sha: "new-tip",
  });
});

it.each([undefined, "", " \n\t ", 42])(
  "refuses an empty or invalid parent brief (%j)",
  async value => {
    const { engine, storage, sessionId } = await fixture();
    const before = storage.read(sessionId);
    await expect(
      engine.transition(sessionId, "parent_fix", undefined, { parent_fix_brief: value }),
    ).rejects.toThrow("supply a nonempty parent_fix_brief");
    expect(storage.read(sessionId)).toEqual(before);
  },
);

it("refuses a stored parent brief when the transition omits set", async () => {
  const { engine, storage, sessionId } = await fixture();
  const session = storage.read(sessionId)!;
  await storage.write(sessionId, {
    ...session,
    context: { ...session.context, parent_fix_brief: brief },
  });
  const before = storage.read(sessionId);
  await expect(engine.transition(sessionId, "parent_fix")).rejects.toThrow(
    "supply a nonempty parent_fix_brief",
  );
  expect(storage.read(sessionId)).toEqual(before);
});

it("returns to blocked with a reason when both parent fix visits are spent", async () => {
  const { engine, fix, sessionId, storage } = await fixture({ gateExits: [1, 1] });
  for (let visit = 0; visit < 2; visit += 1) {
    expect((await fix()).currentStateName).toBe("gate_failed");
    expect((await engine.transition(sessionId, "close")).currentStateName).toBe("blocked");
  }

  const exhausted = await fix();
  expect(exhausted.currentStateName).toBe("blocked");
  expect(exhausted.prompt).toContain("its two fix visits are exhausted");
  expect(exhausted.history.filter(entry => entry.to === "fix_codex")).toHaveLength(2);
  expect(storage.read(sessionId)?.context.parent_fix_brief).toBe("");
});
