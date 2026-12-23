import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { handbacksOf } from "./handback.js";
import { editQueueLine, formatPickSummary, markQueue, pickQueue } from "./queue.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";

// ENG-PICK-URGENT-STARVED-ALERT: a line kept out of every pick by a touches overlap is nobody's news. Both blockers
// stand at owner waits (no slot, touches still claimed), so the pick goes on admitting other lines around it.
const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const DISPATCHER = "ad111111111111111";
const START = Date.parse("2026-12-14T08:00:00.000Z");
const HOUR = 3600 * 1000;
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const awaiting = (id: string, touches: string, session: string): string =>
  `  - id: ${id}\n    status: awaiting\n    difficulty: 3\n    touches: [ ${touches} ]\n` +
  `    human_wait: {since: "${new Date(START).toISOString()}", session: ${session}, state: look, question: look, show: []}\n` +
  `    text: owner look\n`;
const line = (id: string, status: string, priority: string, touches: string): string =>
  `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    priority: ${priority}\n` +
  `    touches: [ ${touches} ]\n    text: line ${id}\n`;

async function setup(starvedPriority: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wf-starved-"));
  dirs.push(d);
  spawnSync("git", ["-C", d, "init", "-q"]);
  const queue = path.join(d, "queue.yaml");
  fs.writeFileSync(
    queue,
    "batch_size: 4\ntasks:\n" +
      line("HOLDER", "running", "normal", "src/holder") +
      awaiting("WAIT-A", "tools", "aaaaaaaa") +
      awaiting("WAIT-B", "tools/dev", "bbbbbbbb") +
      line("STARVED", "pending", starvedPriority, "tools/dev/pick.ts") +
      line("NORM", "pending", "normal", "docs") +
      line("LOW", "pending", "low", "README.md"),
  );
  const storage = new InMemoryStorage();
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-starved-user-"));
  dirs.push(userDir);
  const engine = new Engine(storage, new Loader(TEMPLATES, userDir, null), new Executor());
  const disp = (await engine.start("batch")).sessionId;
  const dcur = storage.read(disp)!;
  dcur.stack[dcur.active_frame].current_state = "collect";
  dcur.context.queue_file = queue;
  dcur.context.task_workflow = "batch-task";
  await storage.write(disp, dcur);
  await engine.linkAgent(disp, DISPATCHER, "driver");
  const task = (
    await engine.start("batch-task", DISPATCHER, disp, d, undefined, { task: "HOLDER" })
  ).sessionId;
  const tcur = storage.read(task)!;
  tcur.stack[tcur.active_frame].current_state = "blocked";
  await storage.write(task, { ...tcur, agent_id: "driver1" });

  /** One pick an hour for `n` hours; every line the pick, the dispatcher's prompt and its stale sweep say. */
  const hours = async (n: number): Promise<string[]> => {
    const said: string[] = [];
    for (let i = 1; i <= n; i++) {
      vi.setSystemTime(START + i * HOUR);
      said.push(formatPickSummary(await pickQueue(queue), false));
      said.push(engine.getStatus(disp).prompt ?? "");
      said.push(...engine.staleLines(disp, true, Date.now()));
    }
    return said.flatMap(s => s.split("\n"));
  };
  return { engine, queue, task, hours, disp, storage };
}

/** The lines that tell of the starved line, its blocker and the path they collide on, all at once. */
const alerts = (said: readonly string[]): string[] =>
  said.filter(
    l => l.includes("STARVED") && l.includes("WAIT-A") && l.includes("tools/dev/pick.ts"),
  );

describe("a pick that keeps skipping a line for overlap tells the parent", () => {
  it.each(["urgent", "high"])(
    "a %s line skipped pick after pick is alerted, naming the blocker and the paths",
    async priority => {
      const { hours } = await setup(priority);
      expect(alerts(await hours(20))).not.toEqual([]);
    },
  );

  it("a running session holding until a line the pick cannot admit is alerted", async () => {
    const { engine, task, hours } = await setup("normal");
    await engine.setContext(task, "parent_answer", "hold until_done: STARVED");
    expect(alerts(await hours(3))).not.toEqual([]);
  });

  it("a running session whose open question names the line is alerted", async () => {
    const { engine, task, hours } = await setup("normal");
    await engine.setContext(task, "ask_parent", "Blocked until STARVED. Wait or go on?");
    expect(alerts(await hours(1))).not.toEqual([]);
  });

  it("a holder that fills the window its awaited line needs is alerted while it still holds the slot", async () => {
    const { engine, queue, task, disp, storage } = await setup("normal");
    fs.writeFileSync(
      queue,
      "batch_size: 1\ntasks:\n" +
        line("HOLDER", "running", "normal", "src/holder") +
        line("NEXT", "pending", "normal", "docs"),
    );
    await engine.setContext(task, "parent_answer", "hold until_done: NEXT");
    await engine.recordDueHandbacks(disp, true, Date.now());
    const texts = handbacksOf(storage.read(disp)!.context)
      .filter(h => h.kind === "STARVED")
      .map(h => h.text);
    expect(texts).toEqual([expect.stringMatching(/^STARVED task=NEXT .*window full.*task=HOLDER/)]);
  });

  it("is quiet before the threshold,about a normal line nobody waits on, and keeps to starved_after:", async () => {
    const quiet = await setup("normal");
    expect(alerts(await quiet.hours(20))).toEqual([]);
    expect(fs.readFileSync(quiet.queue, "utf8")).not.toContain("overlap_since");

    const { queue } = await setup("urgent");
    const at = async (minutes: number): Promise<string> => {
      vi.setSystemTime(START + minutes * 60000);
      return formatPickSummary(await pickQueue(queue), false);
    };
    await at(0);
    expect(await at(59)).not.toContain("STARVED:");
    expect(await at(60)).toContain("STARVED: task=STARVED");
    fs.writeFileSync(queue, `starved_after: 90\n${fs.readFileSync(queue, "utf8")}`);
    expect(await at(89)).not.toContain("STARVED:");
    expect(await at(90)).toContain("STARVED: task=STARVED");
  });

  it("records one hand-back for main, without a pick, and drops it when the line is unblocked", async () => {
    const { engine, queue, disp, storage } = await setup("urgent");
    const starved = () =>
      handbacksOf(storage.read(disp)!.context).filter(h => h.kind === "STARVED");
    await engine.recordDueHandbacks(disp, true, START);
    // no pick weighed the line: the pass itself started its clock
    expect(fs.readFileSync(queue, "utf8")).toContain("overlap_since:");
    expect(starved()).toEqual([]);
    vi.setSystemTime(START + 2 * HOUR);
    await engine.recordDueHandbacks(disp, true, Date.now());
    await engine.recordDueHandbacks(disp, true, Date.now());
    expect(starved()).toHaveLength(1);
    expect(starved()[0]?.text).toMatch(/^STARVED task=STARVED .*WAIT-A.*tools\/dev\/pick\.ts/);
    await markQueue(queue, "WAIT-A", "dropped", "gone");
    await markQueue(queue, "WAIT-B", "dropped", "gone");
    await engine.recordDueHandbacks(disp, true, Date.now());
    expect(starved()).toEqual([]);
    expect(fs.readFileSync(queue, "utf8")).not.toContain("overlap_since");
  });

  it("the mark is the engine's: an edit that sets it is refused", async () => {
    const { queue } = await setup("urgent");
    await expect(editQueueLine(queue, "STARVED", { overlap_since: "x" })).rejects.toThrow(
      "written by the engine",
    );
  });

  it("the pick says when the blocker is an awaiting line", async () => {
    const { queue } = await setup("urgent");
    const out = formatPickSummary(await pickQueue(queue), true);
    const why = out.split("\n").find(l => l.startsWith("  STARVED:"));
    expect(why).toContain("overlaps WAIT-A");
    expect(why).toContain("awaiting");
  });
});
