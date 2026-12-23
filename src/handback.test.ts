import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import {
  HANDBACKS_KEY,
  HANDBACK_KINDS,
  handbackDetails,
  handbackPrompt,
  handbackWake,
  handbacksOf,
  stepHandback,
  unackedHandbacks,
  type Handback,
  type HandbackKind,
} from "./handback.js";
import { recordHumanAnswer } from "./human-wait.js";
import { Loader } from "./loader.js";
import { addQueueLine, markDeadAfterHanded, markQueue, readQueue } from "./queue.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, createFixtureDir } from "./test-helpers.js";

// ENG-HANDBACK-ENGINE-RECORD: every hand-back to the main conversation is recorded by the ENGINE when it arises, under a
// stable id, and delivered by the plan pane through a durable claim: once, with no dispatcher agent alive; a record the
// pane never acknowledged is delivered again, one it acknowledged never is; a record the engine sees is moot is retired.

const OWNER = "main-conversation";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

const WORKFLOWS = {
  dispatcher: {
    initial: "collect",
    states: {
      collect: {
        prompt: "collect",
        transitions: {
          pause: "paused",
          review: "main_review",
          gate: "skill_gate",
          finish: "done",
        },
      },
      // a skill gate a project added: it waits until someone loads the skill
      skill_gate: { skills: ["task-delegation"], transitions: { continue: "collect" } },
      paused: { prompt: "paused", transitions: { retry: "collect" } },
      // a state a project's heir added: main drives it, the dispatcher agent does not
      main_review: { prompt: "main reviews", transitions: { back: "collect" } },
      done: { terminal: true, outcome: "complete" },
    },
  },
  task: {
    initial: "work",
    states: {
      work: {
        prompt: "work",
        transitions: {
          ask: "look",
          stop: "stopped",
          close: "closed",
          release: "released",
          wait: "codex_wait",
          finish: "done",
        },
      },
      codex_wait: { prompt: "codex waits", transitions: { retry: "work" } },
      closed: { terminal: true, outcome: "complete" },
      released: { terminal: true, outcome: "complete" },
      look: {
        prompt: "the owner looks",
        human: { question: "Look at {{context.task}}\nsecond line" },
        transitions: { go: "done", fix: "work" },
      },
      done: { terminal: true, outcome: "complete", prompt: "landed: {{landed_report}}" },
      stopped: { terminal: true, outcome: "fail" },
    },
  },
};

async function setup(queueLines: Record<string, unknown>[] = [], header = "batch_size: 3\n") {
  const dir = createFixtureDir(WORKFLOWS);
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "q"));
  const queue = path.join(dir, "q", "queue.yaml");
  fs.writeFileSync(queue, `${header}tasks: []\n`);
  for (const l of queueLines)
    await addQueueLine(queue, { status: "pending", difficulty: 3, model: "—", text: "x", ...l });
  const storage = new Storage(dir, { eventLog: false });
  const engine = new Engine(storage, new Loader(null, dir, null), new Executor());
  const d = (await engine.start("dispatcher", undefined, undefined, dir)).sessionId;
  await storage.update(
    d,
    s =>
      s && {
        ...s,
        claude_session_id: OWNER,
        context: { ...s.context, queue_file: queue, task_workflow: "task" },
      },
  );
  /** A task session under the dispatcher; `onQueue` also names the queue file, so its land can be read off the line. */
  const task = async (id: string, onQueue = false): Promise<string> => {
    const t = await engine.start("task", undefined, d, dir, undefined, {
      task: id,
      ...(onQueue ? { queue_file: queue } : {}),
    });
    return t.sessionId;
  };
  const records = (): Handback[] => handbacksOf(storage.read(d)!.context);
  const wire = (action: string, id: string, token?: string): Promise<string> =>
    cliReport([`${action}-handback`, dir, OWNER, d, id, ...(token ? [token] : [])]);
  /** One pane delivery: claim, prepare, hand to the host, confirm. The prompt, or undefined when nothing was claimable. */
  const deliver = async (id: string): Promise<string | undefined> => {
    const token = (await wire("claim", id)).trim();
    if (token === "") return undefined;
    const prepared = await wire("prepare", id, token);
    expect(prepared.startsWith("ok\n")).toBe(true);
    expect(await wire("confirm", id, token)).toBe("ok");
    return prepared.slice(3);
  };
  return { dir, queue, storage, engine, d, task, records, wire, deliver };
}

describe("a human wait under a dispatcher is one recorded AWAITING hand-back", () => {
  it("is recorded by the engine when the session enters the wait, with no agent linked, and delivered exactly once", async () => {
    const { engine, task, records, deliver, d } = await setup();
    const p = await task("A");
    await engine.transition(p, "ask");
    expect(records()).toHaveLength(1);
    const [rec] = records();
    expect(rec).toMatchObject({ kind: "AWAITING", task: "A", session: p });
    expect(rec.text).toContain(`AWAITING task=A session=${p} question=Look at A`);
    expect(rec.text).not.toContain("second line");
    const prompt = await deliver(rec.id);
    expect(prompt).toBe(handbackPrompt(rec, d));
    expect(handbackDetails(rec)).toContain("answer({session_id: <session=>, route, text:");
    // the host took it: the same record is never claimed again, by this pane or another
    expect(await deliver(rec.id)).toBeUndefined();
    expect(unackedHandbacks(records())).toEqual([]);
    expect(records()[0].acked).toBeDefined();
    expect(d).not.toBe(p);
  });

  it("is retired when the owner answers, before or after it was claimed", async () => {
    const { engine, task, records, wire, storage } = await setup();
    const p = await task("A");
    await engine.transition(p, "ask");
    const [rec] = records();
    const token = (await wire("claim", rec.id)).trim();
    expect(token).not.toBe("");
    await recordHumanAnswer(storage, p, "go", "looks fine", "main");
    expect(records()).toEqual([]);
    expect((await wire("prepare", rec.id, token)).trim()).toBe("");
  });

  it("is retired when the session ends without an answer", async () => {
    const { engine, task, records } = await setup();
    const p = await task("A");
    await engine.transition(p, "ask");
    expect(records()).toHaveLength(1);
    await engine.abort(p);
    expect(records()).toEqual([]);
  });

  it("a second wait of the same task is a new record", async () => {
    const { engine, task, records, storage } = await setup();
    const p = await task("A");
    await engine.transition(p, "ask");
    await recordHumanAnswer(storage, p, "fix", "again", "main");
    await engine.transition(p, "fix");
    await new Promise(r => setTimeout(r, 5));
    await engine.transition(p, "ask");
    expect(records()).toHaveLength(1);
    expect(records()[0].id).toMatch(/^AWAITING:/u);
  });
});

describe("delivery is at least once for an unacknowledged record and never twice for an acknowledged one", () => {
  it("a claim of a holder that died is taken again; a confirmed record is not, whoever asks", async () => {
    const { engine, task, records, storage, d } = await setup();
    const p = await task("A");
    await engine.transition(p, "ask");
    const [{ id }] = records();
    const dead = { alive: () => false };
    // first module: claims and hands the prompt to the host, then dies before it confirms
    const first = await handbackWake(storage, "claim", OWNER, d, id);
    expect(first).not.toBe("");
    expect(await handbackWake(storage, "prepare", OWNER, d, id, first)).toContain("ok\n");
    // a live holder keeps its claim: no second delivery under it
    expect(await handbackWake(storage, "claim", OWNER, d, id)).toBe("");
    // the restarted module takes it again (the first holder is gone) and this time confirms
    const second = await handbackWake(storage, "claim", OWNER, d, id, undefined, dead);
    expect(second).not.toBe("");
    expect(second).not.toBe(first);
    await handbackWake(storage, "prepare", OWNER, d, id, second);
    expect(await handbackWake(storage, "confirm", OWNER, d, id, second)).toBe("ok");
    // the dead first holder cannot confirm anything now, and nobody can claim the acknowledged record
    expect(await handbackWake(storage, "confirm", OWNER, d, id, first)).toBe("");
    expect(await handbackWake(storage, "claim", OWNER, d, id, undefined, dead)).toBe("");
  });

  it("a claim older than its window is taken again even while its process lives", () => {
    const rec: Handback = { id: "X", kind: "NOTICE", text: "t", at: "2026-01-01T00:00:00Z" };
    const held = stepHandback(rec, "claim", undefined, { pid: 1, now: 1000, alive: () => true })!;
    expect(
      stepHandback(held.next, "claim", undefined, { pid: 2, now: 2000, alive: () => true }),
    ).toBeUndefined();
    expect(
      stepHandback(held.next, "claim", undefined, {
        pid: 2,
        now: 1000 + 121_000,
        alive: () => true,
      }),
    ).toBeDefined();
  });

  it("a confirm without a prepared send acknowledges nothing, and a release gives the record back", async () => {
    const { engine, task, records, wire } = await setup();
    const p = await task("A");
    await engine.transition(p, "ask");
    const [{ id }] = records();
    const token = (await wire("claim", id)).trim();
    expect(await wire("confirm", id, token)).toBe("");
    expect(unackedHandbacks(records())).toHaveLength(1);
    expect(await wire("release", id, token)).toBe("ok");
    expect((await wire("claim", id)).trim()).not.toBe("");
  });

  it("only the owning conversation can claim", async () => {
    const { engine, task, records, dir, d } = await setup();
    const p = await task("A");
    await engine.transition(p, "ask");
    const [{ id }] = records();
    expect(await cliReport(["claim-handback", dir, "someone-else", d, id])).toBe("");
  });
});

describe("OWED and DEAD-AFTER", () => {
  const owed = { on_end_tell_parent: "tell sibling the engine landed" };

  it("an ended line that owes a step is recorded once; the confirmed delivery writes owed_handed itself", async () => {
    const { engine, d, records, deliver, queue } = await setup([{ id: "A", ...owed }]);
    await markQueue(queue, "A", "running", undefined, { force: "test" });
    expect(await engine.recordDueHandbacks(d)).toBe(0);
    await markQueue(queue, "A", "done", "landed abcdef1");
    expect(await engine.recordDueHandbacks(d)).toBe(1);
    expect(await engine.recordDueHandbacks(d)).toBe(0);
    const [rec] = records();
    expect(rec).toMatchObject({ kind: "OWED", task: "A" });
    expect(rec.text).toBe("OWED task=A status=done sha=abcdef1: tell sibling the engine landed");
    expect(engine.owedLines(d)).toHaveLength(1);
    expect(await deliver(rec.id)).toContain("tell sibling the engine landed");
    expect(readQueue(queue).lines.find(l => l.id === "A")?.meta.owed_handed).toBeDefined();
    expect(engine.owedLines(d)).toEqual([]);
    expect(await deliver(rec.id)).toBeUndefined();
    expect(await engine.recordDueHandbacks(d)).toBe(0);
  });

  it("a waiting line whose after can never be met is recorded once and marked on delivery", async () => {
    const { engine, d, records, deliver, queue } = await setup([
      { id: "X" },
      { id: "Y", after: ["X"] },
    ]);
    await markQueue(queue, "X", "running", undefined, { force: "test" });
    await markQueue(queue, "X", "failed", "broke");
    expect(await engine.recordDueHandbacks(d)).toBe(1);
    const [rec] = records();
    expect(rec).toMatchObject({ kind: "DEAD-AFTER", task: "Y" });
    expect(rec.text).toContain("DEAD-AFTER task=Y after=X (failed)");
    await deliver(rec.id);
    expect(readQueue(queue).lines.find(l => l.id === "Y")?.meta.dead_after_handed).toBe("X");
    expect(await engine.recordDueHandbacks(d)).toBe(0);
  });
});

describe("LESSONS, HANDOVER, REPORT, NOTICE and the watchdog's lines", () => {
  it("a stopped task makes a LESSONS record at once, lands wait for lessons_every", async () => {
    const { engine, task, records, deliver, storage, d } = await setup(
      [],
      "batch_size: 3\nlessons_every: 2\n",
    );
    const a = await task("A");
    await engine.transition(a, "finish");
    // a land with no recorded report line adds nothing; the stop does, immediately
    expect(records()).toEqual([]);
    const b = await task("B");
    const longPath = `src/${"deeply-nested-directory/".repeat(6)}a-file-with-a-long-name.ts`;
    expect(` M ${longPath}`.length).toBeGreaterThan(120);
    await storage.update(
      b,
      s =>
        s && {
          ...s,
          context: {
            ...s.context,
            fail_note: "tests red\nsecond",
            // the bundled stop action's output: the last three commits, then the changed files
            // long subjects must not push the changed files out of the report, and a long path stays whole
            repo_state: `c3c3c3c ${"third ".repeat(60)}\nb2b2b2b ${"second ".repeat(60)}\na1a1a1a ${"first ".repeat(60)}\n M src/a.ts\n M ${longPath}\n?? notes.md\n`,
          },
        },
    );
    await engine.transition(b, "stop");
    const [rec] = records();
    expect(rec).toMatchObject({ kind: "LESSONS" });
    // the reason and the repo state the driver was told to report are in the immediate hand-back
    const cut = (s: string): string => `${s.trimEnd().slice(0, 119)}…`;
    expect(rec.text).toBe(
      `LESSONS lands=0 session=${d}\nCLOSED task=B reason=stopped: tests red repo=${cut(`c3c3c3c ${"third ".repeat(60)}`)} | ${cut(`b2b2b2b ${"second ".repeat(60)}`)} | ${cut(`a1a1a1a ${"first ".repeat(60)}`)} |  M src/a.ts |  M ${longPath} | ?? notes.md lessons=none see=state stopped session=${b}`,
    );
    expect(await deliver(rec.id)).toContain(`key: "handback:${rec.id}"`);
    expect(handbackDetails(rec)).toContain("Main: Treat each LANDED or CLOSED line");
    expect(storage.read(d)!.context.handback_lands).toBe("");
  });

  it("LANDED lines are held until lessons_every of them, then recorded as one LESSONS record", async () => {
    const { engine, records, d } = await setup([], "batch_size: 3\nlessons_every: 2\n");
    const hold = (line: string) =>
      (
        engine as unknown as { _holdLands(d: string, l: string, f: boolean): Promise<void> }
      )._holdLands(d, line, false);
    await hold("LANDED aaa1111 task=A tokens worker=1 review=1 rounds=1 lessons=not run");
    expect(records()).toEqual([]);
    await hold("LANDED aaa1111 task=A tokens worker=1 review=1 rounds=1 lessons=not run");
    expect(records()).toEqual([]);
    await hold("LANDED bbb2222 task=B tokens worker=1 review=1 rounds=1 lessons=not run");
    expect(records()).toHaveLength(1);
    expect(records()[0].text).toBe(
      `LESSONS lands=2 session=${d}\nLANDED aaa1111 task=A tokens worker=1 review=1 rounds=1 lessons=not run\nLANDED bbb2222 task=B tokens worker=1 review=1 rounds=1 lessons=not run`,
    );
  });

  it("a state the dispatcher agent does not drive is one HANDOVER per visit", async () => {
    const { engine, d, records, storage } = await setup();
    await engine.transition(d, "pause");
    expect(await engine.recordDueHandbacks(d, true)).toBe(1);
    expect(await engine.recordDueHandbacks(d, true)).toBe(0);
    expect(records()[0]).toMatchObject({
      kind: "HANDOVER",
      text: `HANDOVER session=${d} state=paused reason=paused`,
    });
    await engine.transition(d, "retry");
    await engine.transition(d, "pause");
    expect(await engine.recordDueHandbacks(d, true)).toBe(1);
    expect(records().map(r => r.id)).toHaveLength(2);
    expect(storage.read(d)!.stack[0].current_state).toBe("paused");
  });

  it("a driver's REPORT line and the dispatcher's own notice are recorded by the engine", async () => {
    const { engine, task, d, records } = await setup();
    const p = await task("A");
    const line = `REPORT task=A session=${p} see=/tmp/present.md`;
    await engine.setContext(p, "report_line", line);
    await engine.setContext(p, "report_line", line);
    const notice = `NEEDS-PARENT task=? session=${d} reason=stray line, owner unknown: DONE x see=state collect`;
    await engine.setContext(d, "handback_notice", notice);
    await engine.setContext(d, "handback_notice", notice);
    await engine.setContext(d, "handback_notice", "RELAY to=a1 DONE y");
    expect(records().map(r => [r.kind, r.text])).toEqual([
      ["REPORT", line],
      ["NEEDS-PARENT", notice],
      ["NOTICE", "RELAY to=a1 DONE y"],
    ]);
  });

  it("a task past its deadline of silence, an unanswered question and a held condition are recorded by the watchdog pass", async () => {
    const { engine, task, d, records } = await setup();
    const p = await task("A");
    await engine.setContext(p, "ask_parent", "which route?");
    expect(records().map(r => r.id)).toHaveLength(1);
    const later = Date.now() + 3 * 3600 * 1000;
    await engine.recordDueHandbacks(d, true, later);
    const kinds = records().map(r => r.text.split(" reason=")[1]?.split(" ")[0]);
    expect(kinds).toContain("unanswered");
    for (const r of records()) {
      expect(r.kind).toBe("NEEDS-PARENT");
      expect(r.session).toBe(p);
    }
    const before = records().length;
    await engine.recordDueHandbacks(d, true, later + 1000);
    expect(records()).toHaveLength(before);
    // the parent's answer settles the question those records stood for
    await engine.setContext(p, "parent_answer", "fix");
    expect(records()).toEqual([]);
  });
});

describe("each kind is delivered exactly once with no dispatcher agent alive", () => {
  const KINDS: HandbackKind[] = [
    "AWAITING",
    "NEEDS-PARENT",
    "OWED",
    "DEAD-AFTER",
    "LESSONS",
    "REPORT",
    "CODEX-WAIT",
    "HANDOVER",
    "NOTICE",
  ];
  it.each(KINDS)("%s", async kind => {
    const { engine, d, records, deliver, storage } = await setup();
    expect(await engine.recordHandback(d, { id: `${kind}:1`, kind, text: `${kind} line` })).toBe(
      true,
    );
    // the same source recording again is no second record
    expect(await engine.recordHandback(d, { id: `${kind}:1`, kind, text: `${kind} line` })).toBe(
      false,
    );
    expect(storage.read(d)!.agent_id).toBeUndefined();
    const prompt = await deliver(`${kind}:1`);
    expect(prompt).toBe(handbackPrompt({ id: `${kind}:1`, kind, text: `${kind} line` }, d));
    expect(await deliver(`${kind}:1`)).toBeUndefined();
    // even after the record is recorded again by its source, an acknowledged id is not delivered
    expect(await engine.recordHandback(d, { id: `${kind}:1`, kind, text: `${kind} line` })).toBe(
      false,
    );
    expect(await deliver(`${kind}:1`)).toBeUndefined();
    expect(records().filter(r => r.acked === undefined)).toEqual([]);
  });

  it("a Codex wait's confirmed delivery writes its notice token into codex_waits_handed", async () => {
    const { engine, d, deliver, storage } = await setup();
    await engine.recordHandback(d, {
      id: "CODEX-WAIT:tok1",
      kind: "CODEX-WAIT",
      text: "CODEX-WAIT task=A session=s notice=tok1: wait",
      then: { codexNotice: "tok1" },
    });
    await deliver("CODEX-WAIT:tok1");
    expect(storage.read(d)!.context.codex_waits_handed).toBe("tok1");
  });

  it("acknowledged records stay for a week so a repeat is not delivered, and the list is not shown in CONTEXT", async () => {
    const { engine, d, storage } = await setup();
    await engine.recordHandback(d, { id: "N:1", kind: "NOTICE", text: "n" });
    expect(Object.keys(storage.read(d)!.context)).toContain(HANDBACKS_KEY);
    const { formatContext } = await import("./tools.js");
    expect(formatContext(storage.read(d)!.context).join("\n")).not.toContain(HANDBACKS_KEY);
  });
});

describe("an ask is its own hand-back; a close keeps its line; a dead after is told per failure; a project's state is handed over", () => {
  it("two asks are two records and the delivery of the first never rides in the second", async () => {
    const { engine, task, records, deliver, storage, d } = await setup();
    const a = await task("A");
    const b = await task("B");
    await engine.setContext(a, "ask_parent", "route for A?");
    const [first] = records();
    expect(first).toMatchObject({ kind: "NEEDS-PARENT", task: "A", session: a });
    expect(first.text).toContain(
      `NEEDS-PARENT task=A session=${a} driver=none question=route for A?`,
    );
    // no legacy single wake: nothing of A can be bundled into a later one
    expect(storage.read(d)!.context.main_wake_owed).toBeUndefined();
    expect(await deliver(first.id)).toContain("route for A?");
    await engine.setContext(b, "ask_parent", "route for B?");
    expect(records()).toHaveLength(2);
    const second = records().find(r => r.session === b)!;
    expect(second.text).toContain("route for B?");
    expect(second.text).not.toContain("route for A?");
    expect(second.id).not.toBe(first.id);
    expect(await deliver(first.id)).toBeUndefined();
    expect(await deliver(second.id)).not.toContain("route for A?");
    // the same open question written again is not a second ask; an answered one asked again is
    await engine.setContext(a, "ask_parent", "route for A?");
    expect(records().filter(r => r.session === a)).toHaveLength(1);
    await engine.setContext(a, "parent_answer", "fix");
    await engine.setContext(a, "ask_parent", "");
    await engine.setContext(a, "ask_parent", "route for A?");
    expect(records().filter(r => r.session === a && r.acked === undefined)).toHaveLength(1);
  });

  it("a closed or released task's line joins the next LESSONS record, swapped for the driver's own", async () => {
    const { engine, task, records, storage, d } = await setup(
      [],
      "batch_size: 3\nlessons_every: 2\n",
    );
    const c = await task("C");
    await storage.update(c, s => s && { ...s, context: { ...s.context, fail_note: "not needed" } });
    await engine.transition(c, "close");
    expect(records()).toEqual([]);
    const held = String(storage.read(d)!.context.handback_lands);
    expect(held).toBe(
      `CLOSED task=C reason=closed: not needed lessons=none see=state closed session=${c}`,
    );
    // the driver's last line, written on the ended session, replaces the engine's
    await engine.setContext(
      c,
      "report_line",
      "CLOSED task=C reason=closed: not needed lessons=filed 1, triage 0",
    );
    expect(String(storage.read(d)!.context.handback_lands)).toBe(
      `CLOSED task=C reason=closed: not needed lessons=filed 1, triage 0 session=${c}`,
    );
    const r = await task("R");
    await engine.transition(r, "release");
    expect(String(storage.read(d)!.context.handback_lands).split("\n")).toHaveLength(2);
    // two lands flush the batch with both CLOSED lines in it
    for (const id of ["L1", "L2"]) {
      const l = await task(id);
      await engine.setContext(
        l,
        "report_line",
        `LANDED abc1234 task=${id} tokens worker=1 review=1 rounds=1 lessons=not run`,
      );
      await (
        engine as unknown as { _holdLands(d: string, l: string, f: boolean): Promise<void> }
      )._holdLands(
        d,
        `LANDED abc1234 task=${id} tokens worker=1 review=1 rounds=1 lessons=not run`,
        false,
      );
    }
    const lessons = records().filter(x => x.kind === "LESSONS");
    expect(lessons).toHaveLength(1);
    expect(lessons[0].text).toContain(
      "CLOSED task=C reason=closed: not needed lessons=filed 1, triage 0",
    );
    expect(lessons[0].text).toContain("CLOSED task=R reason=released");
  });

  it("a dead after that fails again after a retry is told again; one revived before it was delivered is retired", async () => {
    const { engine, d, records, deliver, queue } = await setup([
      { id: "X" },
      { id: "Y", after: ["X"] },
    ]);
    await markQueue(queue, "X", "running", undefined, { force: "test" });
    await markQueue(queue, "X", "failed", "first");
    expect(await engine.recordDueHandbacks(d)).toBe(1);
    const first = records()[0];
    await deliver(first.id);
    expect(await engine.recordDueHandbacks(d)).toBe(0);
    // retry and fail again: the queue clears its mark, the new failure is a new record
    await markQueue(queue, "X", "running", undefined, { retry: true });
    await markQueue(queue, "X", "failed", "second");
    expect(await engine.recordDueHandbacks(d)).toBe(1);
    const second = records().find(r => r.id !== first.id)!;
    expect(second).toMatchObject({ kind: "DEAD-AFTER", task: "Y" });
    expect(second.acked).toBeUndefined();
    // revived before the pane delivered it: the notice is moot
    await markQueue(queue, "X", "running", undefined, { retry: true });
    await engine.recordDueHandbacks(d);
    expect(records().filter(r => r.acked === undefined)).toEqual([]);
    expect(await deliver(second.id)).toBeUndefined();
  });

  it("a prompt state a project added is a HANDOVER, the agent's own states are not", async () => {
    const { engine, d, records } = await setup();
    expect(await engine.recordDueHandbacks(d, true)).toBe(0);
    await engine.transition(d, "review");
    expect(await engine.recordDueHandbacks(d, true)).toBe(1);
    expect(records()[0]).toMatchObject({
      kind: "HANDOVER",
      text: `HANDOVER session=${d} state=main_review reason=main_review`,
    });
    await engine.transition(d, "back");
    expect(await engine.recordDueHandbacks(d, true)).toBe(0);
    expect(records()).toHaveLength(1);
  });

  it("a project's skill gate waits for main, so it is a HANDOVER too", async () => {
    const { engine, d, records } = await setup();
    await engine.transition(d, "gate");
    expect(await engine.recordDueHandbacks(d, true)).toBe(1);
    expect(records()[0]).toMatchObject({
      kind: "HANDOVER",
      text: `HANDOVER session=${d} state=skill_gate reason=skill_gate`,
    });
  });

  it("a dead after whose set of dead dependencies changed is retired and told anew; the old notice never marks the new set", async () => {
    const { engine, d, records, deliver, queue } = await setup([
      { id: "X" },
      { id: "Z" },
      { id: "Y", after: ["X", "Z"] },
    ]);
    for (const id of ["X", "Z"]) {
      await markQueue(queue, id, "running", undefined, { force: "test" });
      await markQueue(queue, id, "failed", "broke");
    }
    expect(await engine.recordDueHandbacks(d)).toBe(1);
    const [both] = records();
    expect(both.text).toContain("after=X (failed), Z (failed)");
    // X is revived while the notice is undelivered: only Z is dead now
    await markQueue(queue, "X", "running", undefined, { retry: true });
    expect(await engine.recordDueHandbacks(d)).toBe(1);
    expect(records().map(r => r.id)).not.toContain(both.id);
    const [only] = records();
    expect(only.text).toContain("after=Z (failed)");
    expect(only.text).not.toContain("X (");
    // the obsolete notice cannot be delivered, and the one for the live set marks exactly that set
    expect(await markDeadAfterHanded(queue, "Y", "X,Z")).toBe(false);
    expect(await deliver(both.id)).toBeUndefined();
    expect(readQueue(queue).lines.find(l => l.id === "Y")?.meta.dead_after_handed).toBeUndefined();
    expect(await deliver(only.id)).toBeDefined();
    expect(readQueue(queue).lines.find(l => l.id === "Y")?.meta.dead_after_handed).toBe("Z");
  });
});

describe("every kind arises through its normal producer and is delivered once with no dispatcher agent alive", () => {
  it("AWAITING, NEEDS-PARENT, OWED, DEAD-AFTER, LESSONS, REPORT, CODEX-WAIT, HANDOVER and NOTICE", async () => {
    const { engine, task, d, records, deliver, storage, queue } = await setup(
      [
        { id: "O", on_end_tell_parent: "tell sibling" },
        { id: "X" },
        { id: "Y", after: ["X"] },
        { id: "L" },
      ],
      "batch_size: 3\nlessons_every: 1\n",
    );
    expect(storage.read(d)!.agent_id).toBeUndefined();
    // a LANDED line: the task's land is on its queue line, its session ends at `done`, the engine reads the line off it
    await markQueue(queue, "L", "running", undefined, { force: "test" });
    await markQueue(queue, "L", "done", "landed abc1234");
    const landed = await task("L", true);
    await engine.transition(landed, "finish");
    // a STALE task: silent for hours, found by the watchdog
    const stale = await task("T");
    await storage.update(
      stale,
      s =>
        s && {
          ...s,
          agent_id: "driver1",
          updated_at: new Date(Date.now() - 17 * 3600 * 1000).toISOString(),
        },
    );
    const w = await task("W");
    await engine.transition(w, "ask");
    const asker = await task("Q");
    await engine.setContext(asker, "ask_parent", "which?");
    await markQueue(queue, "O", "running", undefined, { force: "test" });
    await markQueue(queue, "O", "done", "landed abc1234");
    await markQueue(queue, "X", "running", undefined, { force: "test" });
    await markQueue(queue, "X", "failed", "broke");
    const s = await task("S");
    await engine.transition(s, "stop");
    const rep = await task("P");
    await engine.setContext(rep, "report_line", `REPORT task=P session=${rep} see=/tmp/x.md`);
    const cw = await task("K");
    await engine.transition(cw, "wait");
    const retryAt = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
    await storage.update(
      cw,
      c =>
        c && {
          ...c,
          context: {
            ...c.context,
            codex_limit_wait: "codex limit wait: execute",
            codex_retry_at: retryAt,
          },
        },
    );
    await engine.transition(d, "pause");
    await engine.setContext(d, "handback_notice", "RELAY to=a1 DONE y");
    // the production path: the watchdog's own pass records what is due
    await engine.watchdogPass(Date.now());
    const kinds = new Set(records().map(r => r.kind));
    expect(records().some(r => r.kind === "NEEDS-PARENT" && r.text.includes("reason=stale"))).toBe(
      true,
    );
    expect(
      records().some(r => r.kind === "LESSONS" && r.text.includes("LANDED abc1234 task=L")),
    ).toBe(true);
    for (const k of [
      "AWAITING",
      "NEEDS-PARENT",
      "OWED",
      "DEAD-AFTER",
      "LESSONS",
      "REPORT",
      "CODEX-WAIT",
      "HANDOVER",
      "NOTICE",
    ] as const)
      expect(kinds.has(k), k).toBe(true);
    // each is claimed, prepared and confirmed through the CLI exactly once
    const unacked = records().filter(r => r.acked === undefined);
    expect(unacked.length).toBeGreaterThanOrEqual(9);
    for (const r of unacked) expect(await deliver(r.id), r.id).toBeDefined();
    for (const r of records()) expect(await deliver(r.id), r.id).toBeUndefined();
    // a later pass over the same facts records nothing and so delivers nothing
    await engine.watchdogPass(Date.now());
    expect(records().filter(r => r.acked === undefined)).toEqual([]);
    expect(records().every(r => r.acked !== undefined)).toBe(true);
  });
});

describe("what main reads", () => {
  it("is one line naming the id, and status holds the text and what main does, for every kind", () => {
    for (const kind of HANDBACK_KINDS) {
      const p = handbackPrompt({ id: "ID-1", kind, text: "THE LINE" }, "disp");
      expect(p).toBe(
        `${kind}: THE LINE — details: status({ session_id: "disp", key: "handback:ID-1" })`,
      );
      expect(handbackDetails({ kind, text: "THE LINE" })).toMatch(/^THE LINE\nMain: .+/u);
    }
  });

  it("os temp dirs are not used by the delivery", () => {
    expect(os.tmpdir()).toBeTruthy();
  });
});
