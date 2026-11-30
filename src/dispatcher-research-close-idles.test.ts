import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, cleanupDir, createFixtureDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-DISPATCHER-RESEARCH-CLOSE-IDLES: a research line closes (its queue line is done, its session ended
// completed) under a dispatcher parked at `collect`. Its driver's last line is a NEEDS-PARENT the dispatcher hands
// to main without a transition, so nothing frees the slot or admits the next line until main sends `refill`
// (observed 2026-11-30: idle 22:17:41 -> 22:22:31 and 22:47:15 -> 22:59:33).

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const FIXTURE = {
  disp: {
    initial: "collect",
    states: {
      collect: {
        prompt: "collect",
        transitions: { slot_free: "pick", refill: "pick", end: "fin", admit: "dispatch" },
      },
      dispatch: { prompt: "dispatch", transitions: { dispatched: "collect" } },
      pick: { type: "exec", command: "true", on_success: "collect", on_error: "collect" },
      fin: { terminal: true, outcome: "complete" },
    },
  },
  // the research-task tail: the line is closed, `present` hands back, `presented` is a completed terminal
  research: {
    initial: "present",
    states: {
      present: { prompt: "present", transitions: { done: "presented", drop: "dropped" } },
      presented: { terminal: true, outcome: "complete" },
      dropped: { terminal: true, outcome: "fail" },
    },
  },
};

function setup() {
  const dir = createFixtureDir(FIXTURE);
  dirs.push(dir);
  const loader = new Loader(null, dir, null);
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, loader, new Executor());
  const handlers = new Map<
    string,
    (args: object) => Promise<{ content: Array<{ text: string }> }>
  >();
  const server = {
    registerTool: (name: string, _cfg: unknown, h: never) => handlers.set(name, h),
  };
  registerTools(server as never, engine, {} as never, loader, storage);
  const call = async (name: string, args: object): Promise<string> =>
    (await handlers.get(name)!(args)).content[0].text;
  const sid = (t: string): string => /SESSION: (\w+)/.exec(t)![1];
  return { storage, call, sid };
}

describe("a research close under a dispatcher", () => {
  it("leaves the dispatch session admitting the next line with no call of the parent", async () => {
    const { storage, call, sid } = setup();
    const d = sid(await call("start", { workflow: "disp", reply: "id" }));
    const r = sid(
      await call("start", {
        workflow: "research",
        reply: "id",
        parent_session_id: d,
        context: { task: "RESEARCH-A" },
      }),
    );
    await call("context_set", {
      session_id: d,
      key: "tasks",
      value: `RESEARCH-A=${r} driver=drv1`,
    });
    const picksBefore = storage.read(d)!.history.filter(h => h.to === "pick").length;

    // the research line closes: its driver's last line (NEEDS-PARENT ... the slot is free) is the dispatcher's to
    // hand up WITHOUT a transition, so no transition of D and no message of the parent follows
    await call("transition", { session_id: r, transition: "done" });
    expect(storage.read(r)!.stack).toHaveLength(0);
    expect(storage.read(d)!.context.tasks).toBe("");

    const at = storage.read(d)!;
    const picksAfter = at.history.filter(h => h.to === "pick").length;
    // the freed slot was filled by a pick: the next line is admitted
    expect(picksAfter).toBe(picksBefore + 1);
  });

  it("runs the owed pick once the last held parent answer is cleared", async () => {
    const { storage, call, sid } = setup();
    const d = sid(await call("start", { workflow: "disp", reply: "id" }));
    const start = async (task: string): Promise<string> =>
      sid(
        await call("start", {
          workflow: "research",
          reply: "id",
          parent_session_id: d,
          context: { task },
        }),
      );
    const a = await start("RESEARCH-A");
    const b = await start("RESEARCH-B");
    await call("context_set", {
      session_id: d,
      key: "tasks",
      value: `RESEARCH-A=${a} RESEARCH-B=${b}`,
    });
    await call("context_set", { session_id: b, key: "parent_answer", value: "route done" });
    const picks = (): number => storage.read(d)!.history.filter(h => h.to === "pick").length;
    const picksBefore = picks();

    await call("transition", { session_id: a, transition: "done" });

    // the pick is refused while the answer stands: the dispatcher stays at collect, the slot is owed
    expect(storage.read(d)!.context.tasks).toBe(`RESEARCH-B=${b}`);
    expect(picks()).toBe(picksBefore);
    expect(storage.read(d)!.stack[0].current_state).toBe("collect");

    await call("context_set", { session_id: b, key: "parent_answer", value: "" });
    expect(picks()).toBe(picksBefore + 1);
  });

  it("runs the owed pick when the dispatcher re-enters collect from dispatch", async () => {
    const { storage, call, sid } = setup();
    const d = sid(await call("start", { workflow: "disp", reply: "id" }));
    const r = sid(
      await call("start", {
        workflow: "research",
        reply: "id",
        parent_session_id: d,
        context: { task: "RESEARCH-A" },
      }),
    );
    await call("context_set", { session_id: d, key: "tasks", value: `RESEARCH-A=${r}` });
    await call("transition", { session_id: d, transition: "admit" });
    const picks = (): number => storage.read(d)!.history.filter(h => h.to === "pick").length;
    const picksBefore = picks();

    await call("transition", { session_id: r, transition: "done" });
    expect(picks()).toBe(picksBefore);
    expect(storage.read(d)!.stack[0].current_state).toBe("dispatch");

    await call("transition", { session_id: d, transition: "dispatched" });
    expect(picks()).toBe(picksBefore + 1);
    expect(storage.read(d)!.stack[0].current_state).toBe("collect");
  });

  it("runs no pick for a research session that ended failed", async () => {
    const { storage, call, sid } = setup();
    const d = sid(await call("start", { workflow: "disp", reply: "id" }));
    const r = sid(
      await call("start", {
        workflow: "research",
        reply: "id",
        parent_session_id: d,
        context: { task: "RESEARCH-A" },
      }),
    );
    await call("context_set", { session_id: d, key: "tasks", value: `RESEARCH-A=${r}` });
    const picksBefore = storage.read(d)!.history.filter(h => h.to === "pick").length;

    await call("transition", { session_id: r, transition: "drop" });

    expect(storage.read(d)!.context.tasks).toBe(`RESEARCH-A=${r}`);
    expect(storage.read(d)!.history.filter(h => h.to === "pick").length).toBe(picksBefore);
  });
});
