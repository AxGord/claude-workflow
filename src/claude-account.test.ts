// ENG-STAGE-ON-SECOND-CLAUDE-ACCOUNT: a Claude model_table row that names an `account` runs its stage as a headless
// `claude -p` of that account (`claude.accounts` of the settings), through the launcher of the Codex stages. A
// stand-in `claude` answers here: no network, no account.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_DENIED_EXIT,
  CLAUDE_PREAMBLE,
  claudeArgs,
  claudeConfigDir,
  claudeEnv,
  readClaudeStream,
} from "./claude-cli.js";
import { parseCodexArgs } from "./codex-cli.js";
import type { CodexRunSpec } from "./codex.js";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import {
  applyModelTable,
  claudeAccountsLine,
  codexPathErrors,
  codexStagesLine,
  recordStagesUsed,
} from "./model-table.js";
import { Pool, type PoolState } from "./pool.js";
import { projectClaudeAccounts, projectModelTable } from "./project-settings.js";
import { pickQueue } from "./queue.js";
import {
  InMemoryStorage,
  cleanupDir,
  createTestEngine,
  isolatePoolDir,
  removeTempPlugin,
  tempPlugin,
  until,
} from "./test-helpers.js";
import { ModelTableObjectSchema, type StateDefinition } from "./types.js";

vi.mock("claude-code", () => ({ atom: () => ({}), read: () => ({}), update: () => ({}) }));

const ROOT = path.join(import.meta.dirname, "..");

let restorePool = (): void => undefined;
beforeEach(() => {
  restorePool = isolatePoolDir().restore;
});
afterEach(() => restorePool());

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});
afterAll(removeTempPlugin);

function tmp(tag: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wf-claude-${tag}-`)));
  dirs.push(dir);
  return dir;
}

const ROW = { model: "opus", effort: "high", account: "second" };
const SOURCE = {
  stages: { execute: { "1-5": ROW, "6-10": "fable high" }, review: { "1-10": "sonnet high" } },
};
const TABLE = ModelTableObjectSchema.parse(SOURCE);
const DIFFICULTY = new Set(["difficulty"]);

describe("a Claude row with an account", () => {
  it("writes claude:<model> and the account; a row with none stays as it was", () => {
    const r = applyModelTable({ difficulty: 4 }, TABLE, {}, DIFFICULTY)!.context;
    expect(r).toMatchObject({
      model: "claude:opus",
      effort: "high",
      account: "second",
      accounts: "second",
      model_execute: "claude:opus",
      account_execute: "second",
      model_review: "sonnet",
      review_model: "sonnet",
    });
    expect(r).not.toHaveProperty("account_review");
    const plain = applyModelTable({ difficulty: 7 }, TABLE, {}, DIFFICULTY)!.context;
    expect(plain.model).toBe("fable");
    expect(plain).not.toHaveProperty("account");
  });

  it("runs on this process's account under executor_fallback", () => {
    const fell = { difficulty: 4, executor_fallback: "second is limited" };
    const r = applyModelTable(fell, TABLE, {}, new Set(["executor_fallback"]))!.context;
    expect(r).toMatchObject({ model: "opus", effort: "high", model_execute: "opus" });
    expect(r).not.toHaveProperty("account");
    expect(r).not.toHaveProperty("account_execute");
  });

  it("keeps executor_fallback in Codex wait mode, where a table without such a row drops it", () => {
    const opted = { difficulty: 4, executor: "codex", executor_fallback: "second is limited" };
    const changed = new Set(["executor_fallback"]);
    const apply = (table: typeof TABLE) =>
      applyModelTable(opted, table, {}, changed, undefined, "wait")!.context;
    expect(apply(TABLE)).toMatchObject({ executor_fallback: "second is limited", model: "opus" });
    const plain = ModelTableObjectSchema.parse({ stages: { execute: { "1-10": "opus high" } } });
    expect(apply(plain)).not.toHaveProperty("executor_fallback");
  });

  it.each([
    [{ ...ROW, account: ["second", "third"] }, "a Claude row names one account, not a list"],
    [{ ...ROW, model: "claude:opus" }, "a Claude row names the plain model"],
    [{ ...ROW, fallback: "sonnet high" }, "fallback and ultra belong to a Codex row"],
    [{ ...ROW, effort: "ultra" }, "fallback and ultra belong to a Codex row"],
  ])("refuses %j", (row, why) => {
    const parsed = ModelTableObjectSchema.safeParse({ stages: { execute: { "1-10": row } } });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain(why);
  });

  it("records the plain model and the account it ran on, and status names the stages by account", () => {
    const context = applyModelTable({ difficulty: 4 }, TABLE, {}, DIFFICULTY)!.context;
    expect(claudeAccountsLine(context)).toBe("CLAUDE ACCOUNTS: execute on account second");
    expect(claudeAccountsLine({ model_execute: "opus" })).toBeUndefined();
    const used = recordStagesUsed(context, ["execute", "review"])!;
    expect(used.stages_first).toEqual({
      execute: { model: "opus", effort: "high" },
      review: { model: "sonnet", effort: "high" },
    });
    expect(used.stages_executors).toEqual({ execute: ["claude:second"], review: ["claude"] });
    expect(codexStagesLine({ ...used, executor: "codex" })).toContain("ON CLAUDE: execute, review");
  });

  it("is refused on a stage whose workflow has no claude: route, and the bundled ones have it", () => {
    const loader = new Loader(path.join(ROOT, "templates"), tmp("none"), null);
    const stages = (...names: string[]) =>
      Object.fromEntries(names.map(name => [name, TABLE.stages.execute]));
    expect(
      codexPathErrors(
        loader.get("batch-task")!,
        stages("recon", "execute", "fix", "review", "review_verify"),
      ),
    ).toEqual([]);
    expect(codexPathErrors(loader.get("research-task")!, stages("investigate", "verify"))).toEqual(
      [],
    );
    const codexOnly = {
      initial: "route",
      states: {
        route: {
          type: "exec" as const,
          command: 'case "{{context.model}}" in codex:*) exit 10;; esac',
          cases: { "0": "work", "10": "run" },
          default: "work",
        },
        run: {
          type: "exec" as const,
          command: 'wf-codex --model "{{context.model}}"',
          on_success: "work",
          on_error: "work",
        },
        work: { prompt: "model {{context.model}}", transitions: {} },
      },
    };
    const codexRow = ModelTableObjectSchema.parse({
      stages: {
        execute: {
          "1-10": { model: "codex:m", effort: "high", account: "w1", fallback: "opus high" },
        },
      },
    }).stages;
    expect(codexPathErrors(codexOnly, codexRow)).toEqual([]);
    expect(codexPathErrors(codexOnly, stages("execute"))).toEqual([
      expect.stringContaining('stage "execute": a Claude row with an account'),
    ]);
  });
});

describe("claude.accounts", () => {
  function project(settings: object): string {
    const dir = tmp("project");
    fs.mkdirSync(path.join(dir, ".claude", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".claude", "workflows", "settings.yaml"),
      JSON.stringify(settings),
    );
    return dir;
  }

  it("is read from the project's settings, and absent = none", () => {
    const named = project({ claude: { accounts: { second: "~/.claude" } } });
    expect(projectClaudeAccounts(named)).toEqual({ second: "~/.claude" });
    expect(projectClaudeAccounts(project({}))).toEqual({});
  });

  it("takes a model_table row of the settings that names an account", () => {
    const dir = project({ model_table: { "batch-task": { execute: { "1-10": ROW } } } });
    const wf = new Loader(path.join(ROOT, "templates"), tmp("none"), null).get("batch-task")!;
    const table = projectModelTable(dir, "batch-task", wf.model_table!, wf);
    expect(table.stages.execute[0]).toMatchObject(ROW);
  });

  it("maps a name to a directory: ~ expanded, the default one allowed, the rest refused by name", () => {
    const home = path.resolve("/home/me");
    const accounts = { second: "~/.claude", work: path.resolve("/srv/claude"), bad: "relative" };
    expect(claudeConfigDir("second", accounts, home)).toBe(path.join(home, ".claude"));
    expect(claudeConfigDir("work", accounts, home)).toBe(path.resolve("/srv/claude"));
    expect(() => claudeConfigDir("bad", accounts, home)).toThrow(/not an absolute path/);
    expect(() => claudeConfigDir("other", accounts, home)).toThrow(
      /"other" is not in .*claude\.accounts \(second, work, bad\)/,
    );
  });
});

describe("the headless claude", () => {
  const spec: CodexRunSpec = {
    model: "claude:opus",
    effort: "high",
    cwd: "/repo",
    addDirs: ["/repo.log", "/pool"],
    pluginRoot: "/plugin",
    mcpEnv: {},
    toolTimeoutSec: 60,
  };

  it("gets exactly these flags: nothing that changes what the account may do", () => {
    const base = [
      ...["-p", "--model", "opus", "--effort", "high"],
      ...["--output-format", "stream-json", "--verbose", "--plugin-dir", "/plugin"],
    ];
    expect(claudeArgs(spec)).toEqual(base);
    expect(claudeArgs({ ...spec, agentType: "workflow:reviewer", resume: "conv-1" })).toEqual([
      ...base,
      ...["--agent", "workflow:reviewer", "--resume", "conv-1"],
    ]);
  });

  it("gets no account, credential or session of the outer process", () => {
    const home = path.resolve("/home/me");
    const outer = {
      PATH: "/bin",
      CLAUDE_CONFIG_DIR: path.join(home, ".claude-personal"),
      CLAUDE_CODE_OAUTH_TOKEN: "outer",
      CLAUDE_CODE_SESSION_ID: "outer",
      CLAUDECODE: "1",
      CLAUDE_SKILLS_DIR: "/skills",
      ANTHROPIC_API_KEY: "outer",
      ANTHROPIC_BASE_URL: "outer",
      AI_AGENT: "outer",
      WF_AGENT_TYPE: "outer",
      WF_OWNER_PID: "4242",
      WF_SESSION_ID: "aaaa1111",
    };
    const kept = {
      PATH: "/bin",
      CLAUDE_SKILLS_DIR: "/skills",
      WF_OWNER_PID: "4242",
      WF_SESSION_ID: "aaaa1111",
      WF_STAGE_SESSION: "aaaa1111",
    };
    // the default directory is the one account Claude Code looks for with the variable unset
    expect(claudeEnv(outer, path.join(home, ".claude"), home)).toEqual(kept);
    const other = path.join(home, ".claude-work");
    expect(claudeEnv(outer, other, home)).toEqual({ ...kept, CLAUDE_CONFIG_DIR: other });
    expect(claudeEnv({}, other, home).WF_STAGE_SESSION).not.toBe("");
  });
});

const lines = (...events: object[]) => events.map(e => JSON.stringify(e)).join("\n");
const NOW = Date.parse("2027-01-01T12:00:00Z");

describe("the stream of a run", () => {
  const window = (status: string, resetsAt: number) => ({ utilization: 0.5, status, resetsAt });
  const rate = (status: string) => ({
    type: "rate_limit_event",
    rate_limit_info: {
      status,
      resetsAt: 100,
      unifiedWindows: { five_hour: window("allowed", 100), seven_day: window(status, 200) },
    },
  });
  const result = (extra: object) => ({ type: "result", session_id: "conv-1", ...extra });

  it("reads the answer, the conversation, the tokens with the sub-agents', the cost and the windows", () => {
    const model = (n: number) => ({
      inputTokens: n,
      cacheCreationInputTokens: 10,
      cacheReadInputTokens: 100,
      outputTokens: 1000,
    });
    const r = readClaudeStream(
      lines(
        rate("allowed"),
        result({
          result: "DONE abc",
          total_cost_usd: 0.25,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            output_tokens_details: { thinking_tokens: 7 },
          },
          modelUsage: { opus: model(1), haiku: model(2) },
        }),
      ),
      0,
      NOW,
    );
    expect(r).toMatchObject({
      threadId: "conv-1",
      lastMessage: "DONE abc",
      costUsd: 0.25,
      usage: { input: 223, cached: 200, output: 2000, reasoning: 7, total: 2223 },
      rateLimits: {
        primary: { usedPercent: 50, windowMinutes: 300, resetsAt: 100 },
        secondary: { usedPercent: 50, windowMinutes: 10080, resetsAt: 200 },
      },
    });
    expect(r.limit).toBeUndefined();
  });

  it("a limit is a failed run's: the refused window's reset, else the time its text names", () => {
    const hit = result({
      is_error: true,
      result: "You've hit your session limit · resets 3pm (UTC)",
    });
    expect(readClaudeStream(lines(rate("rejected"), hit), 1, NOW).limit).toMatchObject({
      resetsAt: 200_000,
    });
    expect(readClaudeStream(lines(hit), 1, NOW).limit?.resetsAt).toBe(
      Date.parse("2027-01-01T15:00:00Z"),
    );
    const spoken = result({ result: "The docs say: you've hit your session limit" });
    expect(readClaudeStream(lines(rate("rejected"), spoken), 0, NOW).limit).toBeUndefined();
    const broken = result({ is_error: true, subtype: "error_during_execution", errors: ["boom"] });
    const r = readClaudeStream(lines(rate("allowed"), broken), 1, NOW);
    expect(r.limit).toBeUndefined();
    expect(r.failures).toEqual(["boom"]);
  });

  it("names the calls a permission rule refused, and not those a gate did", () => {
    const use = (id: string, name: string, input: object) => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name, input }] },
    });
    const refused = (id: string, tool_name: string) => ({
      type: "system",
      subtype: "permission_denied",
      tool_name,
      tool_use_id: id,
    });
    const text = lines(
      use("t1", "Bash", { command: "npm  test\n" }),
      refused("t1", "Bash"),
      use("t2", "Edit", { file_path: "/repo/a.ts" }),
      refused("t2", "Edit"),
      refused("t3", "mcp__x__y"),
      result({
        result: "stopped",
        permission_denials: [{ tool_name: "Bash", tool_input: { command: "sed -i" } }],
      }),
    );
    expect(readClaudeStream(text, 0, NOW).denied).toEqual([
      "Bash(npm test)",
      "Edit(/repo/a.ts)",
      "mcp__x__y",
    ]);
    const gateOnly = result({ result: "ok", permission_denials: [{ tool_name: "Bash" }] });
    expect(readClaudeStream(lines(gateOnly), 0, NOW).denied).toBeUndefined();
  });

  it("takes the refused call from the answer the preamble asks for, when no event named it", () => {
    const denied = (answer: string, ...before: object[]) =>
      readClaudeStream(lines(...before, result({ result: answer })), 0, NOW).denied;
    const line = "BLOCKED: permission refused:";
    expect(CLAUDE_PREAMBLE).toContain(`\`${line} <the call>\``);
    expect(denied(`${line} Edit(/repo/a.ts)`)).toEqual(["Edit(/repo/a.ts)"]);
    expect(denied(`\`${line} Edit(/repo/a.ts)\`\n\nmore`)).toEqual(["Edit(/repo/a.ts)"]);
    expect(denied(line)).toEqual(["a call it did not name"]);
    const event = {
      type: "system",
      subtype: "permission_denied",
      tool_name: "Bash",
      tool_use_id: "t1",
    };
    const use = {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }],
      },
    };
    expect(denied(line, use, event)).toEqual(["Bash(npm test)"]);
    expect(denied(`${line} Bash \`npm test\``, use, event)).toEqual(["Bash(npm test)"]);
    expect(denied(`${line} Edit(/repo/a.ts)`, use, event)).toEqual([
      "Bash(npm test)",
      "Edit(/repo/a.ts)",
    ]);
    expect(denied("BLOCKED the base is wrong report=/r.md")).toBeUndefined();
    expect(denied(`FIXES:\n1. The answer \`${line} x\` is not read.`)).toBeUndefined();
  });
});

describe("wf-codex's flags for a claude: model", () => {
  const args = (...extra: string[]) =>
    parseCodexArgs(["--effort", "high", "--prompt", "p", ...extra], "/");

  it("takes --resume with it only, one account, no image", () => {
    const claude = ["--account", "second", "--model", "claude:opus"];
    expect(args(...claude, "--resume", "conv-1")).toMatchObject({ resume: "conv-1" });
    expect(() => args("--account", "a,b", "--model", "claude:opus")).toThrow(/one account/);
    expect(() => args("--account", "a", "--model", "claude:")).toThrow(/--model is required/);
    expect(() => args("--account", "a", "--model", "codex:m", "--resume", "x")).toThrow(
      /--resume is for a claude: model/,
    );
    const image = fileURLToPath(import.meta.url);
    expect(() => args(...claude, "--image", image)).toThrow(/--image is for a codex: model/);
  });
});

interface Answer {
  readonly text?: string;
  /** Run in the stage's directory before the answer. */
  readonly shell?: string;
  /** An answer Claude Code marks as an error, with exit 1. */
  readonly error?: boolean;
  /** The limit that stops the run, its reset in epoch seconds. */
  readonly limitedUntil?: number;
  /** The command a permission rule refuses. */
  readonly denied?: string;
  /** Answer only once this many runs have started: a serialised second one would never let the first end. */
  readonly together?: number;
}

const STAND_IN = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");
const argv = process.argv.slice(2);
const calls = path.join(process.env.FAKE_DIR, "calls");
fs.mkdirSync(calls, { recursive: true });
const before = fs.readdirSync(calls).length;
const after = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
const conversation = after("--resume") ?? "conv-" + before;
fs.writeFileSync(
  path.join(calls, String(Date.now()) + "-" + process.pid),
  JSON.stringify({ argv, stdin: fs.readFileSync(0, "utf8"), cwd: process.cwd(), env: process.env, conversation }),
);
const answers = JSON.parse(fs.readFileSync(path.join(process.env.FAKE_DIR, "answers.json"), "utf8"));
const a = answers[Math.min(before, answers.length - 1)];
const say = event => fs.writeSync(1, JSON.stringify({ session_id: conversation, ...event }) + "\\n");
say({ type: "system", subtype: "init" });
if (a.shell) execSync(a.shell, { stdio: ["ignore", 2, 2] });
if (a.denied) {
  say({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: a.denied } }] } });
  say({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: "t1" });
}
const until = Date.now() + 30000;
while (a.together && fs.readdirSync(calls).length < a.together) {
  if (Date.now() > until) process.exit(3);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
if (a.limitedUntil)
  say({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: a.limitedUntil } });
const failed = Boolean(a.limitedUntil || a.error);
say({
  type: "result", is_error: failed, result: a.limitedUntil ? "You've hit your session limit" : a.text,
  total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 7 },
});
process.exitCode = failed ? 1 : 0;
`;

/** A stand-in `claude` and what it was asked. */
function standIn(dir: string) {
  const bin = path.join(dir, "claude");
  const fake = path.join(dir, "fake");
  fs.mkdirSync(fake);
  fs.writeFileSync(bin, STAND_IN, { mode: 0o755 });
  return {
    env: { WF_CLAUDE_BIN: bin, FAKE_DIR: fake },
    answers: (...list: Answer[]) =>
      fs.writeFileSync(path.join(fake, "answers.json"), JSON.stringify(list)),
    calls: () =>
      fs.existsSync(path.join(fake, "calls"))
        ? fs
            .readdirSync(path.join(fake, "calls"))
            .sort()
            .map(
              name =>
                JSON.parse(fs.readFileSync(path.join(fake, "calls", name), "utf8")) as {
                  argv: string[];
                  stdin: string;
                  cwd: string;
                  env: Record<string, string>;
                  conversation: string;
                },
            )
        : [],
  };
}

// The supervisor that owns a stage's processes runs on macOS and Linux only, for a Codex stage too.
describe.skipIf(process.platform === "win32")("a stage run by wf-codex", () => {
  let dir: string;
  let repo: string;
  let claude: ReturnType<typeof standIn>;
  beforeAll(() => {
    tempPlugin();
  }, 120_000);
  beforeEach(() => {
    dir = tmp("run");
    repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, ".claude", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".claude", "workflows", "settings.yaml"),
      JSON.stringify({
        claude: { accounts: { second: path.join(dir, "second"), third: path.join(dir, "third") } },
      }),
    );
    claude = standIn(dir);
  });

  function run(...extra: string[]): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise(resolve => {
      const child = spawn(
        process.execPath,
        [
          path.join(tempPlugin(), "build", "codex-cli.js"),
          ...["--account", "second", "--model", "claude:opus", "--effort", "high"],
          ...["--prompt", "the brief", "--cwd", repo],
          ...extra,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: dir,
            WF_POOL_DIR: process.env.WF_POOL_DIR,
            WF_OWNER_PID: "4242",
            WF_SESSION_ID: "aaaa1111",
            CLAUDE_CONFIG_DIR: path.join(dir, "outer"),
            ANTHROPIC_API_KEY: "outer",
            ...claude.env,
          },
        },
      );
      let out = "";
      let err = "";
      child.stdout.on("data", (b: Buffer) => (out += b.toString()));
      child.stderr.on("data", (b: Buffer) => (err += b.toString()));
      child.on("close", code => resolve({ code, out, err }));
    });
  }
  const record = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as object;

  it("hands the brief on, files the answer and the spend, and leaves no lease", async () => {
    claude.answers({ text: "DONE abc" });
    const result = path.join(dir, "result.json");
    const last = path.join(dir, "last.md");
    const r = await run(
      ...["--result", result, "--last-message", last, "--add-dir", dir],
      ...["--agent-type", "workflow:reviewer"],
    );
    expect(r.err).toContain("wf-codex: claude:opus/high@second exit 0; tokens total=17");
    expect(r).toMatchObject({ code: 0, out: "17\n" });
    expect(r.err).toContain("cost $0.5000");
    const [call] = claude.calls();
    expect(claude.calls()).toHaveLength(1);
    expect(call.argv).toEqual([
      ...["-p", "--model", "opus", "--effort", "high", "--output-format", "stream-json"],
      ...["--verbose", "--plugin-dir", tempPlugin(), "--agent", "workflow:reviewer"],
    ]);
    expect(call.stdin).toMatch(/Do not call `start\(\)`[^]*\n\nthe brief$/);
    expect(fs.realpathSync(call.cwd)).toBe(repo);
    expect(call.env).toMatchObject({
      CLAUDE_CONFIG_DIR: path.join(dir, "second"),
      WF_OWNER_PID: "4242",
      WF_STAGE_SESSION: "aaaa1111",
    });
    expect(call.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(call.env).not.toHaveProperty("WF_AGENT_TYPE");
    expect(fs.readFileSync(last, "utf8")).toBe("DONE abc\n");
    expect(record(result)).toMatchObject({
      executor: "claude",
      model: "claude:opus",
      account: "second",
      exit: 0,
      thread_id: "conv-0",
      tokens: { total: 17 },
      cost_usd: 0.5,
    });
    const pool = JSON.parse(
      fs.readFileSync(path.join(process.env.WF_POOL_DIR!, "pool.json"), "utf8"),
    ) as PoolState;
    expect(pool.leases).toEqual([]);
    expect(pool.waiting).toEqual([]);
  }, 60_000);

  it("goes on with a conversation, and starts a new one when that run failed", async () => {
    claude.answers({ error: true, text: "No conversation found" }, { text: "DONE" });
    const result = path.join(dir, "result.json");
    const r = await run("--resume", "conv-gone", "--result", result);
    expect(r.code).toBe(0);
    const [first, second, ...more] = claude.calls();
    expect(more).toEqual([]);
    expect(first.argv.slice(-2)).toEqual(["--resume", "conv-gone"]);
    expect(second.argv).not.toContain("--resume");
    expect(record(result)).toMatchObject({ thread_id: "conv-1", tokens: { total: 34 } });
  }, 60_000);

  it("a limit exits 76 with the account's reset after one run, and no other account is tried", async () => {
    claude.answers({ limitedUntil: 4102444800 }, { text: "DONE" });
    const result = path.join(dir, "result.json");
    const r = await run("--result", result);
    expect(r.code).toBe(76);
    expect(claude.calls()).toHaveLength(1);
    expect(record(result)).toMatchObject({
      all_accounts_limited: true,
      limit_answers: [{ account: "second", resets_at: "2100-01-01T00:00:00.000Z" }],
      limit: { resets_at: "2100-01-01T00:00:00.000Z" },
    });
    expect(r.err).toContain("claude second usage limit until 2100-01-01T00:00:00.000Z");
  }, 60_000);

  it("a refused call ends the stage blocked, named, with no second try", async () => {
    claude.answers({ denied: "npm test", text: "DONE anyway" });
    const result = path.join(dir, "result.json");
    const r = await run("--result", result);
    expect(r.code).toBe(CLAUDE_DENIED_EXIT);
    expect(claude.calls()).toHaveLength(1);
    expect(r.err).toContain("BLOCKED: permission refused on Claude account second: Bash(npm test)");
    expect(record(result)).toMatchObject({ exit: CLAUDE_DENIED_EXIT, denied: ["Bash(npm test)"] });
  }, 60_000);

  it("a refused file call no event told of ends the stage blocked too", async () => {
    claude.answers({ text: "BLOCKED: permission refused: Edit(/repo/a.ts)" }, { text: "DONE" });
    const result = path.join(dir, "result.json");
    const r = await run("--result", result);
    expect(r.code).toBe(CLAUDE_DENIED_EXIT);
    expect(claude.calls()).toHaveLength(1);
    expect(r.err).toContain("permission refused on Claude account second: Edit(/repo/a.ts)");
    expect(record(result)).toMatchObject({
      exit: CLAUDE_DENIED_EXIT,
      denied: ["Edit(/repo/a.ts)"],
    });
  }, 60_000);

  it("two stages of one account run at the same time", async () => {
    claude.answers({ together: 2, text: "DONE" });
    const both = await Promise.all([run(), run()]);
    expect(both.map(r => r.code)).toEqual([0, 0]);
    expect(claude.calls()).toHaveLength(2);
  }, 90_000);

  it("--failure-mode is always wait for it, whatever the project says for Codex", () => {
    const mode = (...extra: string[]) =>
      execFileSync(
        process.execPath,
        [
          ...[path.join(tempPlugin(), "build", "codex-cli.js"), "--failure-mode", "--cwd", repo],
          ...extra,
        ],
        { encoding: "utf8" },
      ).trim();
    expect(mode("--model", "claude:opus")).toBe("wait");
    expect(mode("--model", "codex:m")).toBe("claude");
    expect(mode()).toBe("claude");
  });

  describe("under batch-task", () => {
    function git(cwd: string, ...args: string[]): string {
      return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    }
    const commit = (text: string, ...flags: string[]) =>
      `echo ${text} > feature.ts && git add feature.ts && git commit -qm work ${flags.join(" ")}`;

    async function task() {
      const id = path.basename(dir);
      dirs.push(path.join("/tmp/wf-batch-logs", id));
      git(repo, "init", "-qb", "main");
      git(repo, "config", "user.name", "Test");
      git(repo, "config", "user.email", "test@example.com");
      const row = { "1-10": ROW };
      fs.writeFileSync(
        path.join(repo, ".claude", "workflows", "settings.yaml"),
        JSON.stringify({
          claude: { accounts: { second: path.join(dir, "second") } },
          model_table: {
            "batch-task": { execute: row, fix: row, review: row, review_verify: row },
          },
        }),
      );
      git(repo, "add", ".claude");
      git(repo, "commit", "-qm", "base");
      const queue = path.join(dir, "queue", "queue.yaml");
      fs.mkdirSync(path.dirname(queue));
      fs.writeFileSync(
        queue,
        `batch_size: 1
tasks:
  - id: ${id}
    status: pending
    repo: ${repo}
    workflow: batch-task
    difficulty: 5
    text: Make a change.
`,
      );
      const [picked] = (await pickQueue(queue)).admitted;
      class StageExecutor extends Executor {
        override execute(state: StateDefinition, vars: Record<string, unknown>, ctx?: ExecContext) {
          const env = {
            ...state.env,
            ...claude.env,
            WF_PLUGIN_ROOT: tempPlugin(),
            // the launcher reads the settings of the task's own repository, from its worktree
            WF_TEST_SETTINGS_ROOT: "",
          };
          return super.execute({ ...state, resource: undefined, env }, vars, ctx);
        }
      }
      const storage = new InMemoryStorage();
      const engine = new Engine(
        storage,
        new Loader(path.join(ROOT, "templates"), tmp("none"), null),
        new StageExecutor(new Pool(process.env.WF_POOL_DIR!), path.join(dir, "runs")),
      );
      const { sessionId } = await engine.start(
        "batch-task",
        undefined,
        undefined,
        picked.repo,
        undefined,
        { task: id, difficulty: "5", queue_file: queue },
      );
      const move = (route: string, set?: Record<string, string>) =>
        engine.transition(sessionId, route, undefined, set);
      const session = () => storage.read(sessionId)!;
      return { engine, sessionId, move, session };
    }

    it("runs the work, the review, the fix in the worker's own conversation and the verification", async () => {
      claude.answers(
        { shell: commit("first"), text: "DONE" },
        { text: "FIXES:\n1. Fix it." },
        { shell: commit("fixed", "--amend"), text: "DONE" },
        { text: "MERGE" },
      );
      const { engine, sessionId, move, session } = await task();
      const work = await move("prepare");
      expect(work.prompt).toContain("(claude:opus)");
      expect(engine.getStatus(sessionId).codexStages).toBe(
        "CLAUDE ACCOUNTS: execute, review, review_verify, fix on account second",
      );
      expect((await move("codex")).currentStateName).toBe("review");
      expect((await move("codex")).currentStateName).toBe("work");
      expect((await move("codex_fix", { fix_cause: "Fix it." })).currentStateName).toBe("review");
      expect((await move("codex_verify")).currentStateName).toBe("(completed)");
      const [worker, reviewer, fixer, verifier, ...more] = claude.calls();
      expect(more).toEqual([]);
      expect(worker.argv).not.toContain("--resume");
      expect(reviewer.argv.slice(-2)).toEqual(["--agent", "workflow:reviewer"]);
      expect(fixer.argv.slice(-2)).toEqual(["--resume", worker.conversation]);
      expect(fixer.stdin).toContain("Fix it.");
      expect(verifier.argv).not.toContain("--resume");
      expect(session().context).toMatchObject({
        codex_ran_account: "second",
        codex_ran_model: "claude:opus",
        tokens_codex: "",
        tokens_account: "68",
        codex_thread: `second ${worker.conversation}`,
      });
    }, 120_000);

    it("a limit waits for the reset and goes on with the same conversation", async () => {
      claude.answers(
        { limitedUntil: Math.ceil(Date.now() / 1000) + 3 },
        { shell: commit("first"), text: "DONE" },
      );
      const { move, session } = await task();
      await move("prepare");
      const moved = move("codex");
      await until(() => session().stack[0].current_state === "codex_wait");
      expect(session().context.codex_limit_wait).toMatch(
        /^claude limit wait: execute — second 2\d{3}-.*; retry 2\d{3}-/,
      );
      expect((await moved).currentStateName).toBe("review");
      const [first, second] = claude.calls();
      expect(second.argv.slice(-2)).toEqual(["--resume", first.conversation]);
    }, 120_000);

    it("executor_fallback set during the wait puts the stage on its plain Claude row", async () => {
      claude.answers({ limitedUntil: Math.ceil(Date.now() / 1000) + 5 });
      const { engine, sessionId, move, session } = await task();
      await move("prepare");
      const moved = move("codex");
      await until(() => session().stack[0].current_state === "codex_wait");
      await engine.setContext(sessionId, "executor_fallback", "second is limited");
      const plain = await moved;
      expect(plain.currentStateName).toBe("batch_codex_work_claude");
      expect(plain.prompt).toContain("(opus, high)");
      expect(claude.calls()).toHaveLength(1);
      expect(session().context).not.toHaveProperty("account");
    }, 120_000);

    it("a refused call blocks the task with the call named", async () => {
      claude.answers({ denied: "npm test", text: "BLOCKED" });
      const { move } = await task();
      await move("prepare");
      const blocked = await move("codex");
      expect(blocked.currentStateName).toBe("blocked");
      expect(blocked.prompt).toContain("Bash(npm test)");
      expect(claude.calls()).toHaveLength(1);
    }, 120_000);

    it.each([
      ["no commit", undefined],
      ["a commit already on the branch", commit("first")],
    ])(
      "a refused file call no event told of blocks the task with the call named: %s",
      async (_, shell) => {
        claude.answers({ shell, text: "BLOCKED: permission refused: Edit(/repo/a.ts)" });
        const { move } = await task();
        await move("prepare");
        const blocked = await move("codex");
        expect(blocked.currentStateName).toBe("blocked");
        expect(blocked.prompt).toContain("Edit(/repo/a.ts)");
        expect(claude.calls()).toHaveLength(1);
      },
      120_000,
    );
  });
});

describe("the process of a stage and the sessions outside it", () => {
  afterEach(() => vi.unstubAllEnvs());

  const FLOW = {
    initial: "work",
    states: {
      work: { prompt: "work", transitions: { done: "end" } },
      end: { terminal: true, outcome: "complete" as const },
    },
  };

  it("steps the sessions below its own one only, and no force passes", async () => {
    const { engine, storage, dir } = createTestEngine({ flow: FLOW });
    dirs.push(dir);
    const start = (parent?: string, force?: string) =>
      engine.start("flow", undefined, parent, undefined, undefined, undefined, force);
    const outer = (await start()).sessionId;
    const stage = (await start(outer)).sessionId;
    const worker = (await start(stage)).sessionId;
    const sibling = (await start(outer)).sessionId;
    vi.stubEnv("WF_STAGE_SESSION", stage);
    for (const other of [outer, stage, sibling]) {
      expect(() => engine.assertOwnership(other, true)).toThrow(/is a stage of session/);
      await expect(engine.resume(other, { force: true })).rejects.toThrow(/is a stage of session/);
    }
    expect(engine.assertOwnership(worker)).toBeUndefined();
    await expect(start()).rejects.toThrow(/gets no session of its own/);
    await expect(start(undefined, "on purpose")).rejects.toThrow(/gets no session of its own/);
    await expect(start(sibling)).rejects.toThrow(/is a stage of session/);
    expect(() => engine.resolveSessionId()).toThrow(/pass the session id your brief gives/);
    expect(storage.readAll()).toHaveLength(4);
    await expect(start(worker)).resolves.toBeDefined();
  });

  it("an exec step of its server is not the stage", async () => {
    vi.stubEnv("WF_STAGE_SESSION", "aaaa1111");
    const dir = tmp("exec");
    const command = `node -p 'process.env.WF_STAGE_SESSION ?? "none"'`;
    const r = await new Executor(new Pool(process.env.WF_POOL_DIR!), dir).execute(
      { type: "exec", command, on_success: "a", on_error: "a" },
      {},
    );
    expect(r).toMatchObject({ success: true, stdout: "none\n" });
  });

  it("its session hooks say nothing, write nothing and suspend nothing", () => {
    const dir = tmp("hooks");
    const state = path.join(dir, "state");
    fs.mkdirSync(state);
    const session = {
      session_id: "aaaa1111",
      stack: [{ workflow: "w", current_state: "s", state_visits: {}, total_transitions: 0 }],
      active_frame: 0,
      started_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      history: [],
      overrides: {},
      context: { claude_code_pid: process.pid },
    };
    const file = path.join(state, "aaaa1111.json");
    fs.writeFileSync(file, JSON.stringify(session));
    const hook = (name: string, payload: object, stage: string, ...args: string[]) => {
      const r = spawnSync(process.execPath, [path.join(ROOT, "hooks", `${name}.mjs`), ...args], {
        env: {
          ...process.env,
          HOME: path.join(dir, "home"),
          STATE_DIR: state,
          CLAUDE_CONFIG_DIR: path.join(dir, "config"),
          CLAUDE_PLUGIN_ROOT: ROOT,
          WF_OWNER_PID: String(process.pid),
          WF_STAGE_SESSION: stage,
        },
        input: JSON.stringify(payload) + "\n",
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const start = { source: "startup", session_id: "stage-conv" };
    const end = { session_id: "stage-conv", reason: "other" };
    expect(hook("workflow-start", start, "aaaa1111")).toBe("");
    expect(hook("workflow-turn", { session_id: "stage-conv" }, "aaaa1111", "running")).toBe("");
    expect(hook("workflow-limit-stop", { session_id: "stage-conv" }, "aaaa1111")).toBe("");
    expect(hook("workflow-cleanup", end, "aaaa1111")).toBe("");
    expect(fs.readdirSync(state)).toEqual(["aaaa1111.json"]);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(session);
    // control: outside a stage the same two hooks speak and write
    expect(hook("workflow-start", start, "")).not.toBe("");
    expect(fs.readdirSync(state).length).toBeGreaterThan(1);
  });
});

describe("the plan pane", () => {
  interface El {
    el: string;
    children?: Node[];
  }
  type Node = El | string | null | Node[];

  it("the running row of a task names the account its stage runs on", async () => {
    const pane = (await import("../hooks/plan-pane.tsx")) as unknown as {
      parseSession: (raw: string) => { row: Record<string, unknown> } | null;
    };
    const view = (await import("../hooks/pane-view.ts")) as unknown as {
      paneTree: (input: unknown) => Node;
      nodeText: (n: Node) => string;
    };
    const at = new Date(NOW).toISOString();
    const row = (model: string, running = true) =>
      pane.parseSession(
        JSON.stringify({
          session_id: "s1",
          context: {
            task: "T-1",
            codex_stage: "execute",
            codex_model: model,
            codex_account: "second",
          },
          active_frame: 0,
          stack: [{ workflow: "batch-task", current_state: "batch_codex_run_wait" }],
          history: [],
          started_at: at,
          ...(running ? { running_exec: { state: "batch_codex_run_wait", started_at: at } } : {}),
        }),
      )!.row;
    const line = { id: "T-1", status: "running", difficulty: "3", after: [] };
    const empty = { done: 0, failed: 0, pending: 0, awaiting: [], ready: [], unblocked: [] };
    const queue = {
      file: "/q",
      window: 3,
      running: [line],
      waiting: [],
      failedLines: [],
      marks: {},
    };
    const draw = (session: object): string => {
      const tree = view.paneTree({
        snapshot: {
          ...{ at: 0, sessions: [session], queue: { ...queue, ...empty } },
          ...{ lands: [], recent: 0, days: {}, error: "" },
        },
        ...{ tab: "plan", expanded: "", folded: [], now: NOW, columns: 120, rows: 40 },
        ...{ poolCounts: null, pool: null },
      });
      const texts: string[] = [];
      const walk = (n: Node): void => {
        if (n === null || typeof n === "string") return;
        if (Array.isArray(n)) return void n.forEach(walk);
        if (n.el === "text") texts.push(view.nodeText(n));
        (n.children ?? []).forEach(walk);
      };
      walk(tree);
      return texts.join("\n");
    };
    expect(draw(row("claude:opus"))).toContain("execute on Claude account second");
    expect(draw(row("codex:m"))).not.toContain("on Claude account");
    expect(draw(row("claude:opus", false))).not.toContain("on Claude account");
  });
});
