#!/usr/bin/env node
// wf-codex: run one workflow stage on OpenAI Codex CLI instead of a Claude agent.
//   wf-codex --account NAME --model codex:<id> --effort LEVEL [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE]
//            [--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE]
//            [--wait-timeout SEC] [--tool-timeout SEC]
//   wf-codex --limit NAME [--cwd DIR]
// A run holds the account's pool lock (`codex:<NAME>`, one Codex worker per account) through wf-run, runs
// `codex exec` in DIR with the account's CODEX_HOME (settings.json `codex.accounts`), a workspace-write
// sandbox, the engine's MCP server (acting for the session's Claude Code process, WF_OWNER_PID) and its
// gates as Codex hooks, and the prompt on stdin. stdout: the run's total tokens (digits); stderr: one usage
// line. Exit: Codex's own; 76 = the account's usage limit (now, or a recorded reset still ahead: no run),
// recorded with the reset Codex reported; 75 = the account stayed busy past --wait-timeout.
// `--limit NAME` prints the account's limit line (the active record, else the last one hit) and exits 0.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEX_LIMIT_EXIT,
  CODEX_PREAMBLE,
  accountHome,
  accountLock,
  activeLimit,
  codexExecArgs,
  codexModelId,
  findRollout,
  limitFile,
  limitReason,
  limitResetsAt,
  mcpEnvOf,
  mcpEnvVarsOf,
  parseExecEvents,
  readRollout,
  recordLimit,
  usageLimitMessage,
  usageLine,
} from "./codex.js";
import { CODEX_AGENT_TYPE_ENV } from "./codex-gate.js";
import { delegatedOwnerPid } from "./owner-pid.js";
import { resolvePoolDir } from "./pool.js";
import { projectCodexAccounts } from "./project-settings.js";

const USAGE =
  "usage: wf-codex --account NAME --model codex:<id> --effort LEVEL [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE] " +
  "[--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE] [--wait-timeout SEC] [--tool-timeout SEC]\n" +
  "       wf-codex --limit NAME [--cwd DIR]\n";

/** The default longest MCP call: a `transition` that runs a worker session's gate. */
const DEFAULT_TOOL_TIMEOUT_SEC = 7200;

export interface CodexCliOptions {
  readonly account: string;
  readonly model?: string;
  readonly effort?: string;
  readonly cwd: string;
  readonly addDirs: readonly string[];
  readonly agentType?: string;
  readonly prompt?: string;
  readonly promptFile?: string;
  readonly result?: string;
  /** `--last-message`: where Codex writes its final message (a stage that has no session to read it from). */
  readonly lastMessage?: string;
  readonly events?: string;
  readonly waitTimeoutSec?: number;
  readonly toolTimeoutSec: number;
  /** `--limit`: print the account's limit line and exit. */
  readonly limitOnly: boolean;
}

/** The argv of wf-codex, checked; throws with the reason. */
export function parseCodexArgs(argv: readonly string[], cwd: string): CodexCliOptions {
  let account: string | undefined;
  let limitOnly = false;
  const o: Record<string, string> = {};
  const addDirs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case "--account":
        account = value();
        break;
      case "--limit":
        account = value();
        limitOnly = true;
        break;
      case "--add-dir":
        addDirs.push(path.resolve(cwd, value()));
        break;
      case "--model":
      case "--effort":
      case "--cwd":
      case "--agent-type":
      case "--prompt":
      case "--prompt-file":
      case "--result":
      case "--last-message":
      case "--events":
      case "--wait-timeout":
      case "--tool-timeout":
        o[flag.slice(2)] = value();
        break;
      default:
        throw new Error(`unknown argument ${flag}`);
    }
  }
  if (!account) throw new Error("--account (or --limit) is required");
  const secs = (name: string): number | undefined => {
    if (o[name] === undefined) return undefined;
    const n = Number(o[name]);
    if (!Number.isInteger(n) || n <= 0)
      throw new Error(`--${name}: a whole number of seconds, got ${o[name]}`);
    return n;
  };
  const opts: CodexCliOptions = {
    account,
    limitOnly,
    cwd: path.resolve(cwd, o.cwd ?? "."),
    addDirs,
    toolTimeoutSec: secs("tool-timeout") ?? DEFAULT_TOOL_TIMEOUT_SEC,
    ...(o.model !== undefined ? { model: o.model } : {}),
    ...(o.effort !== undefined ? { effort: o.effort } : {}),
    ...(o["agent-type"] ? { agentType: o["agent-type"] } : {}),
    ...(o.prompt !== undefined ? { prompt: o.prompt } : {}),
    ...(o["prompt-file"] !== undefined ? { promptFile: path.resolve(cwd, o["prompt-file"]) } : {}),
    ...(o.result !== undefined ? { result: path.resolve(cwd, o.result) } : {}),
    ...(o["last-message"] !== undefined
      ? { lastMessage: path.resolve(cwd, o["last-message"]) }
      : {}),
    ...(o.events !== undefined ? { events: path.resolve(cwd, o.events) } : {}),
    ...(secs("wait-timeout") !== undefined ? { waitTimeoutSec: secs("wait-timeout") } : {}),
  };
  if (limitOnly) return opts;
  if (!opts.model || codexModelId(opts.model) === "") throw new Error("--model is required");
  if (!opts.effort) throw new Error("--effort is required");
  if ((opts.prompt === undefined) === (opts.promptFile === undefined))
    throw new Error("give exactly one of --prompt and --prompt-file");
  return opts;
}

/** The last limit line an account hit, kept beside its record so `--limit` answers even with no reset read. */
const lastLimitFile = (poolDir: string, account: string): string =>
  limitFile(poolDir, account).replace(/\.limit\.json$/, ".last-limit");

/** `--limit`: the active record's line, else the last limit hit, else a bare line naming the account. */
export function limitLine(poolDir: string, account: string, now: number = Date.now()): string {
  const rec = activeLimit(poolDir, account, now);
  if (rec) return limitReason(rec);
  try {
    const last = fs.readFileSync(lastLimitFile(poolDir, account), "utf8").trim();
    if (last) return last;
  } catch {
    /* no limit hit yet */
  }
  return `codex ${account} usage limit`;
}

/**
 * The git dirs of `cwd` — its gitdir (a worktree's own) and the common dir — where a commit writes.
 * Codex keeps a writable root's `.git` (and the gitdir a `.git` file points to) read-only unless that
 * directory is a writable root of its own, so each goes in as one.
 */
export function gitWriteDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (const flag of ["--git-dir", "--git-common-dir"]) {
    try {
      const out = execFileSync("git", ["-C", cwd, "rev-parse", flag], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      const dir = path.resolve(cwd, out);
      if (!dirs.includes(dir)) dirs.push(dir);
    } catch {
      /* not a git work tree: nothing to add */
    }
  }
  return dirs;
}

async function run(opts: CodexCliOptions): Promise<number> {
  const env = process.env;
  const poolDir = resolvePoolDir(env);
  const account = opts.account;
  if (opts.limitOnly) {
    process.stdout.write(limitLine(poolDir, account) + "\n");
    return 0;
  }
  const home = accountHome(account, projectCodexAccounts(opts.cwd));
  const held = activeLimit(poolDir, account);
  if (held) {
    process.stderr.write(`wf-codex: ${limitReason(held)} — no run\n`);
    process.stdout.write(limitReason(held) + "\n");
    return CODEX_LIMIT_EXIT;
  }
  const brief = opts.prompt ?? fs.readFileSync(opts.promptFile!, "utf8");
  const owner = delegatedOwnerPid(env);
  if (owner === undefined)
    process.stderr.write(
      "wf-codex: WF_OWNER_PID is not set (not run by a workflow exec): the worker's MCP server owns only the sessions it starts\n",
    );
  fs.mkdirSync(poolDir, { recursive: true });
  const addDirs = [...new Set([...gitWriteDirs(opts.cwd), poolDir, ...opts.addDirs])];
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const model = codexModelId(opts.model!);
  const mcpEnv = mcpEnvOf(env, owner ?? process.ppid);
  const args = codexExecArgs({
    model,
    effort: opts.effort!,
    cwd: opts.cwd,
    addDirs,
    pluginRoot,
    mcpEnv,
    mcpEnvVars: mcpEnvVarsOf(env, mcpEnv),
    toolTimeoutSec: opts.toolTimeoutSec,
    ...(opts.lastMessage !== undefined ? { lastMessageFile: opts.lastMessage } : {}),
  });
  const codexBin = env.WF_CODEX_BIN || "codex";
  const wfRun = [
    path.join(pluginRoot, "build", "wf-run.js"),
    "--lock",
    accountLock(account),
    "--label",
    `codex ${account}`,
    ...(opts.waitTimeoutSec !== undefined ? ["--wait-timeout", String(opts.waitTimeoutSec)] : []),
    "--",
    codexBin,
    ...args,
  ];
  const childEnv: NodeJS.ProcessEnv = { ...env, CODEX_HOME: home };
  if (opts.agentType) childEnv[CODEX_AGENT_TYPE_ENV] = opts.agentType;
  else delete childEnv[CODEX_AGENT_TYPE_ENV];
  const started = Date.now();
  const child = spawn(process.execPath, wfRun, {
    cwd: opts.cwd,
    env: childEnv,
    stdio: ["pipe", "pipe", "inherit"],
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(sig, () => child.kill(sig));
  const chunks: Buffer[] = [];
  const events = opts.events ? fs.createWriteStream(opts.events) : undefined;
  child.stdout.on("data", (b: Buffer) => {
    chunks.push(b);
    events?.write(b);
  });
  child.stdin.on("error", () => {
    /* a child that exits before reading its prompt reports itself */
  });
  child.stdin.end(CODEX_PREAMBLE + brief);
  const code = await new Promise<number>(resolve => {
    child.on("error", err => {
      process.stderr.write(`wf-codex: ${err.message}\n`);
      resolve(1);
    });
    child.on("close", (c, signal) =>
      resolve(c ?? 128 + (signal ? (os.constants.signals[signal] ?? 15) : 0)),
    );
  });
  events?.end();
  const parsed = parseExecEvents(Buffer.concat(chunks).toString("utf8"));
  const rollout = parsed.threadId ? findRollout(home, parsed.threadId) : undefined;
  const reading = rollout ? readRollout(rollout) : {};
  const usage = reading.usage ?? parsed.usage;
  const line = usageLine(usage, reading.rateLimits);
  const limitMsg = usageLimitMessage(parsed, code);
  let exit = code;
  let limit: { reason: string; resets_at?: string } | undefined;
  if (limitMsg !== undefined) {
    const resetsAt = limitResetsAt(reading.rateLimits);
    const at = new Date().toISOString();
    if (resetsAt !== undefined) {
      const rec = {
        account,
        reason: limitMsg,
        resets_at: new Date(resetsAt * 1000).toISOString(),
        at,
      };
      recordLimit(poolDir, rec);
      limit = { reason: limitReason(rec), resets_at: rec.resets_at };
    } else limit = { reason: `codex ${account} usage limit (reset not reported): ${limitMsg}` };
    fs.mkdirSync(path.dirname(lastLimitFile(poolDir, account)), { recursive: true });
    fs.writeFileSync(lastLimitFile(poolDir, account), limit.reason + "\n");
    exit = CODEX_LIMIT_EXIT;
  }
  process.stderr.write(
    `wf-codex: codex:${model}/${opts.effort}@${account} exit ${exit}${limit ? ` (${limit.reason})` : ""}${line ? `; ${line}` : ""}\n`,
  );
  process.stdout.write(limit ? `${limit.reason}\n` : `${usage?.total ?? 0}\n`);
  if (opts.result)
    fs.writeFileSync(
      opts.result,
      JSON.stringify(
        {
          executor: "codex",
          model: `codex:${model}`,
          effort: opts.effort,
          account,
          exit,
          duration_ms: Date.now() - started,
          thread_id: parsed.threadId ?? null,
          tokens: usage ?? null,
          rate_limits: reading.rateLimits ?? null,
          limit: limit ?? null,
        },
        null,
        2,
      ) + "\n",
    );
  return exit;
}

async function main(): Promise<void> {
  let opts: CodexCliOptions;
  try {
    opts = parseCodexArgs(process.argv.slice(2), process.cwd());
  } catch (err) {
    process.stderr.write(`wf-codex: ${(err as Error).message}\n${USAGE}`);
    process.exit(2);
  }
  try {
    process.exit(await run(opts));
  } catch (err) {
    process.stderr.write(`wf-codex: ${(err as Error).message}\n`);
    process.exit(2);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  void main();
