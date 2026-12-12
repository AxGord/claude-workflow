import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { addQueueLine, formatTask, markQueue, pickQueue } from "./queue.js";
import { createTestEngine } from "./test-helpers.js";
import { formatQueueNext } from "./tools.js";

it("wakes the linked driver when an answered human wait is picked up", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-same-driver-"));
  try {
    spawnSync("git", ["init", "-q", dir]);
    const queue = path.join(dir, "queue.yaml");
    fs.writeFileSync(queue, "batch_size: 1\ntasks: []\n");
    await addQueueLine(queue, { id: "A", status: "pending", difficulty: 3, text: "work" });
    await markQueue(queue, "A", "running", undefined, { force: "test" });
    const { engine, storage } = createTestEngine({
      task: {
        initial: "work",
        driver: { model: "haiku", effort: "medium", prompt_ref: "task-driver" },
        states: {
          work: { prompt: "work", transitions: { done: "hold" } },
          hold: {
            prompt: "owner review",
            human: { question: "Proceed?" },
            transitions: { go: "end" },
          },
          end: { terminal: true, outcome: "complete" },
        },
      },
    });
    const { sessionId } = await engine.start("task", undefined, undefined, dir, undefined, {
      task: "A",
      queue_file: queue,
    });
    const driver = "a1d00000000000001";
    await engine.linkAgent(sessionId, driver, "driver");
    await engine.transition(sessionId, "done");
    await engine.answer(sessionId, "go", "proceed");
    const result = await pickQueue(queue);
    expect(result.admitted[0]?.resume).toBe(sessionId);
    expect(JSON.stringify(storage.read(sessionId))).toContain(driver);
    const prompt = formatQueueNext(result, false, storage);
    expect(formatTask(result.admitted[0], storage.read(sessionId)?.agent_id)).toContain(
      `driver=${driver}`,
    );
    expect(prompt).toContain(driver);
    expect(prompt).toMatch(/SendMessage/i);
    expect(prompt).toContain("only if SendMessage fails, spawn");
    const dispatch = fs.readFileSync("templates/batch.yaml", "utf8");
    const driverGuide = fs.readFileSync("templates/drivers/dispatch-driver.md", "utf8");
    for (const instructions of [dispatch, driverGuide]) {
      expect(instructions).toMatch(
        /Only if SendMessage fails,\s+spawn from `status\(\{session_id: P, key: "driver_call"\}\)` and link (?:it as driver|the new driver)/,
      );
    }
    const taskDriver = fs.readFileSync("templates/drivers/task-driver.md", "utf8");
    const agentDriver = fs.readFileSync("agents/driver.md", "utf8");
    for (const heading of [
      "A human wait — hand back AWAITING, then stop",
      "After a restart or a usage limit",
    ]) {
      const section = (text: string) => text.split(`## ${heading}\n`)[1]?.split("\n## ")[0];
      expect(section(taskDriver)).toBeDefined();
      expect(section(taskDriver)).toBe(section(agentDriver));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
