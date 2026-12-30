import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import {
  addQueueLine,
  deadAfterDueLines,
  editQueueLine,
  formatMark,
  formatPickSummary,
  markDeadAfterHanded,
  markQueue,
  planPick,
  readQueue,
} from "./queue.js";
import { InMemoryStorage } from "./test-helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const line = (id: string, status: string, extra = ""): string =>
  `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    touches: [ ${id.toLowerCase()} ]\n${extra}    text: line ${id}\n`;

function queue(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-queue-dead-after-"));
  dirs.push(dir);
  const file = path.join(dir, "q.yaml");
  fs.writeFileSync(file, `batch_size: 2\ntasks:\n${body}`);
  return file;
}

describe("an after: on a failed or dropped line (no split_into) can never be admitted", () => {
  it("the mark that ends a line failed lists every open line whose after names it", async () => {
    const f = queue(line("DEAD", "running") + line("WAITER", "pending", "    after: [ DEAD ]\n"));
    const answer = formatMark(await markQueue(f, "DEAD", "failed", "premise false"));
    expect(answer).toContain("WAITER");
  });

  it("the mark that drops a line lists its dependents too", async () => {
    const f = queue(line("DEAD", "pending") + line("WAITER", "pending", "    after: [ DEAD ]\n"));
    const answer = formatMark(await markQueue(f, "DEAD", "dropped", "already on main"));
    expect(answer).toContain("WAITER");
  });

  it("queue_add refuses an after naming a failed line without split_into", async () => {
    const f = queue(line("DEAD", "failed"));
    await expect(
      addQueueLine(f, {
        id: "LATE",
        difficulty: 3,
        touches: ["src/late.ts"],
        after: ["DEAD"],
        text: "late",
      }),
    ).rejects.toThrow(/DEAD/);
  });

  it("queue_edit refuses an after naming a dropped line without split_into", async () => {
    const f = queue(line("DEAD", "dropped") + line("WAITER", "pending"));
    await expect(editQueueLine(f, "WAITER", { after: "DEAD" })).rejects.toThrow(/DEAD/);
  });

  it("a split line (failed, split_into set) is still accepted as an after", async () => {
    const f = queue(line("S", "failed", "    split_into: [ S1 ]\n") + line("S1", "pending"));
    const r = await addQueueLine(f, {
      id: "LATE",
      difficulty: 3,
      touches: ["src/late.ts"],
      after: ["S"],
      text: "late",
    });
    expect(r.id).toBe("LATE");
  });
});

describe("the pick and the dispatcher surface a dead after", () => {
  it("the pick's summary counts the lines blocked by a dead after under their own reason", () => {
    const f = queue(
      line("DEAD", "failed") +
        line("WAITER", "pending", "    after: [ DEAD ]\n") +
        line("RUNS", "running") +
        line("LIVE", "pending", "    after: [ RUNS ]\n"),
    );
    const q = readQueue(f);
    const plan = planPick(q);
    expect(plan.deadAfter).toEqual([{ id: "WAITER", dead: ["DEAD"] }]);
    const out = formatPickSummary({ ...plan, dryRun: false }, false);
    expect(out).toContain("1 line(s) blocked by a dead after:");
    expect(out).toContain("WAITER → DEAD");
    expect(out).not.toContain("LIVE →");
  });

  it("a split line's dependent is not dead: it waits for the slices", () => {
    const f = queue(
      line("S", "failed", "    split_into: [ S1 ]\n") +
        line("S1", "pending") +
        line("W", "pending", "    after: [ S ]\n"),
    );
    expect(planPick(readQueue(f)).deadAfter).toBeUndefined();
    expect(deadAfterDueLines(readQueue(f))).toEqual([]);
  });

  it("a dead after is listed once for the dispatcher: dead_after_handed records it on the line", async () => {
    const f = queue(line("DEAD", "dropped") + line("WAITER", "pending", "    after: [ DEAD ]\n"));
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-dead-after-user-"));
    dirs.push(userDir);
    const storage = new InMemoryStorage();
    const engine = new Engine(
      storage,
      new Loader(path.join(root, "templates"), userDir, null),
      new Executor(),
    );
    const disp = (await engine.start("batch")).sessionId;
    const cur = storage.read(disp)!;
    cur.stack[cur.active_frame].current_state = "collect";
    cur.context.queue_file = f;
    cur.context.task_workflow = "batch-task";
    await storage.write(disp, cur);
    const lines = engine.deadAfterLines(disp);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("DEAD-AFTER-DUE: task=WAITER after=DEAD (dropped)");
    expect(engine.getStatus(disp).prompt).toContain("DEAD-AFTER-DUE: task=WAITER");
    await engine.setContext(disp, "dead_after_handed", "WAITER");
    expect(engine.deadAfterLines(disp)).toEqual([]);
    expect(fs.readFileSync(f, "utf8")).toContain("dead_after_handed: DEAD");
    await expect(editQueueLine(f, "WAITER", { dead_after_handed: "x" })).rejects.toThrow(
      /dead_after_handed/u,
    );
  });

  it("the dispatcher's rules hand it back once, keyed by dead_after_handed", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const rules = fs.readFileSync(
      path.join(root, "templates", "drivers", "dispatch-driver.md"),
      "utf8",
    );
    expect(rules).toContain("DEAD-AFTER-DUE:");
    expect(rules).toContain("dead_after_handed");
    expect(fs.readFileSync(path.join(root, "templates", "batch.yaml"), "utf8")).toContain(
      "{{dead_afters}}",
    );
  });

  it("a dead after is counted while the window is full or paused", () => {
    const body =
      line("DEAD", "failed") +
      line("RUNS", "running") +
      line("WAITER", "pending", "    after: [ DEAD ]\n");
    const full = queue(body);
    expect(planPick(readQueue(full)).deadAfter).toEqual([{ id: "WAITER", dead: ["DEAD"] }]);
    const paused = queue(body);
    fs.writeFileSync(
      paused,
      fs.readFileSync(paused, "utf8").replace("batch_size: 2", "batch_size: 0"),
    );
    expect(planPick(readQueue(paused)).deadAfter).toEqual([{ id: "WAITER", dead: ["DEAD"] }]);
  });

  it("retry then a second failure of the same line is told to the parent again", async () => {
    const f = queue(line("X", "running") + line("W", "pending", "    after: [ X ]\n"));
    await markQueue(f, "X", "failed", "first");
    expect(deadAfterDueLines(readQueue(f))).toHaveLength(1);
    await markDeadAfterHanded(f, "W");
    expect(deadAfterDueLines(readQueue(f))).toEqual([]);
    await markQueue(f, "X", "running", undefined, { retry: true });
    expect(fs.readFileSync(f, "utf8")).not.toContain("dead_after_handed");
    await markQueue(f, "X", "failed", "second");
    expect(deadAfterDueLines(readQueue(f))).toHaveLength(1);
  });

  it("the dispatcher's own description and rules name DEAD-AFTER beside OWED", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const agent = fs.readFileSync(path.join(root, "agents", "dispatcher.md"), "utf8");
    expect(agent).toContain("OWED, DEAD-AFTER, AWAITING, HANDOVER and CODEX-WAIT hand-back");
    expect(agent).toContain("OWED, DEAD-AFTER or HANDOVER hand-back is the engine's record");
    expect(fs.readFileSync(path.join(root, "templates", "batch.yaml"), "utf8")).toContain(
      "a DEAD-AFTER message",
    );
  });
});
