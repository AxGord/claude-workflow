// ENG-STALE-WATCH-SKIPS-HUMAN-WAIT: a task session waiting on its owner (`blocked_ask`, queue line `awaiting`) is not
// stalled. State is shared between server processes, and one whose engine is older than the project's workflow file
// (its strict `human:` schema refuses a newer key) cannot load it: its stale watcher must still see the wait.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { handbacksOf } from "./handback.js";
import { recordHumanAnswer } from "./human-wait.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { addQueueLine, markAwaiting, markQueue, readQueue, takeAwaiting } from "./queue.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { hashContent, TrustStore } from "./trust.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const root = resolve(__dirname, "..");
const DISPATCHER = "ad111111111111111";
const LATER = 2 * 3600 * 1000;
let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "wf-stale-human-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(scratch);
});

async function fixture() {
  const project = join(scratch, "workflows");
  mkdirSync(project);
  const workflow = join(project, "engine-task.yaml");
  copyFileSync(join(root, ".claude/workflows/engine-task.yaml"), workflow);
  const trust = new TrustStore(join(scratch, "trusted-workflows.json"));
  const storage = new InMemoryStorage();
  // one server process: its loader reads the workflow file as it is now
  const server = () => {
    trust.add(hashContent(readFileSync(workflow)), workflow);
    const executor = new Executor(new Pool(join(scratch, "pool")), join(scratch, "exec"));
    vi.spyOn(executor, "execute").mockResolvedValue({
      type: "exec",
      success: true,
      exit_code: 0,
      stdout: "",
      stderr: "",
    });
    const loader = new Loader(join(root, "templates"), join(scratch, "global"), project, trust);
    return new Engine(storage, loader, executor);
  };

  const queue = join(scratch, "queue.yaml");
  writeFileSync(queue, "batch_size: 2\ntasks: []\n");
  await addQueueLine(queue, {
    id: "T1",
    status: "pending",
    difficulty: 3,
    touches: ["src/engine.ts"],
    text: "the line",
  });
  await markQueue(queue, "T1", "running", undefined, { force: "test" });

  const engine = server();
  const disp = await engine.start("batch");
  const dcur = storage.read(disp.sessionId)!;
  dcur.stack[dcur.active_frame].current_state = "collect";
  dcur.context.queue_file = queue;
  dcur.context.task_workflow = "engine-task";
  await storage.write(disp.sessionId, dcur);
  await engine.linkAgent(disp.sessionId, DISPATCHER, "driver");

  const task = await engine.start("engine-task", DISPATCHER, disp.sessionId, scratch, undefined, {
    task: "T1",
    queue_file: queue,
    executor: "codex",
    wt: join(scratch, "wt"),
  });
  const park = async (state: string) => {
    const s = storage.read(task.sessionId)!;
    await storage.write(task.sessionId, {
      ...s,
      agent_id: "worker1",
      stack: [{ ...s.stack[0], current_state: state }],
    });
  };
  const askUser = async () => {
    await park("blocked");
    await engine.transition(task.sessionId, "ask_user", undefined, {
      ask_question: "Route A or B?",
    });
    expect(storage.read(task.sessionId)!.human_wait?.state).toBe("blocked_ask");
    expect(readQueue(queue).lines[0].status).toBe("awaiting");
  };
  // the workflow file gains a `human:` key this build does not know, as after an update of the engine
  const newerWorkflow = () => {
    const text = readFileSync(workflow, "utf8");
    const changed = text.replace(
      /^( +)frees_touches: true$/m,
      "$1frees_touches: true\n$1key_of_a_newer_engine: true",
    );
    expect(changed).not.toBe(text);
    writeFileSync(workflow, changed);
  };
  const staleHandbacks = async (watcher: Engine) => {
    await watcher.watchdogPass(Date.now() + LATER);
    return handbacksOf(storage.read(disp.sessionId)!.context)
      .map(h => h.text)
      .filter(t => t.includes(`session=${task.sessionId} reason=stale`));
  };
  const answer = () => recordHumanAnswer(storage, task.sessionId, "answered", "Route A", "main");
  // the line `running` again, its wait record dropped: as after a resume, or a failed `awaiting` mark
  const runLine = async () => expect(await takeAwaiting(queue, "T1", task.sessionId)).toBe("taken");
  // the line claimed by another session, which waits on it
  const awaitFor = async (session: string) => {
    const text = readFileSync(queue, "utf8");
    writeFileSync(queue, text.replace(/claim_session: \S+/, `claim_session: "${session}"`));
    await markAwaiting(queue, "T1", {
      since: new Date().toISOString(),
      session,
      state: "blocked_ask",
      question: "Route A or B?",
      show: [],
    });
  };
  return {
    engine,
    server,
    askUser,
    answer,
    runLine,
    awaitFor,
    park,
    newerWorkflow,
    staleHandbacks,
  };
}

it("a session at blocked_ask past the stale threshold raises no stale NEEDS-PARENT", async () => {
  const f = await fixture();
  await f.askUser();
  expect(await f.staleHandbacks(f.engine)).toEqual([]);
});

it("nor from a server process that cannot load the session's workflow", async () => {
  const f = await fixture();
  await f.askUser();
  f.newerWorkflow();
  expect(await f.staleHandbacks(f.server())).toEqual([]);
});

// the line left `running` (its `awaiting` mark failed): only the session's record says it waits
it("the session's own wait record holds without an awaiting line", async () => {
  const f = await fixture();
  await f.askUser();
  await f.runLine();
  f.newerWorkflow();
  expect(await f.staleHandbacks(f.server())).toEqual([]);
});

// answered, no slot yet: only the queue line says nobody is due
it("an answered wait whose line is still awaiting holds too", async () => {
  const f = await fixture();
  await f.askUser();
  await f.answer();
  f.newerWorkflow();
  expect(await f.staleHandbacks(f.server())).toEqual([]);
});

it("an answered wait whose line runs again raises one", async () => {
  const f = await fixture();
  await f.askUser();
  await f.answer();
  await f.runLine();
  f.newerWorkflow();
  expect(await f.staleHandbacks(f.server())).toEqual([
    expect.stringContaining("state=blocked_ask"),
  ]);
});

it("a session at an ordinary state still raises one", async () => {
  const f = await fixture();
  await f.park("work");
  expect(await f.staleHandbacks(f.engine)).toEqual([expect.stringContaining("state=work")]);
});

it("a line awaiting another session does not silence this one", async () => {
  const f = await fixture();
  await f.park("work");
  await f.awaitFor("0ther000");
  expect(await f.staleHandbacks(f.engine)).toEqual([expect.stringContaining("state=work")]);
});
