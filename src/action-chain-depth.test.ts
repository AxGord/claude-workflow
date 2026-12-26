import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { staleness } from "./stale.js";
import { stepNote } from "./takeover.js";
import { registerTools } from "./tools.js";
import { InMemoryStorage, cleanupDir, createTestLoader } from "./test-helpers.js";

// ENG-ACTION-CHAIN-DEPTH-AT-SPLIT: a long but finite auto chain must not be reported as an error
// by the transition that started it, after the states were already taken.
const EXECS = 25; // more than the engine's chain limit of 20

function chain(extra: object = {}): object {
  return {
    initial: "begin",
    ...extra,
    states: {
      begin: { prompt: "begin", transitions: { started: "e1" } },
      ...Object.fromEntries(
        Array.from({ length: EXECS }, (_, i) => [
          `e${i + 1}`,
          {
            type: "exec",
            command: "true",
            on_success: i + 1 === EXECS ? "end" : `e${i + 2}`,
            on_error: "failed",
          },
        ]),
      ),
      end: { terminal: true, outcome: "complete" },
      failed: { terminal: true, outcome: "fail" },
    },
  };
}

type Handler = (args: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

let dir: string | undefined;
afterEach(() => {
  if (dir) cleanupDir(dir);
  dir = undefined;
});

function setup(workflows: Record<string, object>) {
  const storage = new InMemoryStorage();
  const result = createTestLoader(workflows);
  dir = result.dir;
  const engine = new Engine(storage, result.loader, new Executor());
  const handlers = new Map<string, Handler>();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h) } as never,
    engine,
    {} as never,
    result.loader,
    storage,
  );
  const call = (tool: string, args: object) => handlers.get(tool)!(args);
  return { storage, engine, call, loader: result.loader };
}

/** A session whose chain has just paused: 20 execs ran, e21 has not. */
async function paused(extra?: object) {
  const made = setup({ chain: chain(extra) });
  const sid = (await made.engine.start("chain")).sessionId;
  const moved = await made.call("transition", {
    session_id: sid,
    transition: "started",
    set: { recon_session: "140a84d4" },
  });
  return { ...made, sid, moved };
}

describe("an automatic chain longer than the limit of one call", () => {
  it("replies without error, keeps the set key, and status continues it to the terminal", async () => {
    const { storage, call, sid, moved } = await paused();

    expect(moved.isError, moved.content[0].text).toBeUndefined();
    expect(moved.content[0].text).toContain('action chain paused before state "e21"');
    expect(storage.read(sid)?.context.recon_session).toBe("140a84d4");

    const status = await call("status", { session_id: sid });
    expect(status.isError, status.content[0].text).toBeUndefined();
    expect(status.content[0].text).toContain("ACTION CHAIN CONTINUED");
    expect(storage.read(sid)?.stack).toHaveLength(0);
    expect(storage.read(sid)?.outcome).toBe("completed");
  });

  it("is continued by a transition, which itself is not taken", async () => {
    const { storage, call, sid } = await paused();

    const moved = await call("transition", { session_id: sid, transition: "started" });
    expect(moved.content[0].text).toContain("ACTION CHAIN CONTINUED");
    expect(moved.content[0].text).toContain('Transition "started" was NOT taken');
    expect(storage.read(sid)?.outcome).toBe("completed");
  });

  it("is not run again by a second server that read the pause before the first one took it", async () => {
    const { storage, engine, loader, sid } = await paused();
    const stale = storage.read(sid)!;
    await engine.adoptOrphanedExec(sid);
    const other = new Engine(storage, loader, new Executor());
    const run = vi.spyOn(Executor.prototype, "execute");
    vi.spyOn(storage, "read").mockReturnValueOnce(stale);

    expect(await other.adoptOrphanedExec(sid)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("is continued by status also where the pause stands at the transition cap", async () => {
    // 1 agent transition + 19 routed execs = the cap, with e21 not run
    const { storage, call, sid } = await paused({ max_transitions: 21 });
    expect(storage.read(sid)?.stack[0].current_state).toBe("e21");

    const status = await call("status", { session_id: sid });
    expect(status.content[0].text).toContain("ACTION CHAIN CONTINUED");
    expect(storage.read(sid)?.outcome).toBe("completed");
  });

  it("is not a step waiting for a lease: a leased state it paused at goes stale", async () => {
    const { storage, sid } = await paused();
    const session = storage.read(sid)!;
    const later = Date.parse(session.updated_at) + 24 * 3_600_000;
    const leased = { type: "exec", command: "true", resource: { threads: 1 } } as never;

    expect(staleness(session, leased, new Set(), later, true)).toBeDefined();
    expect(stepNote(session)?.text).toContain("action chain paused at its limit before e21");
  });

  it("of skill gates stops at a gate whose own transition continues it", async () => {
    const GATES = 25;
    const { engine } = setup({
      gates: {
        initial: "g0",
        states: {
          ...Object.fromEntries(
            Array.from({ length: GATES }, (_, i) => [
              `g${i}`,
              { skills: ["x"], transitions: { next: i + 1 === GATES ? "work" : `g${i + 1}` } },
            ]),
          ),
          work: { prompt: "work", transitions: { done: "end" } },
          end: { terminal: true, outcome: "complete" },
        },
      },
    });
    const sid = (await engine.start("gates")).sessionId;

    const stopped = await engine.transition(sid, "next");
    expect(stopped.currentStateName).toBe("g21");
    expect(stopped.prompt).toContain('take "next" to continue');

    const done = await engine.transition(sid, "next");
    expect(done.currentStateName).toBe("work");
  });
});
