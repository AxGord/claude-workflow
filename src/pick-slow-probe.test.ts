// A `layout_check:` command that does not answer must not stop the dispatcher: the pick answers within its step's
// limit, keeps what it learned, and a pick the step did cut (exit 124) is tried again before a person is asked.
// The first test runs the built CLI (`build/queue-cli.js`) through the bundled pick state.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import {
  formatPickSummary,
  pickQueue,
  probeGit,
  probeLimits,
  readQueue,
  setQueueHeaderKey,
} from "./queue.js";
import { layoutLimits } from "./queue-layout.js";
import { Storage } from "./storage.js";
import { registerTools } from "./tools.js";

const templates = fileURLToPath(new URL("../templates", import.meta.url));
const dirs: string[] = [];
const pidFiles: string[] = [];
const savedLayout = { ...layoutLimits };
const savedProbes = { ...probeLimits };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.assign(layoutLimits, savedLayout);
  Object.assign(probeLimits, savedProbes);
  // a command of a pick that was killed from outside lives on in its own process group
  for (const file of pidFiles.splice(0)) {
    if (!fs.existsSync(file)) continue;
    for (const pid of fs.readFileSync(file, "utf8").split("\n").map(Number)) {
      if (pid <= 1) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already ended */
      }
    }
  }
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "ignore" },
  );
};

/**
 * `hang` never answers in time; `partial` answers its first file, then hangs; `half` also prints the start of a
 * second answer, no line end.
 */
const FAKE = `
const fs = require("node:fs");
const [mode, log, pids, base, ...files] = process.argv.slice(2);
fs.appendFileSync(pids, process.pid + "\\n");
fs.appendFileSync(log, files.join(" ") + "\\n");
if (mode !== "hang") console.log("M " + files[0] + "  layout");
if (mode === "half") process.stdout.write("M " + files[1] + "  layout");
setTimeout(() => {}, 90_000);
`;

/**
 * A repo whose `.ts` files merge by the driver `tree`; the running line A (`touches: a.ts`) whose worktree changed
 * `changed`; the pending lines B (b.ts) and D (d.ts); `layout_check:` is the fake command in `mode`.
 */
async function fixture(mode: "hang" | "partial" | "half", changed: readonly string[]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-pick-slow-probe-")));
  dirs.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "master");
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.ts merge=tree\n");
  for (const f of ["a.ts", "b.ts", "c.ts", "d.ts"]) fs.writeFileSync(path.join(repo, f), "x = 1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const wt = path.join(root, ".wt", "repo", "A");
  git(repo, "worktree", "add", "-q", wt, "-b", "eng/A", "master");
  for (const f of changed) fs.writeFileSync(path.join(wt, f), "x =\n\t1\n");

  vi.stubEnv("STATE_DIR", path.join(root, "state"));
  vi.stubEnv("WF_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("WF_DISPATCHER", "");
  const fake = path.join(root, "fake.cjs");
  const log = path.join(root, "asked.log");
  const pids = path.join(root, "pids");
  pidFiles.push(pids);
  fs.writeFileSync(fake, FAKE);

  const line = (id: string, status: string, touch: string): string =>
    `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    repo: ${repo}\n    touches: [ ${touch} ]\n    text: Do ${id}.\n`;
  const file = path.join(root, "q.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 3\noverlap: files\ntasks:\n${line("A", "running", "a.ts")}${line("B", "pending", "b.ts")}${line("D", "pending", "d.ts")}`,
  );
  const sh = (p: string): string => `'${p.replaceAll("\\", "/")}'`;
  await setQueueHeaderKey(
    file,
    "layout_check",
    `tree=${sh(process.execPath)} ${sh(fake)} ${mode} ${sh(log)} ${sh(pids)}`,
  );
  return {
    root,
    file,
    /** The file lists the command was asked about, one entry per run. */
    asked: (): string[] =>
      fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [],
    outside: (): readonly string[] => readQueue(file).lines.find(l => l.id === "A")?.outside ?? [],
  };
}

/** The bundled `batch` workflow, brought to the transition that runs its pick. */
async function atPick(root: string, queue: string, executor: Executor) {
  const storage = new Storage(path.join(root, "state"), { eventLog: false });
  const loader = new Loader(templates, path.join(root, "no-workflows"), null);
  const handlers = new Map<
    string,
    (args: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  registerTools(
    {
      registerTool: (name: string, _config: unknown, handler: never) => handlers.set(name, handler),
    } as never,
    new Engine(storage, loader, executor),
    {} as never,
    loader,
    storage,
  );
  const call = async (name: string, args: object) => {
    const result = await handlers.get(name)!(args);
    const { text } = result.content[0];
    expect(result.isError, text).toBeUndefined();
    return text;
  };
  const started = await call("start", {
    workflow: "batch",
    cwd: root,
    reply: "id",
    context: { queue_file: queue, task_workflow: "batch-task" },
  });
  const id = /SESSION: (\w+)/.exec(started)![1];
  await call("transition", { session_id: id, transition: "continue" });
  return {
    pick: () => call("transition", { session_id: id, transition: "ready" }),
    state: () => storage.read(id)!.stack[0].current_state,
  };
}

describe("a pick whose layout_check does not answer", () => {
  it("answers within the bundled pick step's limit, the file still claimed", async () => {
    const limit = (
      parse(fs.readFileSync(path.join(templates, "batch.yaml"), "utf8")) as {
        states: { pick: { timeout: number } };
      }
    ).states.pick.timeout;
    const { root, file, outside } = await fixture("hang", ["b.ts"]);
    const session = await atPick(root, file, new Executor());

    const started = Date.now();
    const reply = await session.pick();

    expect(session.state(), reply).toBe("dispatch");
    expect(Date.now() - started).toBeLessThan(limit);
    expect(outside()).toEqual(["b.ts"]);
  }, 200_000);

  it("is not run again for the same content at the next pick, which still warns", async () => {
    const { file, asked, outside } = await fixture("hang", ["b.ts"]);
    layoutLimits.timeoutMs = 1000;

    await pickQueue(file);
    const next = await pickQueue(file);

    expect(asked()).toEqual(["b.ts"]);
    expect(outside()).toEqual(["b.ts"]);
    expect(formatPickSummary(next, true)).toContain("still claimed: b.ts");
  });

  it("keeps the answers printed before it was cut, and the next pick goes on", async () => {
    const { file, asked, outside } = await fixture("partial", ["b.ts", "c.ts"]);
    layoutLimits.timeoutMs = 1000;

    await pickQueue(file);
    expect(outside()).toEqual(["c.ts"]);
    await pickQueue(file);

    expect(asked()).toEqual(["b.ts c.ts", "c.ts"]);
    expect(outside()).toEqual([]);
  });

  it("reads no line the cut left unfinished", async () => {
    const { file, outside } = await fixture("half", ["b.ts", "c.ts"]);
    layoutLimits.timeoutMs = 1000;

    await pickQueue(file);

    expect(outside()).toEqual(["c.ts"]);
  });

  it("is asked about the same content again once the cooldown is over", async () => {
    const { file, asked } = await fixture("hang", ["b.ts"]);
    layoutLimits.timeoutMs = 1000;
    layoutLimits.cooldownMs = 0;

    await pickQueue(file);
    await pickQueue(file);

    expect(asked()).toEqual(["b.ts", "b.ts"]);
  });

  it("gets no more time than the pick's probes have left", async () => {
    const { file, outside } = await fixture("hang", ["b.ts"]);
    probeLimits.budgetMs = 3000;

    const started = Date.now();
    await pickQueue(file);

    expect(Date.now() - started).toBeLessThan(layoutLimits.timeoutMs / 2);
    expect(outside()).toEqual(["b.ts"]);
  });
});

describe("a pick's git probes", () => {
  it("leave the record standing once the budget is spent, and say so", async () => {
    const { file, outside } = await fixture("hang", ["b.ts"]);
    layoutLimits.timeoutMs = 500;
    await pickQueue(file);
    probeLimits.budgetMs = 0;

    const r = await pickQueue(file);

    expect(formatPickSummary(r, false)).toMatch(
      /A's branch changes timed out in .* \(with the pick's 0 s of probes spent\)/,
    );
    expect(outside()).toEqual(["b.ts"]);
  });

  it("claim nothing by a measure that could not read the merge attributes", async () => {
    const { root, file, outside } = await fixture("hang", []);
    fs.writeFileSync(path.join(root, "repo", ".gitattributes"), "*.log merge=union\n");
    fs.writeFileSync(path.join(root, ".wt", "repo", "A", "u.log"), "entry\n");
    const git = path.join(root, "git.cjs");
    fs.writeFileSync(
      git,
      `const args = process.argv.slice(2);
if (args.includes("check-attr")) setTimeout(() => {}, 60_000);
else process.exit(require("node:child_process").spawnSync("git", args, { stdio: "inherit" }).status);
`,
    );
    const real = { ...probeGit };
    Object.assign(probeGit, { command: process.execPath, prefix: [git] });
    probeLimits.timeoutMs = 1500;
    try {
      const summary = formatPickSummary(await pickQueue(file), false);

      expect(summary).toContain("A's branch changes timed out");
      expect(outside()).toEqual([]);
    } finally {
      Object.assign(probeGit, real);
    }
  });

  it("name where the time of a slow pick went, and only of a slow one", async () => {
    const { file } = await fixture("hang", ["b.ts"]);
    layoutLimits.timeoutMs = 500;
    expect(formatPickSummary(await pickQueue(file), false)).not.toContain("slow pick");
    probeLimits.slowPickMs = 0;

    const summary = formatPickSummary(await pickQueue(file), false);

    expect(summary).toMatch(
      /slow pick, [\d.]+ s: git probes per running line: A [\d.]+ s; layout_check [\d.]+ s; queue lock, plan and write [\d.]+ s/,
    );
  });
});

describe("an exec with `retry:`", () => {
  it("runs a command its timeout cut again, at most `max` runs, and leaves no run behind", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-exec-retry-")));
    dirs.push(root);
    vi.stubEnv("WF_DISPATCHER", "");
    const workflows = path.join(root, "workflows");
    fs.mkdirSync(workflows);
    const log = path.join(root, "runs.log").replaceAll("\\", "/");
    fs.writeFileSync(
      path.join(workflows, "cut.yaml"),
      `name: cut
initial: go
states:
  go:
    prompt: go
    transitions: { run: step }
  step:
    type: exec
    command: "echo run >> '${log}'; sleep 30"
    timeout: 500
    retry: { max: 2, interval: 1 }
    on_success: end
    on_error: end
  end:
    terminal: true
    transitions: { again: go }
`,
    );
    const storage = new Storage(path.join(root, "state"), { eventLog: false });
    const loader = new Loader(workflows, path.join(root, "no-workflows"), null);
    const engine = new Engine(storage, loader, new Executor());
    const { sessionId } = await engine.start("cut", {}, root);

    await engine.transition(sessionId, "run");

    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
    const session = storage.read(sessionId)!;
    expect(session.history.at(-1)?.detail).toContain("run again 1 time(s) after a timeout");
    expect(session.running_exec).toBeUndefined();
  }, 60_000);
});

describe("a bundled pick step that ends 124", () => {
  /** Runs the pick with its first runs ending in `codes`, every later one 0 (lines admitted). */
  async function picksEnding(...codes: number[]) {
    const { root, file } = await fixture("hang", []);
    const executor = new Executor();
    const execute = executor.execute.bind(executor);
    let runs = 0;
    vi.spyOn(executor, "execute").mockImplementation(async (...args) => {
      if (!args[0].command?.includes('wf-queue" "$QUEUE" --explain')) return execute(...args);
      const code = codes[runs++] ?? 0;
      return {
        type: "exec",
        success: code === 0,
        exit_code: code,
        stdout: "",
        stderr: "",
        ...(code === 124 ? { error: "Process timed out" } : {}),
      };
    });
    const session = await atPick(root, file, executor);
    await session.pick();
    return { state: session.state(), runs };
  }

  it("is run again by the workflow: cut once, then good", async () => {
    expect(await picksEnding(124)).toEqual({ state: "dispatch", runs: 2 });
  });

  it("is handed over after two more runs: cut three times", async () => {
    expect(await picksEnding(124, 124, 124)).toEqual({ state: "pick_failed", runs: 3 });
  });

  it("is handed over at once on another exit code", async () => {
    expect(await picksEnding(2)).toEqual({ state: "pick_failed", runs: 1 });
  });
});
