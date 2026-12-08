// ENG-CODEX-EXECUTOR-BACKEND: a model_table row may run its stage on OpenAI Codex CLI (`codex:<id>` with an
// `account` and a Claude `fallback`), only for a task that opted in (`executor: codex`); `wf-codex` runs it
// under the account's pool lock, and a usage limit falls the task back to the Claude rows with the reset
// Codex reported.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseAccountChain } from "./codex-cli.js";
import {
  codexExecArgs,
  limitResetsAt,
  mcpEnvOf,
  mcpEnvVarsOf,
  parseExecEvents,
  usageLimitMessage,
} from "./codex.js";
import { codexGateOutput, mergeOutputs, patchFiles } from "./codex-gate.js";
import { applyModelTable, modelTableErrors } from "./model-table.js";
import { ownerPid } from "./owner-pid.js";
import { Pool, type PoolState } from "./pool.js";
import { processStart } from "./process.js";
import { editQueueLine, formatTask, planPick, readQueue, setQueueHeaderKey } from "./queue.js";
import { cleanupDir, createTestEngine, isolatePoolDir } from "./test-helpers.js";
import { ModelTableObjectSchema, type ModelTable } from "./types.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));

// Use an isolated test pool.
let restorePool = (): void => {};
beforeEach(() => {
  restorePool = isolatePoolDir().restore;
});
afterEach(() => restorePool());

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});
const tmp = (tag: string): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wf-codex-${tag}-`)));
  dirs.push(d);
  return d;
};

const CODEX_ROW = {
  upto: 10,
  model: "codex:gpt-6.1-terra",
  effort: "high",
  account: "w1",
  fallback: { model: "opus", effort: "high" },
} as const;

const TABLE: ModelTable = {
  stages: {
    plan: [{ ...CODEX_ROW }],
    execute: [{ ...CODEX_ROW }],
    review: [{ upto: 10, model: "opus", effort: "high" }],
  },
};

describe("model_table Codex rows", () => {
  it("parses a Codex row and names what it lacks or a Claude row carries", () => {
    expect(ModelTableObjectSchema.parse({ stages: { plan: [CODEX_ROW] } })).toBeTruthy();
    expect(
      modelTableErrors(
        {
          stages: {
            plan: [{ upto: 10, model: "codex:x", effort: "high" }],
            fix: [{ upto: 10, model: "opus", effort: "ultra", account: "w1" }],
            execute: [
              {
                upto: 10,
                model: "codex:y",
                effort: "high",
                account: "w1",
                fallback: { model: "codex:z", effort: "high" },
              },
            ],
          },
        },
        new Set(),
      ),
    ).toEqual([
      'model_table stage "plan" row 1: a Codex row needs `account` (a name settings.json `codex.accounts` maps)',
      'model_table stage "plan" row 1: a Codex row needs `fallback: { model, effort }` (the Claude row the stage runs on without Codex)',
      'model_table stage "fix" row 1: `account`, effort `ultra` belong(s) to a Codex row (model `codex:<id>`)',
      'model_table stage "execute" row 1: a Codex row\'s `fallback` is a Claude model, not another Codex one',
    ]);
    expect(modelTableErrors(TABLE, new Set())).toEqual([]);
  });

  it("runs the fallback unless the task opted in; executor_fallback puts it back on Claude", () => {
    const set = (ctx: Record<string, unknown>, ...keys: string[]) =>
      applyModelTable(ctx, TABLE, {}, new Set(keys))!.context;
    const plain = set({ difficulty: 2 }, "difficulty");
    expect([plain.model_plan, plain.effort_plan, plain.account_plan]).toEqual([
      "opus",
      "high",
      undefined,
    ]);
    const codex = set({ ...plain, executor: "codex" }, "executor");
    expect([codex.model_plan, codex.effort_plan, codex.account_plan]).toEqual([
      "codex:gpt-6.1-terra",
      "high",
      "w1",
    ]);
    expect([codex.model, codex.account, codex.model_review]).toEqual([
      "codex:gpt-6.1-terra",
      "w1",
      "opus",
    ]);
    const r = applyModelTable(
      { ...codex, executor_fallback: "codex w1 usage limit until 2026-12-05T23:33:03.000Z" },
      TABLE,
      {},
      new Set(["executor_fallback"]),
    )!;
    expect([r.context.model_plan, r.context.account_plan, r.context.account]).toEqual([
      "opus",
      undefined,
      undefined,
    ]);
    expect(r.note).toContain("executor fallback (codex w1 usage limit until");
  });

  it.each([
    { mode: "claude", model: CODEX_ROW.fallback.model, fallback: "codex w1 usage limit" },
    { mode: "wait", model: CODEX_ROW.model, fallback: undefined },
  ])(
    "engine writes of executor and executor_fallback re-derive stage rows in $mode mode",
    async ({ mode, model, fallback }) => {
      const project = tmp("executor-policy");
      const settings = path.join(project, ".claude", "workflows");
      fs.mkdirSync(settings, { recursive: true });
      fs.writeFileSync(
        path.join(settings, "settings.json"),
        JSON.stringify({ codex: { on_failure: mode } }),
      );
      const { engine, storage } = createTestEngine({
        task: {
          initial: "work",
          model_table: TABLE,
          states: {
            work: { prompt: "{{context.model_plan}}", transitions: { done: "end" } },
            end: { terminal: true, outcome: "complete" },
          },
        },
      });
      const s = await engine.start("task", undefined, undefined, project);
      await engine.setContext(s.sessionId, "difficulty", 3);
      await engine.setContext(s.sessionId, "executor", "codex");
      expect(storage.read(s.sessionId)!.context.model_plan).toBe(CODEX_ROW.model);
      await engine.setContext(s.sessionId, "executor_fallback", "codex w1 usage limit");
      const context = storage.read(s.sessionId)!.context;
      expect(context.model_plan).toBe(model);
      expect(context.executor_fallback).toBe(fallback);
    },
  );
});

describe("owner pid", () => {
  it("WF_OWNER_PID names the Claude Code process a delegate server acts for", () => {
    expect(ownerPid({})).toBe(process.ppid);
    expect(ownerPid({ WF_OWNER_PID: "4242" })).toBe(4242);
    expect(ownerPid({ WF_OWNER_PID: "x" })).toBe(process.ppid);
    expect(mcpEnvOf({ STATE_DIR: "/s", WF_THREADS: "4", PATH: "/bin" }, 77)).toEqual({
      STATE_DIR: "/s",
      WF_OWNER_PID: "77",
    });
  });
});

describe("the launching env a worker's wf server inherits", () => {
  it("every variable by name, minus the per-agent keys, CODEX_HOME, the engine's own table and odd names", () => {
    const env = {
      ANYPARSE_HXFORMAT_FORK: "/f",
      PATH: "/bin",
      WF_THREADS: "4",
      WF_AGENT_TYPE: "worker",
      WF_OWNER_PID: "1",
      STATE_DIR: "/s",
      CODEX_HOME: "/home",
      "BASH_FUNC_x%%": "() { :; }",
    };
    expect(mcpEnvVarsOf(env, mcpEnvOf(env, 77))).toEqual(["ANYPARSE_HXFORMAT_FORK", "PATH"]);
  });
});

describe("two servers of one owner (the owner's own and wf-codex's delegate)", () => {
  const WF = {
    task: {
      initial: "a",
      states: {
        a: { prompt: "A", transitions: { go: "gate" } },
        gate: { type: "exec", command: "sleep 1", on_success: "end", on_error: "end" },
        end: { terminal: true, outcome: "complete" },
      },
    },
  };

  it("a step this server runs names it; another live server's step is never adopted, a dead one's is", async () => {
    const { engine, storage } = createTestEngine(WF);
    const mine = await engine.start("task");
    const moving = engine.transition(mine.sessionId, "go");
    let server: unknown;
    for (let i = 0; i < 100 && server === undefined; i++) {
      await new Promise(r => setTimeout(r, 10));
      const cur = storage.read(mine.sessionId);
      server = cur?.running_exec?.server ?? cur?.pending_action?.server;
    }
    expect(server).toMatchObject({ pid: process.pid });
    await moving;

    // the other server: a live process of its own, acting for the same owner
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const s = await engine.start("task");
      const cur = storage.read(s.sessionId)!;
      await storage.write(s.sessionId, {
        ...cur,
        stack: [{ ...cur.stack[0], current_state: "gate" }],
        pending_action: {
          frame: 0,
          state: "gate",
          at: new Date().toISOString(),
          server: { pid: other.pid!, start: processStart(other.pid!) },
        },
      });
      expect(storage.read(s.sessionId)!.context.claude_code_pid).toBe(ownerPid());
      expect(engine.orphanedStep(s.sessionId)).toBeUndefined();
      expect(engine.getStatus(s.sessionId).prompt).toContain(
        `running in another server of this owner (server PID ${other.pid})`,
      );
      const gone = new Promise(r => other.once("exit", r));
      other.kill("SIGKILL");
      await gone;
      expect(engine.orphanedStep(s.sessionId)).toBe("rerun");
    } finally {
      other.kill("SIGKILL");
    }
  });
});

describe("pool waiter", () => {
  it("a watcher that errors while a waiter waits closes; the waiter is still granted by its poll", async () => {
    const dir = tmp("pool");
    const pool = new Pool(dir);
    const closed = vi.fn();
    const spy = vi.spyOn(fs, "watch").mockImplementation((() => {
      const w = Object.assign(new EventEmitter(), { close: closed });
      setTimeout(() => w.emit("error", Object.assign(new Error("EMFILE"), { code: "EMFILE" })), 30);
      return w;
    }) as unknown as typeof fs.watch);
    try {
      const a = await pool.acquire({ threads: 0, locks: ["L"] });
      const b = pool.acquire({ threads: 0, locks: ["L"] }, { pollMs: 100 });
      await new Promise(r => setTimeout(r, 120));
      if (a.status === "granted") await a.lease.release();
      const got = await b;
      expect(got.status).toBe("granted");
      expect(closed).toHaveBeenCalled();
      if (got.status === "granted") await got.lease.release();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("codex exec argv and events", () => {
  it("runs workspace-write with the engine's MCP server and gate, the prompt on stdin", () => {
    const args = codexExecArgs({
      model: "codex:gpt-6-luna",
      effort: "low",
      cwd: "/w",
      addDirs: ["/g", "/p"],
      pluginRoot: "/plug",
      mcpEnv: { WF_OWNER_PID: "9" },
      mcpEnvVars: ["ANYPARSE_X", "FOO"],
      toolTimeoutSec: 7200,
    });
    expect(args.slice(0, 4)).toEqual(["exec", "--json", "-m", "gpt-6-luna"]);
    expect(args).toContain("workspace-write");
    expect(args).toContain(
      'hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command="/plug/hooks/codex-gate.sh"}]}]',
    );
    expect(args).toContain('mcp_servers.wf.env={WF_OWNER_PID="9"}');
    expect(args).toContain('mcp_servers.wf.env_vars=["ANYPARSE_X","FOO"]');
    expect(args).toContain('mcp_servers.wf.default_tools_approval_mode="approve"');
    expect(args.join(" ")).toContain("--add-dir /g --add-dir /p");
    expect(args[args.length - 1]).toBe("-");
  });

  it("reads the thread, the usage and a limit's reset from Codex's own records", () => {
    const ev = parseExecEvents(
      [
        '{"type":"thread.started","thread_id":"t1"}',
        '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":5}}',
        '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit. Try again at 9:05 PM."}}',
      ].join("\n"),
    );
    expect(ev).toEqual({
      threadId: "t1",
      usage: { input: 100, cached: 40, output: 5, reasoning: 0, total: 105 },
      failures: ["You've hit your usage limit. Try again at 9:05 PM."],
      errors: [],
    });
    expect(
      limitResetsAt({ primary: { usedPercent: 100, resetsAt: 50 }, secondary: { usedPercent: 4 } }),
    ).toBe(50);
    // the limit's words in a run that succeeded are no limit; an error event counts only beside a failed exit
    const words = parseExecEvents(
      '{"type":"error","message":"You\'ve hit your usage limit."}\n{"type":"turn.completed","usage":{}}',
    );
    expect(usageLimitMessage(words, 0)).toBeUndefined();
    expect(usageLimitMessage(words, 1)).toBe("You've hit your usage limit.");
    expect(usageLimitMessage(ev, 0)).toBe("You've hit your usage limit. Try again at 9:05 PM.");
    // nothing exhausted and no window named: no reset is guessed
    expect(limitResetsAt({ primary: { usedPercent: 99, resetsAt: 50 } })).toBeUndefined();
  });
});

describe("codex gate", () => {
  it("reads a patch's files; an ask becomes a deny; a rewrite carries an allow", () => {
    expect(
      patchFiles(
        "*** Begin Patch\n*** Add File: /a/x.md\n+hi\n+there\n*** Update File: /a/y\n@@\n-a\n+b\n*** Delete File: /a/z\n*** End Patch",
      ),
    ).toEqual([
      { path: "/a/x.md", op: "add", content: "hi\nthere" },
      { path: "/a/y", op: "edit" },
      { path: "/a/z", op: "edit" },
    ]);
    expect(
      mergeOutputs([{ permissionDecision: "ask", permissionDecisionReason: "trust" }], []),
    ).toMatchObject({ permissionDecision: "deny" });
    expect(mergeOutputs([{ updatedInput: { command: "wf-run -- x" } }], [])).toEqual({
      permissionDecision: "allow",
      permissionDecisionReason: "rewritten by a gate",
      updatedInput: { command: "wf-run -- x" },
    });
  });

  it("a Codex Bash call meets the project's pool gate: a deny refuses, a heavy command is wrapped", () => {
    const repo = tmp("gate");
    fs.mkdirSync(path.join(repo, ".git"));
    fs.mkdirSync(path.join(repo, ".claude", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".claude", "workflows", "pool-gate.yaml"),
      'rules:\n  - match: /^git\\s+stash\\b/\n    deny: "no stash"\n  - match: /^sh\\s+heavy\\.sh\\b/\n    threads: 1\n',
    );
    const call = (command: string) =>
      codexGateOutput(
        { tool_name: "Bash", tool_input: { command }, cwd: repo },
        { PATH: process.env.PATH, HOME: repo },
        () => {},
      );
    expect(call("git stash list")).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "pool-gate: no stash",
    });
    const heavy = call("sh heavy.sh") as {
      permissionDecision: string;
      updatedInput: { command: string };
    };
    expect(heavy.permissionDecision).toBe("allow");
    expect(heavy.updatedInput.command).toContain("wf-run");
    expect(call("ls")).toBeUndefined();
  });
});

describe("queue executor", () => {
  it("a line's executor, else the header's, rides on the admitted task; another value is refused", async () => {
    const d = tmp("queue");
    const file = path.join(d, "queue.yaml");
    fs.writeFileSync(
      file,
      "batch_size: 3\nreason: t\ntasks:\n" +
        "  - id: A\n    status: pending\n    difficulty: 3\n    executor: codex\n    touches: src/a\n    text: x\n" +
        "  - id: B\n    status: pending\n    difficulty: 3\n    touches: src/b\n    text: x\n",
    );
    const admitted = planPick(readQueue(file)).admitted;
    expect(admitted.map(a => [a.id, a.executor])).toEqual([
      ["A", "codex"],
      ["B", undefined],
    ]);
    expect(formatTask(admitted[0])).toMatch(/\texecutor=codex$/);
    await setQueueHeaderKey(file, "executor", "codex");
    expect(planPick(readQueue(file)).admitted.map(a => a.executor)).toEqual(["codex", "codex"]);
    await expect(setQueueHeaderKey(file, "executor", "gemini")).rejects.toThrow(
      "executor is one of claude, codex",
    );
    await expect(editQueueLine(file, "B", { executor: "gemini" })).rejects.toThrow(
      'B: executor: "gemini" is not one of claude, codex',
    );
  });
});

/** A stand-in for `codex`: records each run's span, prints the events `FAKE_MODE` asks for, writes a rollout. */
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const start = Date.now();
fs.readFileSync(0, "utf8");
const home = process.env.CODEX_HOME;
// "limit-first-run": the first run of the test (no log yet) hits the limit, the later ones do not.
// "limit-then-bare": the first hits it with usage, the later ones hit it with no usage and no rollout at all.
const first = !fs.existsSync(process.env.FAKE_LOG);
const mode = process.env.FAKE_MODE === "limit-first-run"
  ? (first ? "limit" : "ok")
  : process.env.FAKE_MODE === "limit-then-bare"
    ? (first ? "limit" : "bare")
    : process.env.FAKE_MODE || "ok";
const thread = "th-" + process.pid;
const day = path.join(home, "sessions", "2026", "12", "05");
fs.mkdirSync(day, { recursive: true });
const limits = mode === "limit"
  ? { primary: { used_percent: 100, window_minutes: 300, resets_at: 4102444800 }, secondary: { used_percent: 10, window_minutes: 10080, resets_at: 4103000000 } }
  : { primary: { used_percent: 3, window_minutes: 300, resets_at: 4102444800 } };
if (mode !== "bare") fs.writeFileSync(path.join(day, "rollout-x-" + thread + ".jsonl"), JSON.stringify({ type: "event_msg", payload: { type: "token_count",
  info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50, reasoning_output_tokens: 7, total_tokens: 1050 } },
  rate_limits: limits } }) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: thread }));
const end = () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ start, end: Date.now(), args: process.argv.slice(2) }) + "\\n");
  if (mode === "limit" || mode === "bare") {
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again at 9:05 PM." } }));
    process.exit(1);
  }
  if (mode === "words")
    console.log(JSON.stringify({ type: "error", message: "You've hit your usage limit. Reconnecting..." }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 50 } }));
  process.exit(0);
};
if (mode === "interrupt" || mode === "ignore-interrupt") {
  for (const [signal, code] of [["SIGINT", 41], ["SIGTERM", 42], ["SIGHUP", 43]]) {
    process.on(signal, () => {
      fs.writeFileSync(path.join(home, "interrupt.signal"), signal);
      if (mode === "interrupt") process.exit(code);
    });
  }
  fs.writeFileSync(path.join(home, "interrupt.ready"), "");
  setTimeout(() => process.exit(3), 5000);
} else if (["orphan", "clean-orphan", "intermediate-orphan", "failed-cleanup", "launcher-death"].includes(mode)) {
  const ready = path.join(home, mode + ".pid");
  const script = 'require("fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000);';
  const spawn = require("node:child_process").spawn;
  if (mode === "intermediate-orphan") {
    // Let the helper exit before Codex does. The detached leaf never carries the marker.
    const helper = require("node:child_process").spawnSync(process.execPath, ["-e", \`
      const leaf = require("node:child_process").spawn(process.execPath,
        ["-e", process.argv[1], process.argv[2]], { detached: true, stdio: "ignore", env: {} });
      leaf.unref();
    \`, script, ready], { timeout: 5000 });
    if (helper.status !== 0) process.exit(3);
  } else {
    const probe = spawn(process.execPath, ["-e", script, ready], {
      detached: true,
      stdio: mode === "orphan" ? ["ignore", "inherit", "inherit"] : "ignore",
      env: mode === "clean-orphan" || mode === "failed-cleanup" ? {} : process.env,
    });
    probe.unref();
  }
  const wait = setInterval(() => {
    if (fs.existsSync(ready) && mode !== "launcher-death") { clearInterval(wait); end(); }
    else if (Date.now() - start > 10000) process.exit(3);
  }, 20);
} else if (process.env.FAKE_PREVIOUS_PID) {
  try { process.kill(Number(process.env.FAKE_PREVIOUS_PID), 0); }
  catch (err) { if (err.code === "ESRCH") end(); throw err; }
  // The host may still be waiting to reap a killed orphan's exit status.
  const stat = require("node:child_process").spawnSync("ps", ["-o", "stat=", "-p", process.env.FAKE_PREVIOUS_PID], { encoding: "utf8" });
  if (stat.status === 0 && stat.stdout.trim().startsWith("Z")) end();
  console.error("account regranted with previous child alive");
  process.exit(3);
} else if (process.env.FAKE_WAIT_FOR_QUEUE && first) {
  const wait = setInterval(() => {
    const pool = JSON.parse(fs.readFileSync(path.join(process.env.WF_POOL_DIR, "pool.json")));
    if (pool.waiting.length > 0) { clearInterval(wait); end(); }
    else if (Date.now() - start > 10000) process.exit(3);
  }, 20);
} else setTimeout(end, Number(process.env.FAKE_SLEEP_MS || 0));
`;

describe("wf-codex", () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-cli-")));
  const plugin = path.join(scratch, "plugin");
  const repo = path.join(scratch, "repo");
  const home = path.join(scratch, "codex-home");
  const pool = path.join(scratch, "pool");
  const fake = path.join(scratch, "codex");
  const slowSupervisor = path.join(scratch, "slow-supervisor.cjs");
  const log = path.join(scratch, "fake.log");
  beforeAll(async () => {
    for (const d of [path.join(repo, ".git"), path.join(repo, ".claude", "workflows"), home])
      fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".claude", "workflows", "settings.json"),
      JSON.stringify({ codex: { accounts: { w1: home, w2: home } } }),
    );
    fs.writeFileSync(fake, FAKE_CODEX, { mode: 0o755 });
    fs.writeFileSync(
      slowSupervisor,
      `
      const { spawn } = require("node:child_process");
      const { Socket } = require("node:net");
      const { createInterface } = require("node:readline");
      const control = new Socket({ fd: 4, readable: true, writable: false });
      const commands = createInterface({ input: control });
      const worker = spawn(process.env.WF_CODEX_BIN, [], {
        stdio: "inherit", env: { ...process.env, FAKE_MODE: "interrupt" },
      });
      commands.on("line", signal => {
        if (worker.exitCode === null) worker.kill(signal);
        else console.log(signal);
      });
      worker.on("exit", code => {
        process.exitCode = code ?? 1;
        // Keep the measuring shell waiting while the supervisor drains descendants.
        setTimeout(() => {
          commands.close();
          control.destroy();
          console.log("cleanup complete");
        }, 1500);
      });
    `,
    );
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
    fs.symlinkSync(path.join(SRC, "../node_modules"), path.join(plugin, "node_modules"), "dir");
    for (const entry of ["codex-cli", "codex-supervisor", "pool-command", "wf-run"])
      await build({
        entryPoints: [path.join(SRC, `${entry}.ts`)],
        bundle: true,
        external: ["koffi"],
        platform: "node",
        format: "esm",
        target: "node18",
        banner: {
          js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
        },
        plugins: [
          {
            name: "native-sweep-fixture",
            setup(builder) {
              builder.onLoad({ filter: /\/codex-supervisor\.ts$/ }, ({ path: filename }) => {
                const source = fs.readFileSync(filename, "utf8");
                const sweep = "  while (!family.sweep()) {";
                if (!source.includes(sweep)) throw new Error("native sweep fixture needs updating");
                return {
                  loader: "ts",
                  contents: source.replace(
                    sweep,
                    `
                  if (process.env.FAKE_MODE === "failed-cleanup") {
                    family = { sweep() { throw new Error("fixture native sweep failure"); } };
                  }
                    // Leave the marked descendant for the pool to find after this supervisor exits.
                    if (process.env.FAKE_MODE === "launcher-death") family = { sweep: () => true };
                  ${sweep}
                `,
                  ),
                };
              });
            },
          },
        ],
        outfile: path.join(plugin, "build", `${entry}.js`),
        logLevel: "silent",
      });
  });
  afterAll(() => cleanupDir(scratch));
  afterEach(() => {
    fs.rmSync(pool, { recursive: true, force: true });
    fs.rmSync(log, { force: true });
  });

  const launch = (
    args: string[],
    env: Record<string, string>,
    spawned?: (pid: number) => void,
  ): Promise<{ code: number | null; out: string; err: string }> =>
    new Promise(resolve => {
      const child = spawn(process.execPath, args, {
        cwd: repo,
        env: {
          PATH: process.env.PATH,
          HOME: scratch,
          WF_POOL_DIR: pool,
          WF_CODEX_BIN: fake,
          FAKE_LOG: log,
          WF_OWNER_PID: "4242",
          ...env,
        },
      });
      spawned?.(child.pid!);
      let out = "";
      let err = "";
      child.stdout.on("data", (b: Buffer) => (out += b.toString()));
      child.stderr.on("data", (b: Buffer) => (err += b.toString()));
      child.on("close", code => resolve({ code, out, err }));
    });
  const run = (
    account: string,
    env: Record<string, string> = {},
    extra: string[] = [],
    spawned?: (pid: number) => void,
  ) =>
    launch(
      [
        path.join(plugin, "build", "codex-cli.js"),
        "--account",
        account,
        "--model",
        "codex:m1",
        "--effort",
        "high",
        "--prompt",
        "brief",
        ...extra,
        "--cwd",
        repo,
      ],
      env,
      spawned,
    );

  // Exercise the real measured launch and native reaper independently of the
  // account ledger, whose recovery tests require host-wide ps and boot time.
  const runSupervised = (mode: string, spawned?: (pid: number) => void) =>
    launch(
      [
        "--input-type=module",
        "-e",
        `
        import { pathToFileURL } from "node:url";
        const { runCommand } = await import(pathToFileURL(process.argv[1]));
        const { code } = await runCommand(
          process.execPath, [process.argv[2], process.env.WF_CODEX_BIN],
          { priority: 0, runTimeoutSec: 8 }, undefined, undefined, true,
          {
            env: { ...process.env, WF_CODEX_SUPERVISOR: "fixture" },
            cwd: process.cwd(), input: "brief",
            stdout: data => process.stdout.write(data), stderr: line => process.stderr.write(line),
            measuringShellPidEnv: "WF_CODEX_SUPERVISOR_PARENT",
            afterExit: async () => {},
          },
        );
        process.exitCode = code;
      `,
        path.join(plugin, "build", "pool-command.js"),
        mode === "slow-cleanup"
          ? slowSupervisor
          : path.join(plugin, "build", "codex-supervisor.js"),
      ],
      { CODEX_HOME: home, FAKE_MODE: mode },
      spawned,
    );
  const runs = (): { start: number; end: number; args: string[] }[] =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map(l => JSON.parse(l) as { start: number; end: number; args: string[] })
      : [];

  it("a run prints Codex's total tokens and passes the model, effort and owner on", async () => {
    const r = await run("w1");
    expect(r.code).toBe(0);
    expect(r.out).toBe("1050\n");
    expect(r.err).toContain("codex:m1/high@w1 exit 0; tokens total=1050");
    const args = runs()[0].args.join(" ");
    expect(args).toContain("-m m1");
    expect(args).toContain('model_reasoning_effort="high"');
    expect(args).toContain('WF_OWNER_PID="4242"');
  });

  it.each(["orphan", "clean-orphan", "intermediate-orphan"])(
    "reaps the detached %s before returning",
    async mode => {
      const file = path.join(home, mode + ".pid");
      try {
        const result =
          mode === "intermediate-orphan"
            ? await runSupervised(mode)
            : await run("w1", { FAKE_MODE: mode });
        const pid = Number(fs.readFileSync(file, "utf8"));
        expect(() => process.kill(pid, 0)).toThrowError(/ESRCH/);
        expect(result.code, result.err).toBe(0);
      } finally {
        stopProbe(file);
      }
    },
  );

  it.each([
    { signal: "SIGINT", code: 41, mode: "interrupt" },
    { signal: "SIGTERM", code: 42, mode: "interrupt" },
    { signal: "SIGHUP", code: 43, mode: "interrupt" },
    { signal: "SIGTERM", code: 42, mode: "slow-cleanup" },
    { signal: "SIGTERM", code: 137, mode: "ignore-interrupt" },
  ] as const)(
    "relays $signal to Codex and returns exit $code ($mode)",
    async ({ signal, code, mode }) => {
      const ready = path.join(home, "interrupt.ready");
      const observed = path.join(home, "interrupt.signal");
      let launcher = 0;
      const result = runSupervised(mode, pid => {
        launcher = pid;
      });
      try {
        for (let i = 0; i < 250 && !fs.existsSync(ready); i++)
          await new Promise(resolve => setTimeout(resolve, 20));
        expect(fs.existsSync(ready)).toBe(true);
        process.kill(launcher, signal);
        const done = await result;
        expect(fs.existsSync(observed), done.err).toBe(true);
        expect(fs.readFileSync(observed, "utf8")).toBe(signal);
        expect(done.code, done.err).toBe(code);
        if (mode === "slow-cleanup") expect(done.out).toContain("SIGKILL\ncleanup complete\n");
      } finally {
        await result;
        fs.rmSync(ready, { force: true });
        fs.rmSync(observed, { force: true });
      }
    },
    15000,
  );

  function stopProbe(file: string): void {
    if (!fs.existsSync(file)) return;
    const pid = Number(fs.readFileSync(file, "utf8"));
    if (pid > 1) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    fs.rmSync(file);
  }

  const leases = () =>
    (JSON.parse(fs.readFileSync(path.join(pool, "pool.json"), "utf8")) as PoolState).leases;

  it("holds the account when the native sweep fails with an unmarked child alive", async () => {
    const file = path.join(home, "failed-cleanup.pid");
    try {
      const first = await run("w1", { FAKE_MODE: "failed-cleanup" });
      expect(first.err).toContain("fixture native sweep failure");
      expect(first.err).toContain("native cleanup unconfirmed for Codex account w1; lease held");
      expect(first.code).toBe(2);
      const pid = Number(fs.readFileSync(file, "utf8"));
      expect(() => process.kill(pid, 0)).not.toThrow();
      const [held] = leases();
      expect(held).toMatchObject({ codex_cleanup_pending: true, locks: ["codex:w1"] });
      const next = await run("w1", { FAKE_PREVIOUS_PID: String(pid) }, ["--wait-timeout", "1"]);
      expect(next.code, next.err).toBe(75);
      expect(leases()).toEqual([held]);
      expect(runs()).toHaveLength(1);
    } finally {
      stopProbe(file);
    }
  }, 15000);

  it("the pool reaps a live marked child in another group after launcher death before regrant", async () => {
    const file = path.join(home, "launcher-death.pid");
    let launcher = 0;
    const first = run("w1", { FAKE_MODE: "launcher-death" }, [], pid => {
      launcher = pid;
    });
    try {
      for (let i = 0; i < 250 && !fs.existsSync(file); i++)
        await new Promise(resolve => setTimeout(resolve, 20));
      expect(fs.existsSync(file)).toBe(true);
      const [held] = leases();
      expect(held.codex_attempt).toBeTruthy();
      const pid = Number(fs.readFileSync(file, "utf8"));
      process.kill(launcher, "SIGKILL");
      expect((await first).code).toBeNull();
      await vi.waitFor(
        () => {
          const [previous] = leases();
          expect(previous?.codex_attempt).toBe(held.codex_attempt);
          expect(previous?.codex_cleanup_pending).toBeUndefined();
        },
        { timeout: 5000 },
      );
      expect(() => process.kill(-pid, 0)).not.toThrow();
      const next = await run("w1", { FAKE_PREVIOUS_PID: String(pid) }, ["--wait-timeout", "8"]);
      expect(next.code, next.err).toBe(0);
    } finally {
      stopProbe(file);
      await first;
    }
  }, 25000);

  it("--last-message hands Codex's own `-o` file on, and without it no `-o`", async () => {
    const file = path.join(scratch, "last.md");
    expect((await run("w1", {}, ["--last-message", file])).code).toBe(0);
    const args = runs()[0].args;
    expect(args[args.indexOf("-o") + 1]).toBe(file);
    fs.rmSync(log, { force: true });
    expect((await run("w1")).code).toBe(0);
    expect(runs()[0].args).not.toContain("-o");
  });

  it("a usage limit exits 76 with the reset Codex reported, and a later stage tries the account again", async () => {
    const hit = await run("w1", { FAKE_MODE: "limit" });
    expect(hit.code, hit.err).toBe(76);
    expect(hit.out.trim()).toBe(
      "codex w1 usage limit until 2100-01-01T00:00:00.000Z: You've hit your usage limit. Try again at 9:05 PM.",
    );
    const again = await run("w1");
    expect(again.code).toBe(0);
    expect(runs()).toHaveLength(2);
    // another account is not held by w1's limit
    expect((await run("w2")).code).toBe(0);
  });

  describe("an account chain", () => {
    const limitFile = (a: string): string => path.join(pool, "codex", `${a}.limit.json`);
    const resultOf = (): { account: string; accounts_limited: string[]; exit: number } =>
      JSON.parse(fs.readFileSync(path.join(scratch, "result.json"), "utf8")) as never;
    const withResult = ["--result", path.join(scratch, "result.json")];

    it("names every account of a chain by its own well-formed name, none twice", () => {
      expect(parseAccountChain("w1, w2")).toEqual(["w1", "w2"]);
      expect(() => parseAccountChain("w1,w1")).toThrow('account "w1" appears twice');
      expect(() => parseAccountChain("w1,")).toThrow(/account "" in "w1,"/);
    });

    it("a limit hit during the run moves the SAME stage to the next account, within the one call", async () => {
      const r = await run("w1,w2", { FAKE_MODE: "limit-first-run" }, withResult);
      expect([r.code, r.out]).toEqual([0, "2100\n"]);
      expect(fs.existsSync(limitFile("w1"))).toBe(false);
      expect(fs.existsSync(limitFile("w2"))).toBe(false);
      const argv = runs().map(x => x.args.join(" "));
      expect(argv).toHaveLength(2);
      expect(argv[0]).toBe(argv[1]);
      expect(resultOf()).toMatchObject({ account: "w2", exit: 0 });
      expect(resultOf().accounts_limited).toHaveLength(1);
      expect(r.err).toContain("@w1 exit 76");
      expect(r.err).toContain("@w2 exit 0");
    });

    it("an account with an old future reset file still runs first", async () => {
      fs.mkdirSync(path.dirname(limitFile("w1")), { recursive: true });
      const rec = (resets_at: string): string =>
        JSON.stringify({ account: "w1", reason: "r", resets_at, at: "2026-12-06T00:00:00.000Z" });
      fs.writeFileSync(limitFile("w1"), rec("2100-01-01T00:00:00.000Z"));
      expect((await run("w1,w2", {}, withResult)).code).toBe(0);
      expect(runs()).toHaveLength(1);
      expect(resultOf().account).toBe("w1");
    });

    it("every account limited exits 76 with each account's limit line, in chain order", async () => {
      const r = await run("w1,w2", { FAKE_MODE: "limit" }, withResult);
      expect(r.code).toBe(76);
      expect(runs()).toHaveLength(2);
      const lines = r.out.trim().split("; ");
      expect(lines[0]).toContain("codex w1 usage limit until 2100-01-01T00:00:00.000Z");
      expect(lines[1]).toContain("codex w2 usage limit until 2100-01-01T00:00:00.000Z");
      expect(resultOf()).toMatchObject({ account: "w2", exit: 76 });
      const again = await run("w1,w2");
      expect(again.code).toBe(0);
      expect(runs()).toHaveLength(3);
    });

    it("every account limited still reports the tokens an earlier attempt spent, when the last one has no usage", async () => {
      const r = await run("w1,w2", { FAKE_MODE: "limit-then-bare" }, withResult);
      expect(r.code).toBe(76);
      expect(runs()).toHaveLength(2);
      const res = JSON.parse(fs.readFileSync(path.join(scratch, "result.json"), "utf8")) as {
        account: string;
        tokens: { total: number } | null;
      };
      expect(res.account).toBe("w2");
      expect(res.tokens?.total).toBe(1050);
    });

    it("an account the settings do not map stops the call before any run, naming it", async () => {
      const r = await run("w1,nope");
      expect(r.code).toBe(2);
      expect(r.err).toContain('codex account "nope" is not in the project');
      expect(runs()).toHaveLength(0);
    });
  });

  it("the limit's words in a run Codex ended 0 are no limit: tokens, exit 0, nothing recorded", async () => {
    const r = await run("w1", { FAKE_MODE: "words" });
    expect([r.code, r.out]).toEqual([0, "1050\n"]);
    expect(fs.existsSync(path.join(pool, "codex", "w1.limit.json"))).toBe(false);
    expect((await run("w1")).code).toBe(0);
  });

  it("a queued caller tries the account after the preceding caller hits a limit", async () => {
    const env = { FAKE_MODE: "limit", FAKE_WAIT_FOR_QUEUE: "1" };
    const [a, b] = await Promise.all([
      run("w1", env, ["--wait-timeout", "8"]),
      run("w1", env, ["--wait-timeout", "8"]),
    ]);
    expect([a.code, b.code]).toEqual([76, 76]);
    expect(a.out).toBe(b.out);
    expect(runs()).toHaveLength(2);
  });

  it("one account runs one Codex worker at a time (its pool lock)", async () => {
    const env = { FAKE_SLEEP_MS: "700" };
    const [a, b] = await Promise.all([run("w1", env), run("w1", env)]);
    expect([a.code, b.code]).toEqual([0, 0]);
    const [x, y] = runs().sort((p, q) => p.start - q.start);
    expect(y.start).toBeGreaterThanOrEqual(x.end);
  });
});
