// ENG-RESERVE-RAISE-WAKES-DISPATCHER: window full, reserve full, an answered wait. Raising `reserve_slots` makes
// the wait admissible, so it wakes the dispatcher as a window raise does (CLI, `queue_header`, the pane's command).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { pendingWindowWake, planPick, readQueue, setQueueHeader, setQueueWindow } from "./queue.js";
import { InMemoryStorage, cleanupDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";
import type { SessionState } from "./types.js";

vi.mock("claude-code", () => ({
  atom: (o: { key: string }) => o.key,
  read: (_$: { snapshot: unknown }) => Promise.resolve(_$.snapshot),
  update: () => Promise.resolve(),
}));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = path.join(ROOT, "templates");
const AGENT = "ae7ba885586291184";
const SID = "d1d1d1d1";

const argv = process.argv;
const dirs: string[] = [];
beforeEach(() => {
  process.env.WF_DISPATCHER = "1";
});
afterEach(() => {
  delete process.env.WF_DISPATCHER;
  delete process.env.STATE_DIR;
  process.argv = argv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

function tmp(name: string): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  dirs.push(d);
  return d;
}

const ANSWERED =
  "status: awaiting, human_wait: {since: 2026-12-21T10:00:00.000Z, session: s-wait, state: owner_look, answered: 2026-12-21T11:00:00.000Z, route: go}";

/**
 * Window 1 full (RUN), reserve 1 full (URG), WAIT awaiting with its answer: nothing is admissible.
 * `plain` swaps WAIT for an ordinary pending line, which no reserve slot takes, under a window of `batch`.
 */
function fixture(
  state: string,
  plain?: { batch: number },
): { queue: string; session: SessionState } {
  const d = tmp("wf-reserve-raise-");
  const queue = path.join(d, "q.yaml");
  const line = (id: string, extra: string) =>
    `  - {id: ${id}, touches: [${id}.ts], repo: ${d}, workflow: batch-task, difficulty: 3, ${extra}}\n`;
  fs.writeFileSync(
    queue,
    `batch_size: ${plain?.batch ?? 1}\nreserve_slots: 1\noverlap: files\ntasks:\n` +
      line("RUN", "status: running") +
      line("URG", "status: running, priority: urgent") +
      line("WAIT", plain ? "status: pending" : ANSWERED),
  );
  expect(planPick(readQueue(queue)).admitted.map(a => a.id)).toEqual(
    plain && plain.batch > 2 ? ["WAIT"] : [],
  );
  const session = {
    session_id: SID,
    stack: [
      {
        workflow: "batch",
        current_state: state,
        state_visits: {},
        total_transitions: 0,
      },
    ],
    active_frame: 0,
    agent_id: AGENT,
    claude_session_id: "conv-1",
    started_at: "2026-12-21T10:00:00Z",
    updated_at: "2026-12-21T10:00:00Z",
    history: [],
    overrides: {},
    context: {
      queue_file: queue,
      task_workflow: "batch-task",
      cwd: d,
      dispatcher_call: "DRIVER",
    },
  } as unknown as SessionState;
  return { queue, session };
}

/** Whether anything addresses the dispatcher: a note naming its session, or a wake owed in the session. */
const wakes = (reply: string, session: SessionState): string[] => [
  ...(reply.includes(`dispatcher session ${SID}`) ? ["note"] : []),
  ...["wake_owed", "main_wake_owed"].filter(k => session.context[k] !== undefined),
];

/** `wf-queue` in this process, its sessions in STATE_DIR. */
async function cli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const spy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(c => (out.push(String(c)), true));
  process.argv = ["node", "wf-queue", ...args];
  process.exitCode = undefined;
  vi.resetModules();
  await import("./queue-cli.js");
  for (let i = 0; i < 500 && process.exitCode === undefined; i++)
    await new Promise(r => setTimeout(r, 10));
  spy.mockRestore();
  const exitCode = Number(process.exitCode ?? -1);
  process.exitCode = undefined;
  return { exitCode, stdout: out.join(""), stderr: "" };
}

function stored(session: SessionState): () => SessionState {
  const state = tmp("wf-reserve-state-");
  process.env.STATE_DIR = state;
  const file = path.join(state, `${SID}.json`);
  fs.writeFileSync(file, JSON.stringify(session));
  return () => JSON.parse(fs.readFileSync(file, "utf8")) as SessionState;
}

async function viaCli(
  knob: "window" | "reserve",
  plain?: { batch: number },
): Promise<{ queue: string; woke: string[] }> {
  const { queue, session } = fixture("collect", plain);
  const read = stored(session);
  const r = await cli(
    knob === "window"
      ? [queue, "--batch-size", "2", "--reason", "wider"]
      : [queue, "--header-set", "reserve_slots=2"],
  );
  expect(r.exitCode).toBe(0);
  return { queue, woke: wakes(r.stdout, read()) };
}

async function viaTool(
  knob: "window" | "reserve",
  plain?: { batch: number },
): Promise<{ queue: string; woke: string[] }> {
  const { queue, session } = fixture("collect", plain);
  const storage = new InMemoryStorage();
  await storage.update(SID, () => session);
  const loader = new Loader(TEMPLATES, tmp("wf-reserve-project-"), null);
  const engine = new Engine(storage, loader, new Executor());
  type Handler = (a: object) => Promise<{ isError?: boolean; content: { text: string }[] }>;
  const handlers = new Map<string, Handler>();
  registerTools(
    {
      registerTool: (n: string, _c: unknown, h: Handler) => handlers.set(n, h),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const r = await handlers.get("queue_header")!(
    knob === "window"
      ? { file: queue, batch_size: 2, reason: "wider" }
      : { file: queue, reserve_slots: 2 },
  );
  expect(r.isError).toBeUndefined();
  return { queue, woke: wakes(r.content[0].text, storage.read(SID)!) };
}

/** The pane's `/wf-window 2` / `/wf-reserve 2`, its `wf-queue` run in this process. */
async function viaPane(
  knob: "window" | "reserve",
  plain?: { batch: number },
  at = "dispatch",
): Promise<{ queue: string; woke: string[] }> {
  // at `dispatch` the wake is a mark in the session; at `collect` the engine runs the pick
  const { queue, session } = fixture(at, plain);
  const read = stored(session);
  type Command = ($: unknown, e: { args: string }, next?: unknown) => unknown;
  const commands = new Map<string, Command>();
  const { register } = (await import("../hooks/plan-pane.tsx")) as unknown as {
    register: (on: unknown) => void;
  };
  register((event: string, filter: unknown, handler?: Command) => {
    const command = (filter as { command?: string } | undefined)?.command;
    if (event === "command.run" && command && handler) commands.set(command, handler);
    return { catch: () => undefined };
  });
  const ran: string[][] = [];
  const $ = {
    snapshot: {
      sessions: [],
      lands: [],
      queue: { file: queue, window: 1, reserve: 1, running: [{}, {}] },
    },
    session: { id: () => Promise.resolve("conv-1") },
    process: {
      hookEnv: () => Promise.resolve({ CLAUDE_PLUGIN_ROOT: ROOT }),
      run: (command: string[]) => {
        ran.push(command.slice(2));
        return cli(command.slice(1));
      },
    },
  };
  // redrawing the pane after the wake mark needs a host this fake has none of: only the session is read
  await Promise.resolve(commands.get(`wf-${knob}`)!($, { args: "2" })).catch(() => undefined);
  expect(ran.length).toBeGreaterThan(0);
  return { queue, woke: wakes("", read()) };
}

describe.each([
  ["wf-queue", viaCli],
  ["queue_header", viaTool],
  ["the pane command", viaPane],
])("a raise through %s that makes an answered wait admissible", (_name, raise) => {
  it("control: a window raise wakes the dispatcher", async () => {
    const { queue, woke } = await raise("window");
    expect(planPick(readQueue(queue)).admitted.map(a => a.id)).toEqual(["WAIT"]);
    expect(woke).not.toEqual([]);
  });

  it("a reserve raise wakes the dispatcher too", async () => {
    const { queue, woke } = await raise("reserve");
    expect(planPick(readQueue(queue)).admitted.map(a => a.id)).toEqual(["WAIT"]);
    expect(woke).not.toEqual([]);
  });
});

describe.each([
  ["wf-queue", viaCli],
  ["queue_header", viaTool],
  ["the pane command", viaPane],
])("a reserve raise through %s", (_name, raise) => {
  it("wakes nobody when it admits nothing new, though a pending line is admissible already", async () => {
    const { queue, woke } = await raise("reserve", { batch: 3 });
    expect(woke).toEqual([]);
    expect(readQueue(queue).header.window_wake).toBeUndefined();
  });

  it("wakes nobody with no answered wait and no urgent line", async () => {
    const { queue, woke } = await raise("reserve", { batch: 1 });
    expect(planPick(readQueue(queue)).admitted).toEqual([]);
    expect(woke).toEqual([]);
    expect(readQueue(queue).header.window_wake).toBeUndefined();
  });
});

describe("the recorded wake of a reserve raise", () => {
  const raise = ["--header-set", "reserve_slots=2", "--defer-wake", "--conversation", "conv-1"];

  it("is pending until processed, and goes when the reserve moves off its number", async () => {
    const { queue, session } = fixture("collect");
    stored(session);
    const r = await cli([queue, ...raise]);
    expect(r.stdout).toContain("note: dispatcher wake pending.");
    expect(pendingWindowWake(readQueue(queue))).toMatchObject({
      knob: "reserve",
      from: 1,
      to: 2,
      conversation: "conv-1",
    });
    await cli([queue, "--header-set", "reserve_slots=1"]);
    expect(readQueue(queue).header.window_wake).toBeUndefined();
  });

  it("is not taken for the repeat of a temporary window of the same number", async () => {
    const { queue, session } = fixture("collect");
    stored(session);
    await setQueueWindow(queue, 1, "spike", "RUN done");
    await setQueueHeader(queue, undefined, [["reserve_slots", 2]], {
      id: "w1",
    });
    await expect(setQueueWindow(queue, 2, "spike", "RUN done", { id: "w2" })).rejects.toThrow(
      /a window until RUN done is pending/,
    );
  });

  it("--defer-wake is refused for a header key that raises nothing", async () => {
    const { queue } = fixture("collect");
    const r = await cli([queue, "--header-set", "overlap=files", "--defer-wake"]);
    expect(r.exitCode).toBe(2);
  });
});

describe("the pane's reserve raise at a dispatcher's collect", () => {
  it("admits the answered line into the reserve slot with no hand message", async () => {
    const { queue } = await viaPane("reserve", undefined, "collect");
    expect(readQueue(queue).lines.find(l => l.id === "WAIT")!.status).toBe("running");
  });
});
