import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import {
  addQueueLine,
  editQueueLine,
  markAwaiting,
  markQueue,
  planPick,
  readQueue,
} from "./queue.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { hashContent, TrustStore } from "./trust.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const root = resolve(__dirname, "..");
const question = "Which of the two designs: A (a new route) or B (a new state)?";
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "wf-engine-task-ask-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(scratch);
});

// The real engine-task workflow, its session parked at `blocked` (as a driver finds it after a worker's NEEDS-PARENT),
// beside a pending line that overlaps the blocked line's touches.
async function blockedFixture() {
  const project = join(scratch, "workflows");
  mkdirSync(project);
  const workflow = join(project, "engine-task.yaml");
  copyFileSync(join(root, ".claude/workflows/engine-task.yaml"), workflow);
  const trust = new TrustStore(join(scratch, "trusted-workflows.json"));
  trust.add(hashContent(readFileSync(workflow)), workflow);
  const loader = new Loader(join(root, "templates"), join(scratch, "global"), project, trust);
  const storage = new InMemoryStorage();
  const executor = new Executor(new Pool(join(scratch, "pool")), join(scratch, "exec"));
  vi.spyOn(executor, "execute").mockResolvedValue({
    type: "exec",
    success: true,
    exit_code: 0,
    stdout: "",
    stderr: "",
  });

  const queue = join(scratch, "queue.yaml");
  writeFileSync(queue, "batch_size: 1\ntasks: []\n");
  await addQueueLine(queue, {
    id: "T-BLOCKED",
    status: "pending",
    difficulty: 3,
    touches: ["src/engine.ts"],
    text: "the blocked line",
  });
  await addQueueLine(queue, {
    id: "T-OVERLAP",
    status: "pending",
    difficulty: 3,
    touches: ["src/engine.ts"],
    text: "a line overlapping the blocked one",
  });
  await addQueueLine(queue, {
    id: "T-OTHER",
    status: "pending",
    difficulty: 3,
    touches: ["docs/other.md"],
    text: "a line that touches nothing of the blocked one",
  });
  await markQueue(queue, "T-BLOCKED", "running", undefined, { force: "test" });

  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start(
    "engine-task",
    undefined,
    undefined,
    scratch,
    undefined,
    { task: "T-BLOCKED", queue_file: queue, executor: "codex", wt: join(scratch, "wt") },
  );
  const session = storage.read(sessionId)!;
  await storage.write(sessionId, {
    ...session,
    stack: [{ ...session.stack[0], current_state: "blocked" }],
  });
  return { engine, storage, sessionId, queue };
}

const lineOf = (queue: string, id: string) => readQueue(queue).lines.find(l => l.id === id)!;

it("blocked offers ask_user, and taking it marks the line awaiting and frees its slot", async () => {
  const { engine, sessionId, queue } = await blockedFixture();
  const status = engine.getStatus(sessionId);
  expect(status.currentStateName).toBe("blocked");
  expect(Object.keys(status.availableTransitions)).toContain("ask_user");

  // running, with the window of one taken: nothing is admitted while the line holds its slot
  expect(planPick(readQueue(queue)).admitted).toEqual([]);

  const waiting = await engine.transition(sessionId, "ask_user", undefined, {
    ask_question: question,
  });
  expect(waiting.prompt).toContain(`AWAITING task=T-BLOCKED session=${sessionId}`);
  expect(lineOf(queue, "T-BLOCKED").status).toBe("awaiting");
  expect(lineOf(queue, "T-BLOCKED").humanWait).toMatchObject({
    session: sessionId,
    question: expect.stringContaining(question) as string,
  });
  // the slot and the touches claim are free: the line that overlaps the blocked one, first in the queue, is admitted now
  expect(planPick(readQueue(queue)).admitted.map(a => a.id)).toEqual(["T-OVERLAP"]);
});

it("only a wait that frees_touches releases the claim: an ordinary human wait keeps it", async () => {
  const { sessionId, queue } = await blockedFixture();
  const wait = {
    since: "2026-12-22T10:00:00Z",
    session: sessionId,
    state: "ask",
    question: "q",
    show: [],
  };
  await markAwaiting(queue, "T-BLOCKED", wait);
  expect(planPick(readQueue(queue)).admitted.map(a => a.id)).toEqual(["T-OTHER"]);
  await markAwaiting(queue, "T-BLOCKED", { ...wait, freesTouches: true });
  expect(lineOf(queue, "T-BLOCKED").humanWait?.freesTouches).toBe(true);
  expect(planPick(readQueue(queue)).admitted.map(a => a.id)).toEqual(["T-OVERLAP"]);
});

it("an exclusive line keeps its claim through a wait that frees_touches", async () => {
  const { sessionId, queue } = await blockedFixture();
  await editQueueLine(queue, "T-BLOCKED", { exclusive: "true" });
  await markAwaiting(queue, "T-BLOCKED", {
    since: "2026-12-22T10:00:00Z",
    session: sessionId,
    state: "ask",
    question: "q",
    show: [],
    freesTouches: true,
  });
  expect(planPick(readQueue(queue)).admitted).toEqual([]);
});

it("the user's answer returns the session to blocked with the text as parent_answer", async () => {
  const { engine, storage, sessionId, queue } = await blockedFixture();
  await engine.transition(sessionId, "ask_user", undefined, { ask_question: question });
  const wait = storage.read(sessionId)?.human_wait;
  expect(wait).toBeDefined();
  const route = wait!.routes[0];
  await engine.answer(sessionId, route, "take design B");
  const resumed = await engine.transition(sessionId, route);
  expect(resumed.currentStateName).toBe("blocked");
  expect(resumed.context.parent_answer).toBe("take design B");
  expect(lineOf(queue, "T-BLOCKED").status).toBe("running");
  // the return does not tell the driver to ask the parent again: the answer is shown and is the decision to act on
  expect(resumed.prompt).toContain("`take design B`");
  expect(resumed.prompt).toContain("hand back NO NEEDS-PARENT for it");
  expect(resumed.prompt).toContain('key: "parent_answer", value: ""');
  // a design choice names no transition: a Codex line has no worker to message, so the decision goes to Codex
  const brief = `The user's call on: ${question} Answer: take design B`;
  expect(resumed.prompt).toContain(`parent_fix_brief: "${brief}"`);
  await engine.transition(sessionId, "parent_fix", undefined, { parent_fix_brief: brief });
  expect(storage.read(sessionId)?.context.fix_cause).toBe(brief);
});

it("the driver instructions name ask_user and the user's answer at blocked", () => {
  for (const f of ["agents/driver.md", "templates/drivers/task-driver.md"]) {
    const text = readFileSync(join(root, f), "utf8");
    expect(text, f).toContain("`parent_edited`, `ask_user` or `decided`");
    expect(text, f).toContain("never hand back NEEDS-PARENT for it");
  }
});
