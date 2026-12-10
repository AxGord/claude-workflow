import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";

// ENG-DRIVER-WAKES-LIMIT-KILLED-WORKER: a worker killed by the 5-hour limit has no engine call for hours, and
// the driver woken after the reset ends WAITING without messaging it. The STALE line the parent reads must not
// tell it to wait on such a worker ("wait, not gone"); it says to SendMessage the driver to wake its agent.
const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const DISPATCHER = "ad111111111111111";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const HOURS = 60 * 60 * 1000;

async function staleLine(ageMs: number, linkAgeMs: number = ageMs): Promise<string> {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wf-limit-"));
  dirs.push(d);
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, new Loader(TEMPLATES, d, null), new Executor());
  const disp = await engine.start("batch");
  const dcur = storage.read(disp.sessionId)!;
  dcur.stack[dcur.active_frame].current_state = "collect";
  const queue = path.join(d, "queue.yaml");
  fs.writeFileSync(queue, "batch_size: 2\ntasks:\n  - id: T1\n    status: running\n");
  dcur.context.queue_file = queue;
  await storage.write(disp.sessionId, dcur);
  await engine.linkAgent(disp.sessionId, DISPATCHER, "driver");
  const task = await engine.start("batch-task", DISPATCHER, disp.sessionId, d, undefined, {
    task: "T1",
  });
  const tcur = storage.read(task.sessionId)!;
  tcur.stack[tcur.active_frame].current_state = "work";
  await storage.write(task.sessionId, tcur);
  await engine.linkAgent(task.sessionId, "a1d00000000000001", "driver");
  await engine.linkAgent(task.sessionId, "a2e00000000000002", "worker");
  const aged = storage.read(task.sessionId)!;
  const then = new Date(Date.now() - ageMs).toISOString();
  const linked = new Date(Date.now() - linkAgeMs).toISOString();
  await storage.write(task.sessionId, {
    ...aged,
    updated_at: then,
    agent_links: aged.agent_links?.map(l => ({ ...l, at: linked })),
  });
  const prompt = engine.getStatus(disp.sessionId).prompt;
  const lines = prompt.split("\n").filter(l => l.startsWith("STALE: session " + task.sessionId));
  expect(lines.length).toBe(1);
  return lines[0];
}

describe("STALE line of a task whose linked worker has been silent for hours", () => {
  it("tells the parent to have the driver wake its agent, not to wait", async () => {
    const line = await staleLine(6 * HOURS);
    expect(line).not.toContain("wait, not gone");
    expect(line).toMatch(/SendMessage the driver: wake your agent/u);
  });
});

describe("STALE line of a task whose worker was linked inside the stale window", () => {
  it("still says wait, not gone", async () => {
    const line = await staleLine(6 * HOURS, 5 * 60 * 1000);
    expect(line).toContain("wait, not gone");
    expect(line).not.toContain("wake your agent");
  });
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("a driver woken after a restart or a usage limit", () => {
  for (const file of ["agents/driver.md", "templates/drivers/task-driver.md"]) {
    it(`${file} messages its current worker once, whatever that agent's session`, () => {
      const text = fs.readFileSync(path.join(ROOT, file), "utf8");
      const start = text.indexOf("## After a restart or a usage limit");
      expect(start).toBeGreaterThan(-1);
      const section = text.slice(start, text.indexOf("\n## ", start + 1)).replace(/\s+/gu, " ");
      expect(section).toContain("Continue from your transcript and files.");
      expect(section).toContain("whatever that agent's session");
      expect(section).not.toContain("whose session has not ended");
      expect(section).toContain("`DELIVERY:` line");
      expect(section).toContain("`[Subagent hand-back]` line");
      expect(section).toContain("REPLACES the once-per-wait probe");
    });
  }

  it("the dispatcher's driver-ended rule does not wait on a worker silent past the stale window", () => {
    const text = fs.readFileSync(path.join(ROOT, "templates/drivers/dispatch-driver.md"), "utf8");
    expect(text).toContain("wake your agent");
    expect(text).not.toContain("task-driver.md § After a restart:");
  });
});
