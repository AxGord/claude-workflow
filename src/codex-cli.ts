#!/usr/bin/env node
// wf-codex: run one workflow stage on OpenAI Codex CLI instead of a Claude agent.
//   wf-codex --account NAME[,NAME…] --model codex:<id> --effort LEVEL [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE]
//            [--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE]
//            [--wait-timeout SEC] [--tool-timeout SEC]
//   wf-codex --limit NAME[,NAME…] [--cwd DIR]
//   wf-codex --limit-mode [--cwd DIR]
//   wf-codex --wait-reset NAME[,NAME…] [--max-wait SEC] [--cwd DIR]
// A run holds the account's pool lock (`codex:<NAME>`, one Codex worker per account) through wf-run, runs
// `codex exec` in DIR with the account's CODEX_HOME (settings.json `codex.accounts`), a workspace-write
// sandbox, the engine's MCP server (acting for the session's Claude Code process, WF_OWNER_PID) and its
// gates as Codex hooks, and the prompt on stdin. stdout: the run's total tokens (digits); stderr: one usage
// line. Exit: Codex's own; 76 = the account's usage limit (now, or a recorded reset still ahead: no run),
// recorded with the reset Codex reported; 75 = the account stayed busy past --wait-timeout.
// A chain of accounts (`a,b`) is tried in order: an account whose recorded limit is still ahead is skipped, one that
// hits its limit during the run records it and the same stage runs again on the next; 76 only when every account of
// the chain is limited (stdout: each account's limit line, `; `-joined). The result file names the account that ran.
// `--limit NAME` prints the account's limit line (the active record, else the last one hit) and exits 0.
// `--limit-mode` prints the project's `codex.when_all_limited` (`claude` or `wait`). `--wait-reset NAME,…` is the hold of
// `wait`: it sleeps, in this one call, until the earliest recorded reset of the chain (cut by --max-wait when given; an
// account with no recorded reset: at most 900 s), prints what it waited for and exits 0, so the stage is run again.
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
  type TokenUsage,
  usageLimitMessage,
  usageLine,
} from "./codex.js";
import { CODEX_AGENT_TYPE_ENV } from "./codex-gate.js";
import { delegatedOwnerPid } from "./owner-pid.js";
import { resolvePoolDir } from "./pool.js";
import { projectCodexAccounts, projectCodexWhenAllLimited } from "./project-settings.js";
import { CodexAccountSchema } from "./types.js";

const USAGE =
  "usage: wf-codex --account NAME[,NAME…] --model codex:<id> --effort LEVEL [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE] " +
  "[--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE] [--wait-timeout SEC] [--tool-timeout SEC]\n" +
  "       wf-codex --limit NAME[,NAME…] [--cwd DIR]\n" +
  "       wf-codex --limit-mode [--cwd DIR]\n" +
  "       wf-codex --wait-reset NAME[,NAME…] [--max-wait SEC] [--cwd DIR]\n";

/** The default longest MCP call: a `transition` that runs a worker session's gate. */
const DEFAULT_TOOL_TIMEOUT_SEC = 7200;

/** The plugin root: the directory above `build/`, where wf-run and the hooks live. */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface CodexCliOptions {
  /** The accounts to try, in order (`--account a,b`). */
  readonly accounts: readonly string[];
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
  /** `--limit-mode`: print `codex.when_all_limited` and exit. */
  readonly limitMode: boolean;
  /** `--wait-reset`: sleep until the earliest reset of the chain (at most `maxWaitSec`) and exit. */
  readonly waitReset: boolean;
  readonly maxWaitSec?: number;
}

/** `a,b` as an ordered list of account names: each a well-formed name, none twice; throws naming the bad one. */
export function parseAccountChain(raw: string): string[] {
  const names = raw.split(",").map(n => n.trim());
  for (const n of names) {
    const ok = CodexAccountSchema.safeParse(n);
    if (!ok.success) throw new Error(`account "${n}" in "${raw}": ${ok.error.issues[0].message}`);
  }
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup !== undefined) throw new Error(`account "${dup}" appears twice in "${raw}"`);
  return names;
}

/** The argv of wf-codex, checked; throws with the reason. */
export function parseCodexArgs(argv: readonly string[], cwd: string): CodexCliOptions {
  let account: string | undefined;
  let limitOnly = false;
  let limitMode = false;
  let waitReset = false;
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
      case "--limit-mode":
        limitMode = true;
        break;
      case "--wait-reset":
        account = value();
        waitReset = true;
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
      case "--max-wait":
        o[flag.slice(2)] = value();
        break;
      default:
        throw new Error(`unknown argument ${flag}`);
    }
  }
  if (!account && !limitMode) throw new Error("--account (or --limit) is required");
  const secs = (name: string): number | undefined => {
    if (o[name] === undefined) return undefined;
    const n = Number(o[name]);
    if (!Number.isInteger(n) || n <= 0)
      throw new Error(`--${name}: a whole number of seconds, got ${o[name]}`);
    return n;
  };
  const opts: CodexCliOptions = {
    accounts: account ? parseAccountChain(account) : [],
    limitOnly,
    limitMode,
    waitReset,
    ...(secs("max-wait") !== undefined ? { maxWaitSec: secs("max-wait") } : {}),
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
  if (limitOnly || limitMode || waitReset) return opts;
  if (!opts.model || codexModelId(opts.model) === "") throw new Error("--model is required");
  if (!opts.effort) throw new Error("--effort is required");
  if ((opts.prompt === undefined) === (opts.promptFile === undefined))
    throw new Error("give exactly one of --prompt and --prompt-file");
  return opts;
}

/** The last limit line an account hit, kept beside its record so `--limit` answers even with no reset read. */
const lastLimitFile = (poolDir: string, account: string): string =>
  limitFile(poolDir, account).replace(/\.limit\.json$/, ".last-limit");

/** `--limit`: the active record's line, else the last limit hit, else a bare line naming the account; a chain's lines `; `-joined. */
export function limitLines(
  poolDir: string,
  accounts: readonly string[],
  now: number = Date.now(),
): string {
  return accounts.map(a => limitLine(poolDir, a, now)).join("; ");
}

function limitLine(poolDir: string, account: string, now: number): string {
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

/** What `--wait-reset` waits when an account of the chain has no recorded reset (a limit Codex did not date). */
export const UNKNOWN_RESET_WAIT_SEC = 900;

/**
 * What `--wait-reset` does for `accounts`: the seconds to sleep and the line it prints. With every account's reset
 * recorded, the whole way to the earliest one in one call (a hold costs the same few workflow transitions whatever the
 * distance), cut only by `maxWaitSec` when given. An account with no active record has no known reset: the sleep is then
 * `UNKNOWN_RESET_WAIT_SEC`, or the earliest recorded reset when that is sooner.
 */
export function waitPlan(
  poolDir: string,
  accounts: readonly string[],
  maxWaitSec: number = Number.POSITIVE_INFINITY,
  now: number = Date.now(),
): { sleepSec: number; line: string } {
  const limits = accounts.flatMap(a => activeLimit(poolDir, a, now) ?? []);
  const undated = limits.length < accounts.length || accounts.length === 0;
  const soonest =
    limits.length > 0
      ? limits.reduce((a, b) => (Date.parse(b.resets_at) < Date.parse(a.resets_at) ? b : a))
      : undefined;
  const toReset =
    soonest === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(1, Math.ceil((Date.parse(soonest.resets_at) - now) / 1000));
  const sleepSec = Math.min(
    maxWaitSec,
    undated ? Math.min(UNKNOWN_RESET_WAIT_SEC, toReset) : toReset,
  );
  const why = undated
    ? `${limitLines(poolDir, accounts, now)} — no reset recorded for every account${soonest ? `, earliest recorded ${soonest.account} ${soonest.resets_at}` : ""}`
    : `every account is limited; ${soonest!.account} resets ${soonest!.resets_at}`;
  return { sleepSec, line: `${why}, waiting ${sleepSec}s` };
}

/** Sleeps `sec` seconds, in steps a timer can hold (a reset days away). */
async function sleepSeconds(sec: number): Promise<void> {
  const STEP_MS = 3_600_000;
  for (let left = sec * 1000; left > 0; left -= STEP_MS)
    await new Promise(resolve => setTimeout(resolve, Math.min(left, STEP_MS)));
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

/** What one attempt on one account came to. */
interface Attempt {
  readonly exit: number;
  readonly limit?: { reason: string; resets_at?: string };
  readonly usage?: TokenUsage;
  readonly parsed: ReturnType<typeof parseExecEvents>;
  readonly rateLimits?: ReturnType<typeof readRollout>["rateLimits"];
  readonly started: number;
}

async function run(opts: CodexCliOptions): Promise<number> {
  const env = process.env;
  const poolDir = resolvePoolDir(env);
  if (opts.limitMode) {
    process.stdout.write(`${projectCodexWhenAllLimited(opts.cwd)}\n`);
    return 0;
  }
  if (opts.waitReset) {
    const plan = waitPlan(poolDir, opts.accounts, opts.maxWaitSec);
    process.stderr.write(`wf-codex: ${plan.line}\n`);
    await sleepSeconds(plan.sleepSec);
    process.stdout.write(`${plan.line}\n`);
    return 0;
  }
  if (opts.limitOnly) {
    process.stdout.write(limitLines(poolDir, opts.accounts) + "\n");
    return 0;
  }
  // Every account of the chain must be a mapped one before any run: a typo in the last never surfaces after a limit.
  const settings = projectCodexAccounts(opts.cwd);
  const homes = new Map(opts.accounts.map(a => [a, accountHome(a, settings)]));
  const brief = opts.prompt ?? fs.readFileSync(opts.promptFile!, "utf8");
  // One events file for the whole stage: each attempt appends to it.
  if (opts.events) fs.writeFileSync(opts.events, "");
  const owner = delegatedOwnerPid(env);
  let args: string[] | undefined;
  const tried: string[] = [];
  let spent = 0;
  let last: { account: string; attempt: Attempt } | undefined;
  for (const account of opts.accounts) {
    const held = activeLimit(poolDir, account);
    if (held) {
      process.stderr.write(`wf-codex: ${limitReason(held)} — no run\n`);
      tried.push(limitReason(held));
      continue;
    }
    if (args === undefined) {
      if (owner === undefined)
        process.stderr.write(
          "wf-codex: WF_OWNER_PID is not set (not run by a workflow exec): the worker's MCP server owns only the sessions it starts\n",
        );
      fs.mkdirSync(poolDir, { recursive: true });
      const addDirs = [...new Set([...gitWriteDirs(opts.cwd), poolDir, ...opts.addDirs])];
      const mcpEnv = mcpEnvOf(env, owner ?? process.ppid);
      args = codexExecArgs({
        model: codexModelId(opts.model!),
        effort: opts.effort!,
        cwd: opts.cwd,
        addDirs,
        pluginRoot: PLUGIN_ROOT,
        mcpEnv,
        mcpEnvVars: mcpEnvVarsOf(env, mcpEnv),
        toolTimeoutSec: opts.toolTimeoutSec,
        ...(opts.lastMessage !== undefined ? { lastMessageFile: opts.lastMessage } : {}),
      });
    }
    const attempt = await attemptOn(account, homes.get(account)!, args, brief, opts, poolDir);
    last = { account, attempt };
    spent += attempt.usage?.total ?? 0;
    if (attempt.limit === undefined) break;
    tried.push(attempt.limit.reason);
  }
  if (last === undefined) {
    // Every account's recorded limit is still ahead: no run at all.
    process.stdout.write(tried.join("; ") + "\n");
    return CODEX_LIMIT_EXIT;
  }
  const { account, attempt } = last;
  const allLimited = attempt.limit !== undefined;
  const exit = allLimited ? CODEX_LIMIT_EXIT : attempt.exit;
  const reason = allLimited ? tried.join("; ") : undefined;
  process.stdout.write(reason !== undefined ? `${reason}\n` : `${spent}\n`);
  if (opts.result)
    fs.writeFileSync(
      opts.result,
      JSON.stringify(
        {
          executor: "codex",
          model: `codex:${codexModelId(opts.model!)}`,
          effort: opts.effort,
          account,
          accounts_limited: tried,
          exit,
          duration_ms: Date.now() - attempt.started,
          thread_id: attempt.parsed.threadId ?? null,
          tokens: attempt.usage
            ? { ...attempt.usage, total: spent }
            : spent > 0
              ? { total: spent }
              : null,
          rate_limits: attempt.rateLimits ?? null,
          limit: reason !== undefined ? { reason, resets_at: attempt.limit?.resets_at } : null,
        },
        null,
        2,
      ) + "\n",
    );
  return exit;
}

/** One `codex exec` of the stage on `account` (its pool lock held through wf-run); a usage limit it hit is recorded. */
async function attemptOn(
  account: string,
  home: string,
  args: readonly string[],
  brief: string,
  opts: CodexCliOptions,
  poolDir: string,
): Promise<Attempt> {
  const env = process.env;
  const model = codexModelId(opts.model!);
  const codexBin = env.WF_CODEX_BIN || "codex";
  const wfRun = [
    path.join(PLUGIN_ROOT, "build", "wf-run.js"),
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
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map(
    sig => [sig, forward(sig)] as const,
  );
  for (const [sig, h] of handlers) process.on(sig, h);
  const chunks: Buffer[] = [];
  const events = opts.events ? fs.createWriteStream(opts.events, { flags: "a" }) : undefined;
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
  for (const [sig, h] of handlers) process.off(sig, h);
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
  return {
    exit,
    ...(limit ? { limit } : {}),
    usage,
    parsed,
    rateLimits: reading.rateLimits,
    started,
  };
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
