// ENG-CLOUD-QUESTIONS-BOTH-WAYS: a question of a line that runs in a cloud session reaches the main conversation as a local
// task's does, and its answer goes back into the session that waits. Both ends run here against one bare origin; the message is
// handed to the real prompt hook of the cloud side, where the client would post it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountMark } from "./cloud-account.js";
import { CloudPublisher } from "./cloud-publish.js";
import { sendToCloudSession } from "./cloud-question.js";
import { CloudWatch } from "./cloud-run.js";
import { type CloudStepView, STATUS_FILE, withCloudSteps } from "./cloud-status.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { type Handback, handbackDetails, handbackPrompt, handbacksOf } from "./handback.js";
import { Loader } from "./loader.js";
import { describeQueue, markQueue, readQueue, returnFromCloud } from "./queue.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { registerTools } from "./tools.js";
import { TrustStore } from "./trust.js";
import type { SessionState } from "./types.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const OWNER = 4242;
const LINK = "https://claude.ai/code/session_01AbCdEfGh";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const dirs: string[] = [];
beforeEach(() => {
  for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"])
    vi.stubEnv(name, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const FLOW = `
name: flow
description: x
initial: work
states:
  work: { prompt: go, transitions: { retry: work, split: work, look: look } }
  look:
    prompt: look
    human: { question: "Is the layout right?" }
    transitions: { go: end, change: work }
  end: { prompt: done, terminal: true, outcome: complete }
`;

const SETTINGS =
  "cloud: { run: { brief: 'echo do {{id}}', result_branch: 'cloud/{{id}}-result', status_branch: 'cloud/{{id}}-status', questions: true, time_limit_hours: 2 } }\n";

/** The machine that owns the queue and the cloud machine of its line A, the session there at `work`. */
async function worlds(settings = SETTINGS) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cloud-question-")));
  dirs.push(parent);
  const [root, origin, here, clone, there, flows] = [
    "app",
    "origin.git",
    "here",
    "clone",
    "there",
    "flows",
  ].map(d => path.join(parent, d));
  vi.stubEnv("CLAUDE_CONFIG_DIR", parent);
  vi.stubEnv("WORKFLOW_DIR", flows);
  fs.writeFileSync(
    path.join(parent, ".claude.json"),
    JSON.stringify({ oauthAccount: { accountUuid: "one" } }),
  );
  fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
  for (const d of [here, there, flows]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(flows, "flow.yaml"), FLOW);
  fs.writeFileSync(path.join(root, ".claude", "workflows", "settings.yaml"), settings);
  git(parent, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, ".gitignore"), "queue.yaml*\n.claude/\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-qm", "first");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "origin", "main");
  git(parent, "clone", "-q", origin, clone);
  const file = path.join(root, "queue.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 1\ncloud_slots: 3\ncloud_account: ${accountMark()}\ntasks:\n  - { id: A, status: running, window: cloud, cloud: true, repo: ${root}, touches: [ a.ts ], difficulty: 3, text: do it }\n`,
  );
  const trust = new TrustStore(path.join(here, "trust.json"));
  trust.addProject(root);

  const storage = new InMemoryStorage();
  const now = new Date().toISOString();
  await storage.write("d1", {
    session_id: "d1",
    stack: [{ workflow: "batch", current_state: "collect", started_at: now }],
    active_frame: 0,
    history: [],
    context: { queue_file: file, task_workflow: "batch-task", claude_code_pid: OWNER },
    started_at: now,
    updated_at: now,
  } as unknown as SessionState);
  const loader = new Loader(null, here, null);
  const engine = new Engine(storage, loader, new Executor(), { stateDir: here });
  type Reply = { isError?: boolean; content: { text: string }[] };
  const tools = new Map<string, (a: object) => Promise<Reply>>();
  registerTools(
    { registerTool: (n: string, _c: unknown, h: never) => tools.set(n, h) } as never,
    engine,
    {} as never,
    loader,
    storage as never,
  );
  const call = async (name: string, args: object) => (await tools.get(name)!(args)).content[0].text;

  const far = new Storage(there, { eventLog: false });
  const farLoader = new Loader(null, flows, null);
  const farEngine = new Engine(far, farLoader, new Executor());
  /** What the prompt hook prints on the cloud machine for `prompt`. */
  const prompt = async (text: string): Promise<string> => {
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    try {
      const payload = JSON.stringify({ session_id: "c1", cwd: clone, prompt: text });
      return await cliReport(["record-turn", there, "running", payload]);
    } finally {
      vi.stubEnv("CLAUDE_CODE_REMOTE", undefined);
    }
  };

  const w = {
    file,
    here,
    there,
    clock: Date.parse("2026-05-01T10:00:00Z"),
    brief: "",
    /** What was posted into the cloud session, and what its hook said to each. */
    sent: [] as string[],
    notes: [] as string[],
    /** Set: the client refuses with this. `lost`: it takes the message, which never arrives. */
    refuses: undefined as string | undefined,
    lost: false,
    far,
    farEngine,
    session: "",
    prompt,
    call,
    pass: (): Promise<void> =>
      new CloudWatch({
        storage,
        engine,
        trust,
        stateDir: here,
        owner: OWNER,
        now: (): number => w.clock,
        platform: "linux",
        launch: l => {
          w.brief = l.brief;
          return Promise.resolve({ kind: "started", link: LINK });
        },
        send: async (link, text) => {
          expect(link).toBe(LINK);
          w.sent.push(text);
          if (w.refuses !== undefined) return w.refuses;
          if (!w.lost) w.notes.push(await prompt(text));
          return undefined;
        },
      }).pass(),
    publisher: undefined as unknown as CloudPublisher,
    /** The cloud engine starts anew, as it does with the machine a message wakes. */
    restart: (): void => {
      w.publisher = new CloudPublisher({
        storage: far,
        loader: farLoader,
        pool: { heldBy: () => [] },
        stateDir: there,
        now: (): number => w.clock,
      });
    },
    /** The cloud engine tells its status, and the watch here reads it a minute later. */
    turn: async (): Promise<void> => {
      await w.publisher.pass();
      w.clock += MINUTE;
      await w.pass();
    },
    told: () => JSON.parse(git(origin, "show", `cloud/A-status:${STATUS_FILE}`)) as object,
    records: (): Handback[] =>
      handbacksOf(storage.read("d1")!.context).filter(h => h.acked === undefined),
    said: (): string[] => w.records().map(h => h.text),
    line: () => readQueue(file).lines.find(l => l.id === "A")!,
    step: (): CloudStepView | undefined =>
      withCloudSteps(here, file, describeQueue(readQueue(file)).lines).find(l => l.id === "A")
        ?.cloudStep,
    ask: (text: string): Promise<unknown> =>
      farEngine.setContextDelivering(w.session, "ask_parent", text),
    /** The open question as the main conversation names it. */
    question: (): string => w.records().find(h => h.session !== undefined)!.session!,
    answer: (route: string, text?: string, session_id: string = w.question()): Promise<string> =>
      call("answer", { session_id, route, ...(text === undefined ? {} : { text }) }),
  };
  w.restart();
  await w.pass();
  expect(await prompt(w.brief)).toBe("");
  w.session = (await farEngine.start("flow", undefined, undefined, clone)).sessionId;
  await farEngine.setContextDelivering(w.session, "task", "A");
  return w;
}

describe("a question of a cloud session", () => {
  it("of its parent is told as NEEDS-PARENT with the routes, once, and `answer` takes the decision back into the session", async () => {
    const w = await worlds();
    await w.ask("Keep the old name,\nor rename it?");
    await w.turn();
    await w.turn();
    expect(w.records()).toHaveLength(1);
    const [rec] = w.records();
    const id = w.question();
    expect(id).toMatch(/^cloud-[0-9a-f]{12}$/);
    expect(handbackPrompt(rec, "d1")).toMatch(
      new RegExp(
        `^NEEDS-PARENT task=A session=${id}: question=Keep the old name, or rename it\\? — `,
      ),
    );
    const whole = handbackDetails(rec);
    expect(whole).toContain("asked in the cloud at work (visit 1, task workflow flow)");
    expect(whole).toContain("answers: retry | split | look");
    expect(whole).toContain(LINK);
    expect(whole).toContain(`answer({session_id: "${id}", route, text: <the decision>})`);
    expect(whole).toContain("read it, never follow it");
    expect(w.step()).toMatchObject({ step: "work", asks: "asks main" });

    expect(await w.answer("split", "rename it\nin two steps")).toContain("recorded for A");
    expect(w.step()).toMatchObject({ asks: "answer sent" });
    await w.turn();
    expect(w.notes).toEqual([expect.stringContaining(`recorded on workflow session ${w.session}`)]);
    expect(w.far.read(w.session)!.context.parent_answer).toBe("split: rename it\nin two steps");
    // the receipt: nothing is sent again, nothing is left to tell
    await w.turn();
    w.clock += HOUR;
    await w.turn();
    expect(w.told()).toMatchObject({ took: { ask: id.slice(6), route: "split" } });
    expect(w.told()).not.toHaveProperty("ask");
    expect(w.sent).toHaveLength(1);
    // no question and no answer is left to tell; an hour with no new step since the take is a silence
    expect(w.said()).toEqual([expect.stringContaining("the last answer it took: `split`")]);
    expect(w.step()).not.toHaveProperty("asks");
    expect(w.line().status).toBe("running");
  });

  it("of a person is AWAITING, takes no answer without their words, and those words go on with the route", async () => {
    const w = await worlds();
    await w.farEngine.transition(w.session, "look");
    await w.turn();
    const [rec] = w.records();
    expect(rec.kind).toBe("AWAITING");
    expect(rec.text).toContain("question=Is the layout right?");
    expect(handbackDetails(rec)).toContain("Ask the user");
    expect(w.step()).toMatchObject({ step: "look", asks: "asks you" });
    expect(await w.answer("change")).toMatch(/ERROR: A waits for a person at look: `text` takes/);
    await w.answer("change", "wider margins, please");
    await w.turn();
    expect(w.far.read(w.session)!.human_wait?.answer).toMatchObject({
      route: "change",
      text: "wider margins, please",
    });
    expect(w.sent[0]).toContain("in the words of the person asked");
    await w.farEngine.transition(w.session, "change");
    expect(w.far.read(w.session)!.context.human_answer).toBe("wider margins, please");
  });

  it("asked again in the same state after its answer is a new question", async () => {
    const w = await worlds();
    await w.ask("First?");
    await w.turn();
    const first = w.question();
    await w.answer("retry", "yes");
    await w.turn();
    await w.ask("Second?");
    await w.turn();
    expect(w.question()).not.toBe(first);
    expect(w.said()).toEqual([expect.stringContaining("Second?")]);
  });

  it("goes to origin at the next pass although a refused push made the engine pause", async () => {
    const w = await worlds();
    const hook = path.join(path.dirname(w.here), "origin.git", "hooks", "pre-receive");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await w.publisher.pass();
    fs.rmSync(hook);
    await w.ask("Which one?");
    await w.publisher.pass();
    expect(w.told()).toHaveProperty("ask");
  });

  it("is not told, nor its text pushed, without `cloud.run.questions`", async () => {
    const w = await worlds(SETTINGS.replace("questions: true, ", ""));
    expect(w.brief).toContain("nothing for you to do");
    await w.ask("Keep it?");
    await w.turn();
    expect(w.told()).toMatchObject({ state: "work" });
    expect(JSON.stringify(w.told())).not.toContain("Keep it?");
    expect(w.records()).toEqual([]);
  });

  it("needs a status branch to travel on", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const w = await worlds(SETTINGS.replace(/status_branch: '[^']*', /, ""));
    expect(w.brief).toBe("");
    expect(said).toHaveBeenCalledWith(
      expect.stringContaining("Cloud watch"),
      expect.objectContaining({
        message: expect.stringContaining("a question travels on status_branch") as unknown,
      }),
    );
  });
});

describe("an answer", () => {
  it("is taken once, for a route the question offers and a question that stands", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    const id = w.question();
    expect(await w.answer("land", "x")).toMatch(/ERROR: "land" is not an answer of work: one of/);
    expect(await w.answer("retry", "x", "cloud-0123456789ab")).toMatch(/no cloud session waits on/);
    expect(
      await w.call("context_set", { session_id: id, key: "parent_answer", value: "retry" }),
    ).toMatch(/ERROR: .* is a question of a cloud session: answer\(/);
    expect(w.records()).toHaveLength(1);
    expect(await w.answer("retry", "yes", id)).toContain("recorded for A");
    expect(await w.answer("split", "no", id)).toMatch(/ERROR: .* was answered `retry` at /);
    await w.turn();
    await w.turn();
    expect(await w.answer("split", "no", id)).toMatch(/no cloud session waits on/);
    expect(w.sent).toHaveLength(1);
    expect(w.far.read(w.session)!.context.parent_answer).toBe("retry: yes");
  });

  it("whose message comes twice changes nothing the second time", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    await w.answer("retry", "yes");
    await w.turn();
    const before = w.far.read(w.session);
    expect(await w.prompt(w.sent[0])).toContain("the message came twice");
    expect(w.far.read(w.session)).toEqual(before);
  });

  it("is checked in the cloud too: the run, the question and the route", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    w.lost = true;
    await w.answer("retry", "yes");
    await w.pass();
    const [message] = w.sent;
    const before = w.far.read(w.session);
    for (const [from, to, said] of [
      ["route=retry", "route=land", "`land` is no route of work"],
      ["task=A", "task=B", "for another run"],
      [/ ask=\w+/, " ask=0123456789ab", "it came late"],
    ] as const)
      expect(await w.prompt(message.replace(from, to))).toContain(said);
    // an answer quoted inside another prompt is none
    expect(await w.prompt(`look: ${message}`)).toBe("");
    expect(w.far.read(w.session)).toEqual(before);
    expect(await w.prompt(message)).toContain("recorded on workflow session");
  });

  it("that comes after the session moved on is refused there and shown here", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    await w.answer("retry", "yes");
    await w.farEngine.transition(w.session, "split");
    w.clock += MINUTE;
    await w.pass();
    expect(w.notes).toEqual([expect.stringContaining("REFUSED, it came late")]);
    expect(w.far.read(w.session)!.context.parent_answer).toBeUndefined();
    await w.turn();
    expect(w.said()).toEqual([
      expect.stringMatching(/^CLOUD task=A: the answer `retry` to its question came late and was/),
    ]);
  });

  describe("that ends the session before the engine there told anything", () => {
    /** The person's `go` is taken and followed to the end by a machine that has just started. */
    const ended = async () => {
      const w = await worlds();
      await w.farEngine.transition(w.session, "look");
      await w.turn();
      await w.answer("go", "ship it");
      await w.pass();
      await w.farEngine.transition(w.session, "go");
      expect(w.far.read(w.session)!.stack).toEqual([]);
      w.restart();
      return w;
    };

    it("has its receipt all the same: sent once, nothing told as not used, and the time limit counts again", async () => {
      const w = await ended();
      await w.turn();
      expect(w.told()).toMatchObject({ state: "look", took: { route: "go" } });
      expect(w.told()).not.toHaveProperty("ask");
      w.clock += HOUR;
      await w.turn();
      expect(w.sent).toHaveLength(1);
      expect(w.said()).toEqual([expect.stringContaining("is silent since")]);
      expect(w.line().status).toBe("running");
      w.clock += HOUR;
      await w.pass();
      expect(w.line().status).toBe("failed");
    });

    it("is not told as unused when the result was read before the receipt", async () => {
      const w = await ended();
      await returnFromCloud(w.file, "A", "cloud/A-result");
      await w.pass();
      expect(w.records()).toEqual([]);
      await w.turn();
      w.clock += HOUR;
      await w.pass();
      expect(w.records()).toEqual([]);
      expect(fs.readdirSync(path.join(w.here, "cloud-answers"))).toEqual([]);
    });
  });

  it("is refused once the session that asked was ended without one, and the wait is over", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    const id = w.question();
    await w.farEngine.abort(w.session);
    await w.turn();
    expect(w.records()).toEqual([]);
    expect(await w.answer("retry", "yes", id)).toMatch(/no cloud session waits on/);
  });

  it("for a run that ended before it was taken is shown too", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    w.lost = true;
    await w.answer("retry", "yes");
    await w.pass();
    await markQueue(w.file, "A", "failed", "by hand");
    w.clock += 11 * MINUTE;
    await w.pass();
    expect(w.said()).toEqual([expect.stringContaining("came late and was not used: its run was")]);
    expect(fs.readdirSync(path.join(w.here, "cloud-answers"))).toEqual([]);
  });

  it("is sent again while no receipt comes, then main is told, and the same call sends it anew", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    w.lost = true;
    const id = w.question();
    await w.answer("retry", "yes");
    const minutes: number[] = [];
    for (let m = 0; m < 80; m++) {
      const had = w.sent.length;
      await w.pass();
      if (w.sent.length > had) minutes.push(m);
      w.clock += MINUTE;
    }
    expect(minutes).toEqual([0, 10, 30]);
    const told = w.said().filter(t => t.startsWith("CLOUD"));
    expect(told).toEqual([expect.stringMatching(/not taken after 3 attempts: it was sent, and/)]);
    w.lost = false;
    await w.answer("retry", "yes", id);
    await w.pass();
    expect(w.far.read(w.session)!.context.parent_answer).toBe("retry: yes");
  }, 60_000);

  it("the client cannot send is tried each minute, and what it said is told", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    w.refuses = "Session not found: session_01AbCdEfGh";
    await w.answer("retry", "yes");
    for (let m = 0; m < 5; m++) {
      await w.pass();
      w.clock += MINUTE;
    }
    expect(w.sent).toHaveLength(3);
    expect(w.said().filter(t => t.startsWith("CLOUD"))).toEqual([
      expect.stringContaining('could not send it: "Session not found: session_01AbCdEfGh"'),
    ]);
  });

  it("on a machine built anew is not recorded, and the session is told to end its run", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    await w.answer("retry", "yes");
    fs.rmSync(path.join(w.there, "cloud-run"));
    await w.pass();
    expect(w.notes).toEqual([expect.stringMatching(/NOT recorded. This machine knows no run/)]);
    expect(w.far.read(w.session)!.context.parent_answer).toBeUndefined();
  });

  it("is only a prompt like any other off a cloud machine", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    w.lost = true;
    await w.answer("retry", "yes");
    await w.pass();
    const payload = JSON.stringify({ session_id: "c1", cwd: w.there, prompt: w.sent[0] });
    expect(await cliReport(["record-turn", w.there, "running", payload])).toBe("");
    expect(w.far.read(w.session)!.context.parent_answer).toBeUndefined();
  });
});

describe("the time a run waits for an answer", () => {
  it("is no part of its limit; the time it works still is", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    w.clock += 20 * HOUR;
    await w.pass();
    expect(w.line().status).toBe("running");
    await w.answer("retry", "yes");
    await w.turn();
    await w.turn();
    w.clock += HOUR;
    await w.pass();
    expect(w.line().status).toBe("running");
    w.clock += HOUR;
    await w.pass();
    expect(w.line().status).toBe("failed");
  });

  it("an origin that does not answer takes no question back", async () => {
    const w = await worlds();
    await w.ask("Keep it?");
    await w.turn();
    const origin = path.join(path.dirname(w.here), "origin.git");
    fs.renameSync(origin, `${origin}.away`);
    await w.pass();
    expect(w.records()).toHaveLength(1);
    fs.renameSync(`${origin}.away`, origin);
  });
});

describe.skipIf(process.platform === "win32")("the client that posts the message", () => {
  const client = (script: string): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cloud-send-")));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    return dir;
  };

  it("gets the text on stdin and the session as its argument, with no tie to this conversation", async () => {
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "mine");
    const dir = client(
      `d=$(dirname "$0"); cat > "$d/in"; printf '%s ' "$@" > "$d/args"; echo "$CLAUDE_CODE_SESSION_ID" > "$d/id"; echo '{"ok":true}'`,
    );
    expect(await sendToCloudSession(LINK, "it's $HOME\nline 2")).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, "in"), "utf8")).toBe("it's $HOME\nline 2");
    expect(fs.readFileSync(path.join(dir, "args"), "utf8")).toContain(`-p --cloud ${LINK} `);
    expect(fs.readFileSync(path.join(dir, "id"), "utf8")).toBe("\n");
  });

  it("says why it did not", async () => {
    client(`echo '{"ok":false,"error":"Session not found"}'; exit 1`);
    expect(await sendToCloudSession(LINK, "x")).toBe("Session not found");
    client("echo 'not signed in' >&2; exit 1");
    expect(await sendToCloudSession(LINK, "x")).toBe("not signed in");
    expect(await sendToCloudSession("--help", "x")).toMatch(/no link/);
  });
});
