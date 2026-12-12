import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { formatPickSummary, landedShaOf, markQueue, pickQueue, readQueue } from "./queue.js";
import { InMemoryStorage, cleanupDir, createFixtureDir } from "./test-helpers.js";

const TEMPLATES = fileURLToPath(new URL("../templates", import.meta.url));
const RETIRED = "a1000000000000001";
const REPLACEMENT = "a2000000000000002";
const DRIVER = "a3000000000000003";
const TASK = "LANDED-TASK";
const SHA = "abc1234";
const LESSONS = "lessons=filed 3, triage 1";
const dirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

async function setup() {
  vi.stubEnv("WF_DISPATCHER", "1");
  // Start at collect and at the end of landing. Both user-facing prompts are inherited.
  const dir = createFixtureDir({
    dispatch: { extends: "batch", initial: "collect", states: {} },
    landing: {
      extends: "batch-task",
      initial: "report_ready",
      states: {
        report_ready: { prompt: "The land finished", transitions: { finish: "done" } },
      },
    },
  });
  dirs.push(dir);
  const queueDir = path.join(dir, "queue");
  fs.mkdirSync(queueDir);
  const file = path.join(queueDir, "queue.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 2\ntasks:\n  - {id: ${TASK}, status: running}\n  - {id: OTHER-TASK, status: running}\n`,
  );

  const storage = new InMemoryStorage();
  const executor = new Executor();
  // Use the real picker in-process so the empty refill needs neither a built CLI nor a shell.
  vi.spyOn(executor, "execute").mockImplementation(async (_state, _vars, context) => {
    expect(context?.step).toBe("dispatch/pick");
    const result = await pickQueue(file);
    return {
      type: "exec",
      success: result.code === 0,
      exit_code: result.code,
      stdout: "",
      stderr: formatPickSummary(result, true),
    };
  });
  const engine = new Engine(storage, new Loader(TEMPLATES, dir, null), executor);
  const parent = await engine.start("dispatch", undefined, undefined, dir, undefined, {
    queue_file: file,
    task_workflow: "landing",
  });
  await engine.linkAgent(parent.sessionId, RETIRED, "driver");
  const child = await engine.start("landing", RETIRED, parent.sessionId, dir, undefined, {
    task: TASK,
    queue_file: file,
  });
  await engine.linkAgent(child.sessionId, DRIVER, "driver");
  await engine.setContext(parent.sessionId, "tasks", `${TASK}=${child.sessionId} driver=${DRIVER}`);

  const finish = async () => {
    await markQueue(file, TASK, "done", `LANDED ${SHA} 2026-12-02`);
    const done = await engine.transition(child.sessionId, "finish", DRIVER, {
      lessons_out: LESSONS,
    });
    const [line] = readQueue(file).lines;
    expect(line.status).toBe("done");
    expect(landedShaOf(line)).toBe(SHA);
    return done;
  };
  return { engine, parent, child, finish, storage };
}

describe("ENG-ROTATION-RETIRED-DISPATCHER-RELAY", () => {
  it("makes a late land's lesson summary available after manual replacement without a relay", async () => {
    const { engine, parent, child, finish, storage } = await setup();
    await engine.linkAgent(parent.sessionId, REPLACEMENT, "driver");
    expect(engine.getStatus(parent.sessionId).prompt).toContain(
      `REBIND-TASK: task=${TASK} session=${child.sessionId} driver=${DRIVER}`,
    );

    // The driver lands before the replacement reaches it. The retired agent sends no relay.
    const done = await finish();
    expect(done.prompt).toContain("Send it as a RECORDED LAND report.");
    const status = engine.getStatus(parent.sessionId);
    expect(status.currentStateName).toBe("collect");
    expect(status.prompt).toContain(LESSONS);
    const report = `LANDED ${SHA} task=${TASK} tokens worker=0 review=0 rounds=0 ${LESSONS}`;
    expect(status.context.landed_reports).toBe(report);
    expect(status.context.tasks).toBe("");
    expect(status.context.wake_owed).toBe(`landed:${child.sessionId}`);
    // A report arriving while the dispatcher prepares its LESSONS message stays pending.
    const later =
      "LANDED abc1235 task=OTHER-TASK tokens worker=0 review=0 rounds=0 lessons=not run";
    await storage.update(parent.sessionId, cur =>
      cur ? { ...cur, context: { ...cur.context, landed_reports: `${report}\n${later}` } } : null,
    );
    await engine.setContext(parent.sessionId, "lessons_handed", `LESSONS lands=1\n${report}`);
    expect(engine.getStatus(parent.sessionId).context.landed_reports).toBe(later);
  });

  it("gives the task driver a LANDED line with the SHA already recorded in the queue", async () => {
    const { finish } = await setup();
    const done = await finish();
    expect(done.prompt).toContain(`LANDED ${SHA} task=${TASK}`);
  });

  it("reads the current dispatcher link for a finished driver with an outdated saved link", async () => {
    const { engine, parent, child, finish, storage } = await setup();
    await finish();
    await engine.linkAgent(parent.sessionId, REPLACEMENT, "driver");
    expect(storage.read(child.sessionId)?.context.dispatcher_agent).toBe(RETIRED);
    expect(engine.getStatus(child.sessionId).context.dispatcher_agent).toBe(REPLACEMENT);
  });
});
