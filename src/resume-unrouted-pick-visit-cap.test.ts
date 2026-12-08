import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { currentStep } from "./agent-link.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";

async function fixture(codes: number[]) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-resume-pick-")));
  const queueDir = path.join(dir, "queue");
  fs.mkdirSync(queueDir);
  const queue = path.join(queueDir, "queue.yaml");
  fs.writeFileSync(queue, "batch_size: 3\ntasks: []\n");
  const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  const storage = new InMemoryStorage();
  const executor = new Executor();
  vi.spyOn(executor, "execute").mockImplementation(() => {
    const code = codes.shift();
    if (code === undefined) throw new Error("unexpected pick");
    return Promise.resolve({
      type: "exec",
      success: code === 0,
      exit_code: code,
      stdout: "",
      stderr: "",
    });
  });
  const engine = new Engine(storage, new Loader(templates, dir, null), executor);
  const { sessionId: id } = await engine.start("batch", dir);
  await engine.setContext(id, "queue_file", queue);
  return { dir, storage, engine, id };
}

it("resumes an unrouted empty pick after four drains separated by admissions", async () => {
  const { dir, storage, engine, id } = await fixture([0, 11, 0, 11, 0, 11, 0, 11, 11]);
  try {
    await engine.transition(id, "continue");
    await engine.transition(id, "ready");
    for (let i = 0; i < 4; i++) {
      await engine.transition(id, "dispatched");
      const drained = await engine.transition(id, "slot_free");
      expect(drained.currentStateName).toBe("cross_check");
      expect(drained.prompt).toContain("Cross-check visit 1 of 3");
      expect(drained.visitCount).toBe(i + 1);
      expect(currentStep(storage.read(id)!)).toMatchObject({ state: "cross_check", visit: i + 1 });
      if (i < 3) await engine.transition(id, "refill");
    }
    const session = storage.read(id)!;
    const frame = session.stack[session.active_frame];
    frame.current_state = "pick";
    await storage.write(id, session);
    expect(engine.getStatus(id).prompt).toContain("not running — its last run was not routed");
    await engine.resume(id);
    expect(storage.read(id)!.stack[0].current_state).toBe("cross_check");
  } finally {
    vi.restoreAllMocks();
    cleanupDir(dir);
  }
});

it("reports after three empty cross-check visits in one cycle", async () => {
  const { dir, storage, engine, id } = await fixture([11, 11, 11, 11]);
  try {
    await engine.transition(id, "continue");
    await engine.transition(id, "ready");
    await engine.transition(id, "refill");
    const third = await engine.transition(id, "refill");
    expect(third.prompt).toContain("Cross-check visit 3 of 3");
    expect(third.currentState.full_on_revisit).toBe(true);
    const exhausted = await engine.transition(id, "refill");
    expect(exhausted.currentStateName).toBe("report");
    expect(storage.read(id)!.stack[0].state_visits.cross_check).toBe(3);
  } finally {
    vi.restoreAllMocks();
    cleanupDir(dir);
  }
});

it("resumes a persisted unrouted pick with an empty queue and an exhausted cross-check budget", async () => {
  const { dir, storage, engine, id } = await fixture([11, 11, 11, 11]);
  try {
    await engine.transition(id, "continue");
    await engine.transition(id, "ready");
    await engine.transition(id, "refill");
    await engine.transition(id, "refill");
    // A server running the old template persisted the pick before the cap refused its exit.
    const session = storage.read(id)!;
    const frame = session.stack[session.active_frame];
    expect(frame.visit_base).toBeUndefined();
    expect(frame.state_visits.cross_check).toBe(3);
    frame.current_state = "pick";
    frame.state_visits.pick = 861;
    await storage.write(id, session);
    expect(engine.getStatus(id).prompt).toContain("not running — its last run was not routed");

    const resumed = await engine.resume(id);
    expect(resumed.status.currentStateName).toBe("report");
    expect(resumed.session.history.at(-1)).toMatchObject({
      from: "pick",
      to: "report",
      event: "action",
    });
    expect(resumed.session.stack[0].state_visits).toMatchObject({ pick: 861, cross_check: 3 });
  } finally {
    vi.restoreAllMocks();
    cleanupDir(dir);
  }
});
