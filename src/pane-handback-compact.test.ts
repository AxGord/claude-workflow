import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import {
  HANDBACK_KINDS,
  HANDBACK_SHORT_MAX,
  handbackPrompt,
  handbacksOf,
  type Handback,
  type HandbackKind,
} from "./handback.js";
import { Loader } from "./loader.js";
import { addQueueLine, markQueue } from "./queue.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, createFixtureDir } from "./test-helpers.js";
import { registerTools } from "./tools.js";

// ENG-PANE-DRAWS-PLUGIN-HANDBACK-COMPACT: the host draws this plugin's own prompt in full and lets no
// render hook of the plugin redraw it, so the delivered text itself is one line per hand-back; the
// whole record and its `Main:` instruction are read from `status`. That the pane submits the pending
// lines as ONE prompt is pinned in hooks/plan-pane.test.tsx.

const OWNER = "main-conversation";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

const WORKFLOWS = {
  dispatcher: {
    initial: "collect",
    states: {
      collect: { prompt: "collect", transitions: { finish: "done" } },
      done: { terminal: true, outcome: "complete" },
    },
  },
  task: {
    initial: "work",
    states: {
      work: { prompt: "work", transitions: { finish: "done" } },
      done: { terminal: true, outcome: "complete" },
    },
  },
};

/** A dispatching session with one task asking its parent, and one landed line that owes `step`. */
async function setup(step: string, question: string) {
  const dir = createFixtureDir(WORKFLOWS);
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, "q"));
  const queue = path.join(dir, "q", "queue.yaml");
  fs.writeFileSync(queue, "batch_size: 3\ntasks: []\n");
  await addQueueLine(queue, {
    id: "ENG-OTHER",
    status: "pending",
    difficulty: 3,
    model: "—",
    text: "x",
    on_end_tell_parent: step,
  });
  const storage = new Storage(dir, { eventLog: false });
  const loader = new Loader(null, dir, null);
  const engine = new Engine(storage, loader, new Executor());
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
  const handlers = new Map<string, (args: object) => Promise<{ content: { text: string }[] }>>();
  const server = {
    registerTool: (name: string, _cfg: unknown, h: never) => handlers.set(name, h),
  };
  registerTools(server as never, engine, {} as never, loader, storage);
  const call = async (name: string, args: object): Promise<string> =>
    (await handlers.get(name)!(args)).content[0].text;

  const task = await engine.start("task", undefined, d, dir, undefined, { task: "ENG-DEMO" });
  await call("context_set", { session_id: task.sessionId, key: "ask_parent", value: question });
  await markQueue(queue, "ENG-OTHER", "running", undefined, { force: "test" });
  await markQueue(queue, "ENG-OTHER", "done", "landed abc1234");
  await engine.recordDueHandbacks(d);

  const records = (): Handback[] => handbacksOf(storage.read(d)!.context);
  /** The line the pane gets for the record of `kind`, through its own claim. */
  const line = async (kind: HandbackKind): Promise<string> => {
    const id = records().find(h => h.kind === kind)!.id;
    const wire = (action: string, token?: string): Promise<string> =>
      cliReport([`${action}-handback`, dir, OWNER, d, id, ...(token ? [token] : [])]);
    const token = (await wire("claim")).trim();
    const prepared = await wire("prepare", token);
    expect(prepared.startsWith("ok\n")).toBe(true);
    return prepared.slice(3);
  };
  /** The `status` call a line names, made as main would make it. */
  const followPointer = (text: string): Promise<string> => {
    const m = /status\(\{ session_id: "([^"]+)", key: "([^"]+)" \}\)/.exec(text)!;
    return call("status", { session_id: m[1], key: m[2] });
  };
  return { d, session: task.sessionId, records, line, followPointer, call };
}

const QUESTION = "review round cap reached\nthe third verdict is on file: fix it or close the line";

describe("a delivered hand-back is one short line", () => {
  it("a NEEDS-PARENT and an OWED line carry kind, task, session and reason or step", async () => {
    const { d, session, records, line, followPointer } = await setup(
      "tell the user it landed",
      QUESTION,
    );
    const needs = await line("NEEDS-PARENT");
    const owed = await line("OWED");
    const [askId, owedId] = records().map(h => h.id);
    expect(needs).toBe(
      `NEEDS-PARENT task=ENG-DEMO session=${session}: question=review round cap reached — details: status({ session_id: "${d}", key: "handback:${askId}" })`,
    );
    expect(owed).toBe(
      `OWED task=ENG-OTHER: status=done sha=abc1234: tell the user it landed — details: status({ session_id: "${d}", key: "handback:${owedId}" })`,
    );

    // everything the old prompt carried is one call away: the record whole and what main does with it
    for (const text of [needs, owed]) {
      const full = await followPointer(text);
      const record = records().find(h => text.includes(`"handback:${h.id}"`))!;
      expect(full.startsWith(`${record.text}\nMain: `)).toBe(true);
    }
    const full = await followPointer(needs);
    expect(full).toContain("the third verdict is on file: fix it or close the line");
    expect(full).toContain('key: "parent_answer"');
  });

  it("a long owed step is not quoted in part: status holds it whole", async () => {
    const step = `first ${"do this and then ".repeat(20)}tell the user`;
    const { line, followPointer } = await setup(step, "why?");
    const owed = await line("OWED");
    expect(owed).toContain(
      "OWED task=ENG-OTHER: status=done sha=abc1234: long step, read it in status",
    );
    expect(owed).not.toContain("do this");
    expect(await followPointer(owed)).toContain(step);
  });

  it("status refuses a record that is not there", async () => {
    const { d, call } = await setup("tell", "why?");
    const reply = await call("status", { session_id: d, key: "handback:OWED:NOPE" });
    expect(reply).toContain('No hand-back record "OWED:NOPE"');
  });

  it.each(HANDBACK_KINDS)("%s: any text makes one line with a cut reason", kind => {
    const text = `${kind} task=T session=s1 reason=${"x".repeat(500)}\nsecond line`;
    const line = handbackPrompt({ id: "ID-1", kind, text }, "disp");
    expect(line).not.toContain("\n");
    expect(line.startsWith(`${kind} task=T session=s1: `)).toBe(true);
    expect(line).toContain('key: "handback:ID-1"');
    expect(line.length).toBeLessThan(HANDBACK_SHORT_MAX + 160);
  });

  it("a notice that names a task session shows that session, not the dispatcher it was written on", () => {
    const line = handbackPrompt(
      {
        id: "NEEDS-PARENT:abc",
        kind: "NEEDS-PARENT",
        session: "disp",
        text: "NEEDS-PARENT task=T session=s1 reason=close refused",
      },
      "disp",
    );
    expect(line.startsWith("NEEDS-PARENT task=T session=s1: reason=close refused — ")).toBe(true);
  });
});
