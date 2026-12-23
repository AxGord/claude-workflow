// ENG-DETACHED-EXEC-RESULT-TO-CONTEXT: an exec state with `detach:` starts its command, routes on at
// once, and the command's result reaches the session context when it ends.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseJudgeArgs, runJudge } from "./codex-cli.js";
import { withExternalResult } from "./detached-result.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Pool } from "./pool.js";
import { isGroupAlive } from "./process.js";
import { prunePolicy, Storage } from "./storage.js";
import { cleanupDir, createTestLoader, scaledMs } from "./test-helpers.js";
import type { SessionState } from "./types.js";

/** A shell command that waits for `file` and then prints it. */
const WAIT_FOR = 'while [ ! -f "$GATE" ]; do sleep 0.05; done; cat "$GATE"';

const workflow = (extra: Record<string, unknown> = {}) => ({
  name: "shadow",
  initial: "idle",
  states: {
    idle: { prompt: "idle", transitions: { go: "look", end: "done" } },
    look: {
      type: "exec",
      command: WAIT_FOR,
      env: { GATE: "{{context.gate}}" },
      detach: { result_key: "verdict" },
      context_set: { look: "started" },
      on_success: "next",
      on_error: "idle",
      ...extra,
    },
    next: { prompt: "next", transitions: { again: "look", end: "done" } },
    done: { terminal: true },
  },
});

describe("detached exec", () => {
  let scratch: string;
  let storage: Storage;
  const fixtures: string[] = [];
  const engines: Engine[] = [];
  const sessions: string[] = [];

  const newEngine = (definition: object = workflow()): Engine => {
    const { loader, dir } = createTestLoader({ shadow: definition });
    fixtures.push(dir);
    const executor = new Executor(new Pool(path.join(scratch, "pool")), path.join(scratch, "exec"));
    const engine = new Engine(storage, loader, executor);
    engines.push(engine);
    return engine;
  };

  const gate = () => path.join(scratch, "gate");
  const open = (text: string) => {
    fs.writeFileSync(`${gate()}.tmp`, text);
    fs.renameSync(`${gate()}.tmp`, gate());
  };
  const read = (id: string): SessionState => storage.read(id)!;
  const until = async (done: () => boolean): Promise<void> => {
    const deadline = Date.now() + scaledMs(15_000);
    while (!done()) {
      if (Date.now() > deadline) throw new Error("timed out waiting");
      await new Promise(r => setTimeout(r, 25));
    }
  };
  const ended = (id: string) => () => read(id).detached_jobs!.verdict.ended_at !== undefined;

  const started = async (engine: Engine): Promise<string> => {
    const { sessionId } = await engine.start("shadow");
    sessions.push(sessionId);
    await engine.setContext(sessionId, "gate", gate());
    await engine.transition(sessionId, "go");
    return sessionId;
  };

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wf-detach-"));
    storage = new Storage(path.join(scratch, "state"));
  });
  afterEach(() => {
    for (const engine of engines.splice(0)) engine.releaseDetached();
    // a job still waiting on its gate would outlive the test
    for (const id of sessions.splice(0))
      for (const { run } of Object.values(storage.read(id)?.detached_jobs ?? {}))
        if (run) Executor.endRun(run, 130);
    cleanupDir(scratch);
    for (const dir of fixtures.splice(0)) cleanupDir(dir);
    vi.restoreAllMocks();
  });

  it("routes on at once and writes the result after the state has moved on", async () => {
    const engine = newEngine();
    const id = await started(engine);
    const session = read(id);
    expect(session.stack[0].current_state).toBe("next");
    expect(session.context).toMatchObject({ verdict: "", verdict_exit: "", look: "started" });

    open("MATCH\nbecause\n");
    await until(ended(id));
    expect(read(id).context).toMatchObject({ verdict: "MATCH", verdict_exit: 0, look: "started" });
    expect(read(id).stack[0].current_state).toBe("next");
    // the run's files go right after the write
    await until(() => fs.readdirSync(path.join(scratch, "exec")).length === 0);
  });

  it("`stdout: all` writes the whole stdout, and a failed command its exit code", async () => {
    const engine = newEngine(
      workflow({
        command: "printf 'one\\ntwo\\n'; exit 3",
        detach: { result_key: "verdict", stdout: "all" },
      }),
    );
    const id = await started(engine);
    await until(ended(id));
    expect(read(id).context).toMatchObject({ verdict: "one\ntwo", verdict_exit: 3 });
    expect(read(id).stack[0].current_state).toBe("next");
  });

  it("a session that ended keeps the value and does not move", async () => {
    const engine = newEngine();
    const id = await started(engine);
    await engine.transition(id, "end");
    const before = read(id);
    expect(before.stack).toEqual([]);

    open("MISMATCH\n");
    await until(ended(id));
    const after = read(id);
    expect(after.context).toMatchObject({ verdict: "MISMATCH", verdict_exit: 0 });
    expect(after.stack).toEqual([]);
    expect(after.outcome).toBe(before.outcome);
    expect(after.history).toEqual(before.history);
  });

  it("delivers a job that ended while no server ran", async () => {
    const first = newEngine();
    const id = await started(first);
    first.releaseDetached();
    const run = read(id).detached_jobs!.verdict.run!;
    open("MATCH\n");
    await until(() => Executor.fate(run) === "finished");
    expect(read(id).context.verdict).toBe("");

    await newEngine().reapOrphanedSessions();
    expect(read(id).context).toMatchObject({ verdict: "MATCH", verdict_exit: 0 });
  });

  it("takes over a job still running after a restart, also an ended session's", async () => {
    const first = newEngine();
    const id = await started(first);
    await first.transition(id, "end");
    first.releaseDetached();

    await newEngine().reapOrphanedSessions();
    open("MATCH\n");
    await until(ended(id));
    expect(read(id).context.verdict).toBe("MATCH");
  });

  it("the watchdog writes the result of a job whose server is gone", async () => {
    const first = newEngine();
    const id = await started(first);
    first.releaseDetached();
    open("MATCH\n");
    const other = newEngine();
    await until(() => Executor.fate(read(id).detached_jobs!.verdict.run!) === "finished");
    await other.watchdogPass();
    expect(read(id).context.verdict).toBe("MATCH");
  });

  it("abort kills the job and records exit 130", async () => {
    const engine = newEngine();
    const id = await started(engine);
    const { pgid } = read(id).detached_jobs!.verdict.run!;
    await engine.abort(id);
    expect(read(id).context).toMatchObject({ verdict: "", verdict_exit: 130 });
    expect(read(id).detached_jobs!.verdict.ended_at).toBeDefined();
    await until(() => !isGroupAlive(pgid));
  });

  it("a second launch of the same key replaces the live job", async () => {
    const engine = newEngine();
    const id = await started(engine);
    const first = read(id).detached_jobs!.verdict;
    await engine.transition(id, "again");
    const second = read(id).detached_jobs!.verdict;
    expect(second.seq).toBe(first.seq + 1);
    await until(() => !isGroupAlive(first.run!.pgid));

    open("MATCH\n");
    await until(ended(id));
    expect(read(id).context).toMatchObject({ verdict: "MATCH", verdict_exit: 0 });
  });

  it("a job past its timeout is killed and records exit 124", async () => {
    const engine = newEngine(workflow({ timeout: 100 }));
    const id = await started(engine);
    await until(ended(id));
    expect(read(id).context.verdict_exit).toBe(124);
  });

  it("a write of an older snapshot does not drop a delivered result", async () => {
    const engine = newEngine();
    const id = await started(engine);
    const snapshot = read(id);
    open("MATCH\n");
    await until(ended(id));
    await storage.write(id, snapshot);
    expect(read(id).context).toMatchObject({ verdict: "MATCH", verdict_exit: 0 });
    expect(read(id).detached_jobs!.verdict.ended_at).toBeDefined();
  });

  it("keeps a terminal session while its job is live", async () => {
    const engine = newEngine();
    const id = await started(engine);
    await engine.transition(id, "end");
    const deleted: string[] = [];
    prunePolicy([read(id)], 0, gone => deleted.push(gone));
    expect(deleted).toEqual([]);
  });

  it("an external result survives a write of an older snapshot", async () => {
    const engine = newEngine();
    const { sessionId: id } = await engine.start("shadow");
    sessions.push(id);
    const snapshot = read(id);
    await storage.update(id, cur => withExternalResult(cur!, "look", "MATCH", 0));
    await storage.write(id, snapshot);
    expect(read(id).context).toMatchObject({ look: "MATCH", look_exit: 0 });
  });

  it("`wf-codex judge --context` writes the verdict line into the session", async () => {
    const engine = newEngine();
    const { sessionId: id } = await engine.start("shadow");
    sessions.push(id);
    const was = process.env.WF_STATE_DIR;
    process.env.WF_STATE_DIR = path.join(scratch, "state");
    try {
      // no such image: the look is skipped, and the skip is its result
      const options = parseJudgeArgs(
        [
          "--images",
          "missing.png",
          "--brief",
          "b",
          "--out",
          "out",
          "--context",
          `${id}:look_codex`,
        ],
        scratch,
      );
      expect(await runJudge(options)).toBe(0);
    } finally {
      if (was === undefined) delete process.env.WF_STATE_DIR;
      else process.env.WF_STATE_DIR = was;
    }
    expect(read(id).context.look_codex).toMatch(/^SKIPPED: /);
    expect(read(id).context.look_codex_exit).toBe(0);
    expect(() =>
      parseJudgeArgs(["--images", "a", "--brief", "b", "--out", "o", "--context", "x"], scratch),
    ).toThrow("--context: SESSION:KEY");
  });

  it.each([
    [{ resource: { threads: 1 } }, "without resource or fanout"],
    [{ on_timeout: "idle" }, "drop on_timeout"],
    [{ context_set: { verdict_exit: "x" } }, 'context_set cannot name "verdict_exit"'],
  ])("refuses %j at load", (extra, message) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { loader, dir } = createTestLoader({ shadow: workflow(extra) });
    fixtures.push(dir);
    expect(loader.getAll().has("shadow")).toBe(false);
    expect(errors.mock.calls.flat().map(String).join("\n")).toContain(message);
  });
});
