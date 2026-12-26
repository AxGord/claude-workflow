import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { keptAnswers, withParentAnswers } from "./parent-answers.js";
import { Pool } from "./pool.js";
import { render } from "./template.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { hashContent, TrustStore } from "./trust.js";

// ENG-CODEX-RETRY-CARRIES-PARENT-ANSWER: the parent answers a blocked Codex task with `retry` and the missing
// fact. The dispatcher relays `parent_answer` and clears it; the retried Codex round's brief must hold the fact.

const root = resolve(__dirname, "..");
const fact = "The missing fact: the service tier key is named service_tier_fast.";
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "wf-retry-answer-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(scratch);
});

/** Stands a Codex task at `blocked`, lets `answer` answer it, retries, and returns the next worker brief. */
async function briefAfterRetry(answer: (engine: Engine, sessionId: string) => Promise<unknown>) {
  const project = join(scratch, "workflows");
  const queueDir = join(scratch, "batch");
  mkdirSync(project);
  mkdirSync(queueDir);
  const workflow = join(project, "engine-task.yaml");
  copyFileSync(join(root, ".claude/workflows/engine-task.yaml"), workflow);
  const queue = join(queueDir, "queue.yaml");
  writeFileSync(
    queue,
    "batch_size: 1\ntasks:\n  - id: T-RETRY\n    status: running\n    executor: codex\n",
  );
  const trust = new TrustStore(join(scratch, "trusted-workflows.json"));
  trust.add(hashContent(readFileSync(workflow)), workflow);
  const loader = new Loader(join(root, "templates"), join(scratch, "global"), project, trust);
  const storage = new InMemoryStorage();
  const executor = new Executor(new Pool(join(scratch, "pool")), join(scratch, "exec"));

  // No host command runs: every exec succeeds, and the brief handed to wf-codex is recorded.
  const briefs: string[] = [];
  vi.spyOn(executor, "execute").mockImplementation((state, vars, ctx) => {
    if (ctx?.step === "engine-task/codex_run") {
      briefs.push(render(state.env!.BRIEF, vars));
    }
    const stdout = ctx?.step === "engine-task/project_prepare" ? join(scratch, "worktree") : "";
    return Promise.resolve({
      type: "exec",
      success: true,
      exit_code: 0,
      stdout,
      stderr: "",
    });
  });
  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start(
    "engine-task",
    undefined,
    undefined,
    scratch,
    undefined,
    { task: "T-RETRY", queue_file: queue, executor: "codex" },
  );
  const session = storage.read(sessionId)!;
  await storage.write(sessionId, {
    ...session,
    stack: [{ ...session.stack[0], current_state: "blocked" }],
  });

  await answer(engine, sessionId);
  await engine.setContext(sessionId, "parent_answer", "");
  expect((await engine.transition(sessionId, "retry")).currentStateName).toBe("claim");
  expect((await engine.transition(sessionId, "prepare")).currentStateName).toBe("work");
  await engine.transition(sessionId, "codex");

  expect(briefs).toHaveLength(1);
  expect(briefs[0]).toContain("You are the worker of engine slice T-RETRY");
  return briefs[0];
}

it("puts the parent's answer given at blocked into the retried Codex round's brief", async () => {
  const brief = await briefAfterRetry((engine, sessionId) =>
    engine.setContext(sessionId, "parent_answer", `retry. ${fact}`),
  );
  expect(brief).toContain(fact);
});

it("puts the user's answer to ask_user into the retried Codex round's brief", async () => {
  const brief = await briefAfterRetry(async (engine, sessionId) => {
    await engine.transition(sessionId, "ask_user", undefined, { ask_question: "which key?" });
    await engine.answer(sessionId, "answered", `retry. ${fact}`);
    await engine.transition(sessionId, "answered");
  });
  expect(brief).toContain(fact);
});

it("keeps every answer but a hold, the relay's clear and a repeat", () => {
  expect(keptAnswers(undefined, fact)).toEqual([fact]);
  expect(keptAnswers([fact], "parent_fix: rename it")).toEqual([fact, "parent_fix: rename it"]);
  for (const value of ["", "  ", "hold until_done: T-OTHER", fact])
    expect(keptAnswers([fact], value)).toBeUndefined();
});

it("adds the answers to a worker's brief and never to a reviewer's", () => {
  expect(withParentAnswers("brief", "fix", ["one", "two"])).toContain("\none\n\ntwo");
  expect(withParentAnswers("brief", "fix", undefined)).toBe("brief");
  for (const stage of ["review", "review_verify"])
    expect(withParentAnswers("brief", stage, [fact])).toBe("brief");
});
