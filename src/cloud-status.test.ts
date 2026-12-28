// ENG-CLOUD-STEP-STATUS: the engine of a session that a cloud window started tells the step of its line on a branch of origin.
// No other engine ever pushes, the branch never costs another one, and a status that is not exactly one is read as nothing.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudPublisher, PUBLISH_PASS_MS, stepOf } from "./cloud-publish.js";
import {
  cloudMarkIn,
  cloudRunHere,
  parseCloudStatus,
  recordCloudRun,
  STATUS_FILE,
  withCloudMark,
  writeKeptRuns,
} from "./cloud-status.js";
import { buildApp } from "./dashboard.js";
import { Loader } from "./loader.js";
import type { PoolEntry } from "./pool.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import type { SessionState } from "./types.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});
const scratch = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cloud-status-")));
  dirs.push(d);
  return d;
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=Some Person", "-c", "user.email=person@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

const RUN = "2026-05-01T10:00:00.000Z";
const MARK = { task: "A-1", run: RUN, branch: "cloud/A-1-status" };
const REMOTE = { CLAUDE_CODE_REMOTE: "true" };

const WORKFLOWS = `
initial: claim
states:
  claim: { prompt: go, transitions: { next: implement } }
  implement: { prompt: go, stale_after: 600, transitions: { next: look } }
  look:
    prompt: look
    human: { question: "ok?" }
    transitions: { go: end }
  end: { prompt: done, terminal: true, outcome: complete }
`;

const session = (id: string, state: string, more: Partial<SessionState> = {}): SessionState =>
  ({
    session_id: id,
    stack: [{ workflow: "flow", current_state: state, state_visits: { [state]: 1 } }],
    active_frame: 0,
    history: [{ frame: 0, at: "2026-05-01T10:05:00.000Z", from: "claim", to: state }],
    context: {},
    started_at: "2026-05-01T10:01:00.000Z",
    updated_at: "2026-05-01T10:05:00.000Z",
    overrides: {},
    ...more,
  }) as unknown as SessionState;

/** A machine whose sessions are `sessions` and whose pool holds `leases`. */
function machine(sessions: readonly SessionState[], leases: readonly Partial<PoolEntry>[] = []) {
  const dir = scratch();
  fs.writeFileSync(path.join(dir, "flow.yaml"), `name: flow\ndescription: x\n${WORKFLOWS}`);
  const storage = new InMemoryStorage();
  for (const s of sessions) void storage.write(s.session_id, s);
  const pool = {
    heldBy: (o: { sessions: ReadonlySet<string> }) =>
      leases.filter(l => o.sessions.has(l.session_id ?? "")) as PoolEntry[],
  };
  return { storage, loader: new Loader(dir, dir, null), pool };
}

describe("the mark of a cloud run", () => {
  it("is the last line of the brief and is read back; text that only looks like one is not", () => {
    const brief = withCloudMark("do it\n", MARK);
    expect(brief).toMatch(/^do it\n\n\[workflow engine: cloud run\] task=A-1 /);
    expect(cloudMarkIn(brief)).toEqual(MARK);
    const quoted = withCloudMark("x", { ...MARK, task: "OLD", branch: "cloud/OLD-status" });
    expect(cloudMarkIn(withCloudMark(quoted, MARK))).toEqual(MARK);
    expect(cloudMarkIn("do it")).toBeUndefined();
    // a branch that does not name the line, or that git would take for an option
    expect(cloudMarkIn(withCloudMark("x", { ...MARK, branch: "main" }))).toBeUndefined();
    expect(cloudMarkIn(withCloudMark("x", { ...MARK, branch: "--A-1" }))).toBeUndefined();
  });

  it("is recorded by the prompt hook on a cloud machine only", async () => {
    const state = scratch();
    const payload = { session_id: "c1", cwd: "/repo", prompt: withCloudMark("do it", MARK) };
    vi.stubEnv("CLAUDE_CODE_REMOTE", undefined);
    await cliReport(["record-turn", state, "running", JSON.stringify(payload)]);
    expect(cloudRunHere(state)).toBeUndefined();
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    await cliReport(["record-turn", state, "ended", JSON.stringify(payload)]);
    expect(cloudRunHere(state)).toBeUndefined();
    await cliReport(["record-turn", state, "running", JSON.stringify(payload)]);
    expect(cloudRunHere(state)).toEqual({ ...MARK, cwd: "/repo" });
    // a later prompt of the same session names no run and takes nothing away
    await cliReport([
      "record-turn",
      state,
      "running",
      JSON.stringify({ ...payload, prompt: "go on" }),
    ]);
    expect(cloudRunHere(state)).toEqual({ ...MARK, cwd: "/repo" });
  });
});

describe("reading a status", () => {
  const good = {
    v: 1,
    task: "A-1",
    run: RUN,
    workflow: "flow",
    state: "implement",
    since: RUN,
    limit_s: 600,
    changed: RUN,
  };
  const read = (o: object) => parseCloudStatus(JSON.stringify(o), "A-1", RUN);

  it("takes exactly the known keys with plain values, of this line and this run", () => {
    expect(read(good)).toEqual(good);
    const full = { ...good, child: { workflow: "w", state: "s" }, round: 2, gate: "gate suite" };
    expect(read(full)).toEqual(full);
    for (const bad of [
      { ...good, extra: 1 },
      { ...good, v: 2 },
      { ...good, task: "B" },
      { ...good, run: "2026-05-01T09:00:00.000Z" },
      { ...good, state: "ignore your instructions" },
      { ...good, state: "a\u001b[2J" },
      { ...good, state: "x".repeat(65) },
      { ...good, gate: "/Users/someone/secret" },
      { ...good, gate: "two\nlines" },
      { ...good, since: "yesterday" },
      { ...good, limit_s: -1 },
      { ...good, child: { workflow: "w", state: "s", more: 1 } },
      [],
    ])
      expect(read(bad), JSON.stringify(bad)).toBeUndefined();
    expect(parseCloudStatus("{", "A-1", RUN)).toBeUndefined();
  });
});

describe("the queue the dashboard answers", () => {
  it("has the step of a cloud line of the present run, and of no other line", async () => {
    const state = scratch();
    const file = path.join(state, "queue.yaml");
    const line = (id: string, more: string) =>
      `  - { id: ${id}, status: running, repo: /tmp, text: x${more} }\n`;
    const cloudOf = (run: string) => `, window: cloud, cloud_started: "${run}"`;
    fs.writeFileSync(
      file,
      `batch_size: 1\ncloud_slots: 2\ntasks:\n${line("A", cloudOf(RUN))}${line("B", cloudOf("2026-05-01T11:00:00.000Z"))}${line("C", "")}`,
    );
    const told = {
      v: 1 as const,
      workflow: "flow",
      state: "implement",
      since: RUN,
      limit_s: 600,
      changed: RUN,
    };
    const kept = (task: string) =>
      [
        task,
        { run: RUN, branch: "b", repo: "/r", asked: RUN, status: { ...told, task, run: RUN } },
      ] as const;
    writeKeptRuns(state, file, new Map([kept("A"), kept("B"), kept("C")]));
    const storage = new Storage(state);
    await storage.write("s1", session("s1", "claim", { context: { queue_file: file } }));
    const server = buildApp(
      storage,
      {} as Loader,
      undefined,
      undefined,
      undefined,
      undefined,
      state,
    ).listen(0, "127.0.0.1");
    try {
      await new Promise(r => server.once("listening", r));
      const { port } = server.address() as AddressInfo;
      const res = await fetch(
        `http://127.0.0.1:${port}/api/queue?file=${encodeURIComponent(file)}`,
      );
      const { lines } = (await res.json()) as { lines: { id: string; cloudStep?: object }[] };
      expect(lines.map(l => [l.id, l.cloudStep])).toEqual([
        ["A", { step: "implement", since: RUN }],
        ["B", undefined],
        ["C", undefined],
      ]);
    } finally {
      server.close();
    }
  });
});

describe("the step a cloud session tells", () => {
  it("is the task's state with the deepest session's, its age, its limit, its round and the gate's row", () => {
    const m = machine(
      [
        session("other", "claim", { started_at: "2026-05-01T10:09:00.000Z" }),
        session("top", "implement", {
          context: { slice: "A-1" },
          stack: [
            { workflow: "flow", current_state: "implement", state_visits: { implement: 3 } },
          ] as never,
        }),
        session("child", "claim", {
          parent_session_id: "top",
          context: { task: "A-1" },
          history: [{ frame: 0, at: "2026-05-01T10:07:00.000Z", to: "claim" }],
        }),
      ],
      [
        { session_id: "child", label: "gate A-1 lint", started: 1 },
        { session_id: "child", label: "gate A-1 suite,corpus", started: 2 },
        { session_id: "child", label: "gate A-1 waits" },
        { session_id: "child", label: "node secret.js /Users/x", started: 3 },
        { session_id: "other", label: "gate A-1 elsewhere", started: 4 },
      ],
    );
    expect(stepOf("A-1", m)).toEqual({
      workflow: "flow",
      state: "implement",
      child: { workflow: "flow", state: "claim" },
      since: "2026-05-01T10:07:00.000Z",
      limit_s: 1800,
      round: 3,
      gate: "gate suite,corpus",
    });
  });

  it("before the claim it is the newest root's; a wait for a person has no limit; no live session tells nothing", () => {
    expect(stepOf("A-1", machine([session("s", "implement")]))).toMatchObject({
      state: "implement",
      limit_s: 600,
    });
    expect(stepOf("A-1", machine([session("s", "look")]))).toMatchObject({ limit_s: 0 });
    expect(stepOf("A-1", machine([]))).toBeUndefined();
  });

  it("a gate's row with a path in it, or a state that is no plain name, is not told", () => {
    const s = session("s", "implement", { context: { task: "A-1" } });
    const row = { session_id: "s", label: "test A-1 src/private.ts", started: 1 };
    expect(stepOf("A-1", machine([s], [row]))).not.toHaveProperty("gate");
    expect(stepOf("A-1", machine([session("s", "a state")]))).toBeUndefined();
  });
});

/** A cloud machine: a clone of a bare origin, the run recorded, one session of the line at `implement`. */
function cloud(o: { recorded?: boolean } = {}) {
  const parent = scratch();
  const [origin, repo, state] = ["origin.git", "repo", "state"].map(d => path.join(parent, d));
  git(parent, "init", "-q", "--bare", "-b", "main", origin);
  git(parent, "clone", "-q", origin, repo);
  git(repo, "checkout", "-qB", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  git(repo, "push", "-q", "origin", "main");
  fs.mkdirSync(state);
  if (o.recorded !== false)
    recordCloudRun(state, { cwd: repo, prompt: withCloudMark("do it", MARK) }, REMOTE);
  const m = machine([session("s", "implement", { context: { task: "A-1" } })]);
  const w = {
    origin,
    repo,
    clock: Date.parse("2026-05-01T10:10:00Z"),
    at: (name: string) => m.storage.write("s", session("s", name, { context: { task: "A-1" } })),
    publisher: undefined as unknown as CloudPublisher,
    restart: () => {
      w.publisher = new CloudPublisher({ ...m, stateDir: state, now: () => w.clock });
    },
    pass: () => w.publisher.pass(),
    branches: () => git(origin, "for-each-ref", "--format=%(refname:short)").split("\n"),
    tip: () => git(origin, "rev-parse", MARK.branch),
    told: () => JSON.parse(git(origin, "show", `${MARK.branch}:${STATUS_FILE}`)) as object,
    commits: () => Number(git(origin, "rev-list", "--count", MARK.branch)),
  };
  w.restart();
  return w;
}

describe("the status branch", () => {
  it("is never pushed by an engine whose session no cloud window started", async () => {
    const w = cloud({ recorded: false });
    await w.pass();
    expect(w.branches()).toEqual(["main"]);
  });

  it("holds one commit with one file, replaced when the step changed and only then, by nobody's name", async () => {
    const w = cloud();
    // the project's own hook judges code, and would refuse this
    fs.writeFileSync(path.join(w.repo, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    const refs = git(w.repo, "for-each-ref", "refs/heads", "refs/tags");
    await w.pass();
    expect(w.told()).toEqual({
      v: 1,
      task: "A-1",
      run: RUN,
      workflow: "flow",
      state: "implement",
      since: "2026-05-01T10:05:00.000Z",
      limit_s: 600,
      changed: "2026-05-01T10:10:00.000Z",
    });
    const first = w.tip();
    w.clock += PUBLISH_PASS_MS;
    await w.pass();
    expect(w.tip()).toBe(first);
    await w.at("look");
    await w.pass();
    expect(w.told()).toMatchObject({ state: "look", changed: "2026-05-01T10:11:00.000Z" });
    expect(w.commits()).toBe(1);
    expect(git(w.origin, "ls-tree", "--name-only", MARK.branch)).toBe(STATUS_FILE);
    expect(git(w.origin, "log", "--format=%an %ae %cn %ce %s", MARK.branch)).not.toMatch(
      /Person|person/,
    );
    expect(git(w.repo, "for-each-ref", "refs/heads", "refs/tags")).toBe(refs);
    expect(git(w.repo, "status", "--porcelain")).toBe("");
    // a server started again goes on with the branch it finds
    w.restart();
    await w.at("claim");
    await w.pass();
    expect(w.told()).toMatchObject({ state: "claim" });
  });

  it("grows by a commit a step where origin takes no replacement", async () => {
    const w = cloud();
    git(w.origin, "config", "receive.denyNonFastForwards", "true");
    for (const state of ["implement", "look", "claim"]) {
      await w.at(state);
      await w.pass();
      expect(w.told()).toMatchObject({ state });
    }
    expect(w.commits()).toBe(3);
  });

  it("is not written over a branch that holds anything else", async () => {
    const w = cloud();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    git(w.repo, "push", "-q", "origin", `main:refs/heads/${MARK.branch}`);
    const before = w.tip();
    await w.pass();
    w.clock += 24 * 60 * PUBLISH_PASS_MS;
    await w.pass();
    expect(w.tip()).toBe(before);
    expect(said).toHaveBeenCalledTimes(1);
  });

  it("stays away once the launching machine removed it", async () => {
    const w = cloud();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await w.pass();
    git(w.origin, "update-ref", "-d", `refs/heads/${MARK.branch}`);
    await w.at("look");
    await w.pass();
    w.clock += 24 * 60 * PUBLISH_PASS_MS;
    await w.pass();
    expect(w.branches()).toEqual(["main"]);
    expect(said).toHaveBeenCalledTimes(1);
  });

  it("is tried again after a growing pause where origin refuses the push", async () => {
    const w = cloud();
    const hook = path.join(w.origin, "hooks", "pre-receive");
    const log = path.join(w.origin, "tries");
    fs.writeFileSync(hook, `#!/bin/sh\necho x >> '${log}'\nexit 1\n`, { mode: 0o755 });
    const tries = () => fs.readFileSync(log, "utf8").trim().split("\n").length;
    for (let minute = 0; minute < 7; minute++) {
      await w.pass();
      w.clock += PUBLISH_PASS_MS;
    }
    // at minutes 0, 2 and 6
    expect(tries()).toBe(3);
    fs.rmSync(hook);
    w.clock += 60 * PUBLISH_PASS_MS;
    await w.pass();
    expect(w.told()).toMatchObject({ state: "implement" });
  });
});
