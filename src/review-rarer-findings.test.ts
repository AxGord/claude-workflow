import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { InMemoryStorage } from "./test-helpers.js";
import { formatStatus } from "./tools.js";
import type { ActionResult, StateDefinition } from "./types.js";

// From review 3 on, a FIXES whose new findings are rarer than the last round's is the user's choice:
// what a program reads of that is the round number and the routes.

const TEMPLATES = path.join(import.meta.dirname, "..", "templates");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-rarer-")));
  dirs.push(d);
  return d;
}

/** Exec states answer from `exit` instead of running: the sizing and lint scripts have their own tests. */
class StubExecutor extends Executor {
  constructor(private readonly exit: (state: StateDefinition) => number) {
    super(new Pool(tmp()), tmp());
  }
  override execute(state: StateDefinition): Promise<ActionResult> {
    const exit_code = this.exit(state);
    return Promise.resolve({
      type: "exec",
      success: exit_code === 0,
      exit_code,
      stdout: "",
      stderr: "",
    });
  }
}

function engineOf(exit: (state: StateDefinition) => number = () => 0) {
  const storage = new InMemoryStorage();
  const loader = new Loader(TEMPLATES, tmp(), null);
  return { storage, engine: new Engine(storage, loader, new StubExecutor(exit)) };
}

describe("coding: the review round is in the decision prompt on every visit", () => {
  it.each([
    ["review_delegate", 10, "cross_file", ["done"]],
    ["review_single", 0, "review_decision", ["run", "done"]],
  ] as const)("%s path", async (_path, size, decision, toDecision) => {
    const { engine } = engineOf(s => (s.command?.includes("review-size.sh") ? size : 0));
    const { sessionId } = await engine.start("coding", undefined, undefined, tmp());
    const go = (route: string) => engine.transition(sessionId, route);
    await go("continue");
    await go("multi_self");
    let reply = await go("done");
    const rounds: string[] = [];
    for (let round = 1; round <= 3; round++) {
      for (const route of toDecision) reply = await go(route);
      expect(reply.currentStateName).toBe(decision);
      rounds.push(/review round (\d+)/.exec(formatStatus(reply))?.[1] ?? "none");
      await go("fix");
      reply = await go("done");
    }
    expect(rounds).toEqual(["1", "2", "3"]);
  });
});

describe("batch-task: rarer findings go to the parent", () => {
  const def = () => new Loader(TEMPLATES, tmp(), null).get("batch-task")!.states;

  it.each([
    ["3", "FIXES: rarer=yes review=/x (tip a)", 11, "review_risk"],
    ["4", "VERDICT FIXES the cause design=no rarer=yes", 11, "review_risk"],
    ["2", "FIXES: rarer=yes review=/x (tip a)", 10, "work"],
    ["3", "FIXES: review=/x (tip a)", 1, "blocked"],
    ["3", "MERGE review=/x rarer=yes", 0, "look_route"],
  ])("round %s, %s", (round, text, exit, target) => {
    const route = def().batch_codex_review_route;
    const r = spawnSync("sh", ["-c", route.command!], {
      env: { PATH: process.env.PATH, ROUND: round, TEXT: text },
    });
    expect(r.status).toBe(exit);
    expect(route.cases![String(exit)] ?? route.default).toBe(target);
  });

  it("a driver's `risk` asks the parent; `fix` records the cause and opens a fresh budget", async () => {
    const task = path.basename(tmp());
    const logs = path.join("/tmp/wf-batch-logs", task);
    dirs.push(logs);
    fs.mkdirSync(logs, { recursive: true });
    const verdict = "VERDICT FIXES a rarer case design=no rarer=yes";
    fs.writeFileSync(path.join(logs, "review.md"), `${verdict}\n`);
    const { engine, storage } = engineOf();
    const repo = tmp();
    execFileSync("git", ["init", "-q", repo]);
    const { sessionId } = await engine.start("batch-task", undefined, undefined, repo, undefined, {
      task,
      difficulty: "5",
    });
    const session = storage.read(sessionId)!;
    session.stack[0].current_state = "review";
    session.stack[0].state_visits = { work: 3, review: 3 };
    session.context.reviewed_sha = "abc";
    await storage.write(sessionId, session);

    const asked = await engine.transition(sessionId, "risk", undefined, { review_text: verdict });
    expect(asked.currentStateName).toBe("review_risk");
    expect(Object.keys(asked.currentState.transitions!)).toEqual(["fix", "accept"]);

    const fixing = await engine.transition(sessionId, "fix");
    // three `work` visits were spent: without the reset this would be `blocked`
    expect(fixing.currentStateName).toBe("work");
    const context = storage.read(sessionId)!.context;
    expect(context.fix_cause).toBe(verdict);
    expect(context.review_file).toBe(path.join(logs, "review.md"));
    expect(context.fix_reviewed_sha).toBe("abc");
  });
});
