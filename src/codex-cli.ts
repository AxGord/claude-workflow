#!/usr/bin/env node
// wf-codex: run one workflow stage on OpenAI Codex CLI instead of a Claude agent.
//   wf-codex (--account NAME[,NAME…] --model codex:<id> --effort LEVEL | --chain JSON)
//            [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE]
//            [--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE]
//            [--wait-timeout SEC] [--tool-timeout SEC] [--attempt-timeout SEC] [--expect-verdict repro|review]
//   wf-codex --limit NAME[,NAME…] [--cwd DIR]
//   wf-codex --failure-mode [--cwd DIR]
//   wf-codex --wait-reset NAME[,NAME…] [--max-wait SEC] [--cwd DIR]
// A run holds the account's pool lock (`codex:<NAME>`, one Codex worker per account) through the shared pool, runs
// `codex exec` in DIR with the account's CODEX_HOME (settings.json `codex.accounts`), a workspace-write
// sandbox, the engine's MCP server (acting for the session's Claude Code process, WF_OWNER_PID) and its
// gates as Codex hooks, and the prompt on stdin. A host supervisor reaps detached children. The pool records
// the attempt for recovery before regranting a dead launcher's account. stdout: the run's total tokens (digits); stderr: one usage
// line. Exit: Codex's own; 76 = the account's usage limit (now, or a recorded reset still ahead: no run),
// recorded with the reset Codex reported; 75 = the account stayed busy past --wait-timeout.
// A chain of accounts (`a,b`) is tried in order: an account whose recorded limit is still ahead is skipped, one that
// hits its limit during the run records it and the same stage runs again on the next; 76 only when every compatible account of
// the chain is limited (stdout: each account's limit line, `; `-joined). With --chain each entry supplies
// its own model and effort and incompatible entries are skipped. The result file names the account and model that ran.
// `--limit NAME` prints the account's limit line (the active record, else the last one hit) and exits 0.
// `--failure-mode` (alias `--limit-mode`) prints `codex.on_failure` (`claude` or `wait`). In wait mode,
// wf-codex skips unsupported accounts, retries transient failures twice total per account, and exits nonzero
// on exhaustion. `--wait-reset NAME,…` is the hold of
// `wait`: it sleeps, in this one call, until the earliest recorded reset of the chain (cut by --max-wait when given; an
// account with no recorded reset: at most 900 s), prints what it waited for and exits 0, so the stage is run again.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEX_LIMIT_EXIT,
  CODEX_PREAMBLE,
  accountHome,
  accountLock,
  cachedModelSupport,
  activeLimit,
  codexExecArgs,
  codexModelId,
  findRollout,
  limitFile,
  limitReason,
  limitResetsAt,
  mcpEnvOf,
  mcpEnvVarsOf,
  modelRejection,
  parseExecEvents,
  readRollout,
  recordLimit,
  type CodexRunSpec,
  type TokenUsage,
  usageLimitMessage,
  usageLine,
} from "./codex.js";
import { SUPERVISOR_ENV, reapAttempt } from "./codex-processes.js";
import { CODEX_AGENT_TYPE_ENV } from "./codex-gate.js";
import { delegatedOwnerPid } from "./owner-pid.js";
import { Pool, describeWait, resolvePoolDir } from "./pool.js";
import { commandPriority, FORWARDED, runCommand } from "./pool-command.js";
import { projectCodexAccounts, projectCodexWhenAllLimited } from "./project-settings.js";
import { CodexAccountSchema, CodexChainSchema, type CodexChain } from "./types.js";

const USAGE =
  "usage: wf-codex (--account NAME[,NAME…] --model codex:<id> --effort LEVEL | --chain JSON) [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE] " +
  "[--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE] [--wait-timeout SEC] [--tool-timeout SEC] [--attempt-timeout SEC] [--expect-verdict repro|review]\n" +
  "       wf-codex --limit NAME[,NAME…] [--cwd DIR]\n" +
  "       wf-codex --failure-mode [--cwd DIR]\n" +
  "       wf-codex --wait-reset NAME[,NAME…] [--max-wait SEC] [--cwd DIR]\n";

/** The default longest MCP call: a `transition` that runs a worker session's gate. */
const DEFAULT_TOOL_TIMEOUT_SEC = 7200;
const DEFAULT_ATTEMPT_TIMEOUT_SEC = 10800;
const WAIT_ATTEMPTS_PER_ACCOUNT = 2;

const MONTHS: Readonly<Record<string, number>> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

/** The local reset timestamp in Codex's `try again at Dec 8th, 2026 12:40 AM` limit diagnostic. */
function resetFromLimitMessage(message: string): number | undefined {
  const match =
    /try again at ([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) (\d{1,2}):(\d{2}) (AM|PM)/i.exec(
      message,
    );
  if (!match) return undefined;
  const [, rawMonth, rawDay, rawYear, rawHour, rawMinute, meridiem] = match;
  const month = MONTHS[rawMonth.toLowerCase()];
  const day = Number(rawDay);
  const year = Number(rawYear);
  const hour = Number(rawHour);
  const minute = Number(rawMinute);
  if (month === undefined || hour < 1 || hour > 12 || minute > 59) return undefined;
  const localHour = (hour % 12) + (meridiem.toUpperCase() === "PM" ? 12 : 0);
  const date = new Date(year, month, day, localHour, minute);
  return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day
    ? date.getTime()
    : undefined;
}

/** The plugin root: the directory above `build/`, where wf-run and the hooks live. */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export interface CodexCliOptions {
  /** The accounts to try, in order (`--account a,b`). */
  readonly accounts: readonly string[];
  /** The `--chain` alternative to a shared `--model` and `--effort`. */
  readonly chain?: CodexChain;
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
  readonly attemptTimeoutSec?: number;
  readonly expectVerdict?: "repro" | "review";
  /** `--limit`: print the account's limit line and exit. */
  readonly limitOnly: boolean;
  /** `--failure-mode` or `--limit-mode`: print `codex.on_failure` and exit. */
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
      case "--failure-mode":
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
      case "--chain":
      case "--cwd":
      case "--agent-type":
      case "--prompt":
      case "--prompt-file":
      case "--result":
      case "--last-message":
      case "--events":
      case "--wait-timeout":
      case "--tool-timeout":
      case "--attempt-timeout":
      case "--expect-verdict":
      case "--max-wait":
        o[flag.slice(2)] = value();
        break;
      default:
        throw new Error(`unknown argument ${flag}`);
    }
  }
  let chain: CodexChain | undefined;
  if (o.chain !== undefined) {
    if (account !== undefined || limitMode || o.model !== undefined || o.effort !== undefined)
      throw new Error("--chain replaces --account, --model and --effort for stage runs");
    try {
      chain = CodexChainSchema.parse(JSON.parse(o.chain));
    } catch (err) {
      throw new Error(`--chain: ${(err as Error).message}`, { cause: err });
    }
  }
  if (account === "" && !limitOnly && !waitReset)
    throw new Error(
      "empty Codex account chain: configure codex.stage_bands, codex.default_bands, codex.default_account or one codex.accounts entry in project settings",
    );
  if (!account && !chain && !limitMode)
    throw new Error("--account, --chain or --limit is required");
  const secs = (name: string): number | undefined => {
    if (o[name] === undefined) return undefined;
    const n = Number(o[name]);
    if (!Number.isInteger(n) || n <= 0)
      throw new Error(`--${name}: a whole number of seconds, got ${o[name]}`);
    return n;
  };
  const expectVerdict = o["expect-verdict"];
  if (expectVerdict !== undefined && expectVerdict !== "repro" && expectVerdict !== "review")
    throw new Error("--expect-verdict: expected repro or review");
  if (expectVerdict !== undefined && o["last-message"] === undefined)
    throw new Error("--expect-verdict requires --last-message");
  const attemptTimeoutSec = secs("attempt-timeout");
  if (attemptTimeoutSec !== undefined && attemptTimeoutSec * 1000 > 2_147_483_647)
    throw new Error("--attempt-timeout: seconds exceed the timer range");
  const opts: CodexCliOptions = {
    accounts: chain?.map(entry => entry.account) ?? (account ? parseAccountChain(account) : []),
    ...(chain !== undefined ? { chain } : {}),
    limitOnly,
    limitMode,
    waitReset,
    ...(secs("max-wait") !== undefined ? { maxWaitSec: secs("max-wait") } : {}),
    cwd: path.resolve(cwd, o.cwd ?? "."),
    addDirs,
    ...(attemptTimeoutSec !== undefined ? { attemptTimeoutSec } : {}),
    ...(expectVerdict !== undefined ? { expectVerdict } : {}),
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
  if (!chain) {
    if (!opts.model || codexModelId(opts.model) === "") throw new Error("--model is required");
    if (!opts.effort) throw new Error("--effort is required");
  }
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
  readonly launched: boolean;
  readonly exit: number;
  readonly stderr: string;
  readonly interrupted: boolean;
  readonly limit?: { reason: string; resets_at?: string };
  readonly usage?: TokenUsage;
  readonly parsed: ReturnType<typeof parseExecEvents>;
  readonly rateLimits?: ReturnType<typeof readRollout>["rateLimits"];
  readonly started: number;
}

type LaunchChoice = Pick<CodexRunSpec, "model" | "effort"> & { account: string };

export async function runCodex(opts: CodexCliOptions): Promise<number> {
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
  const wait = projectCodexWhenAllLimited(opts.cwd) === "wait";
  // Validate the entire chain before a worker can run, including accounts behind a limit.
  const settings = projectCodexAccounts(opts.cwd);
  const homes = new Map(opts.accounts.map(a => [a, accountHome(a, settings)]));
  const brief = opts.prompt ?? fs.readFileSync(opts.promptFile!, "utf8");
  if (opts.events) fs.writeFileSync(opts.events, "");
  const owner = delegatedOwnerPid(env);
  const entries =
    opts.chain ??
    opts.accounts.map(account => ({
      account,
      model: opts.model!,
      effort: opts.effort!,
    }));
  const skipIncompatible = wait || opts.chain !== undefined;
  const limited = new Map<string, string>();
  let exit: number | undefined;
  let failed = false;
  let spent = 0;
  let lastRun: (Attempt & { choice: LaunchChoice }) | undefined;
  if (opts.result) fs.rmSync(opts.result, { force: true });
  let launch: Omit<CodexRunSpec, "model" | "effort"> | undefined;
  accounts: for (const entry of entries) {
    const { account } = entry;
    const model = codexModelId(entry.model);
    const choice = { account, model, effort: entry.effort ?? "high" };
    const home = homes.get(account)!;
    if (skipIncompatible && cachedModelSupport(home, model) === false) {
      process.stderr.write(
        `wf-codex: skipping ${account}: model ${model} is absent from models_cache.json\n`,
      );
      continue;
    }
    const held = activeLimit(poolDir, account);
    if (held) {
      process.stderr.write(`wf-codex: ${limitReason(held)} — no run\n`);
      limited.set(account, limitReason(held));
      continue;
    }
    if (launch === undefined) {
      if (owner === undefined)
        process.stderr.write(
          "wf-codex: WF_OWNER_PID is not set (not run by a workflow exec): the worker's MCP server owns only the sessions it starts\n",
        );
      fs.mkdirSync(poolDir, { recursive: true });
      const addDirs = [...new Set([...gitWriteDirs(opts.cwd), poolDir, ...opts.addDirs])];
      const mcpEnv = mcpEnvOf(env, owner ?? process.ppid);
      launch = {
        cwd: opts.cwd,
        addDirs,
        pluginRoot: PLUGIN_ROOT,
        mcpEnv,
        mcpEnvVars: mcpEnvVarsOf(env, mcpEnv),
        toolTimeoutSec: opts.toolTimeoutSec,
        ...(opts.lastMessage !== undefined ? { lastMessageFile: opts.lastMessage } : {}),
      };
    }
    const args = codexExecArgs({ ...launch, model, effort: choice.effort });
    const maxAttempts = wait ? WAIT_ATTEMPTS_PER_ACCOUNT : 1;
    for (let n = 1; n <= maxAttempts; n++) {
      if (skipIncompatible && opts.lastMessage) fs.rmSync(opts.lastMessage, { force: true });
      const attempt = await attemptOn(choice, home, args, brief, opts, poolDir, wait);
      if ("held" in attempt) {
        limited.set(account, attempt.held);
        process.stderr.write(`wf-codex: ${attempt.held} — no run\n`);
        break;
      }
      if (attempt.launched) lastRun = { ...attempt, choice };
      spent += attempt.usage?.total ?? 0;
      if (attempt.interrupted) {
        exit = wait || attempt.exit === 0 || attempt.exit === CODEX_LIMIT_EXIT ? 77 : attempt.exit;
        break accounts;
      }
      if (attempt.limit !== undefined) {
        limited.set(account, attempt.limit.reason);
        continue accounts;
      }
      if (skipIncompatible) {
        const why = attemptFailure(attempt, opts);
        // A terminal turn failure takes precedence even if Codex left a verdict.
        // Recoverable events and stderr only explain an otherwise unsuccessful attempt.
        const rejection =
          modelRejection(attempt.parsed.failures) ??
          (why && modelRejection([...attempt.parsed.errors, ...attempt.stderr.split("\n")]));
        if (rejection !== undefined) {
          process.stderr.write(`wf-codex: skipping ${account}: ${rejection}\n`);
          continue accounts;
        }
        if (wait && why !== undefined) {
          process.stderr.write(`wf-codex: ${account} attempt ${n}/${maxAttempts} failed: ${why}\n`);
          if (n === maxAttempts) failed = true;
          continue;
        }
      }
      // Only a classified usage limit can enter the workflow's limit route.
      exit = attempt.exit === CODEX_LIMIT_EXIT ? 77 : attempt.exit;
      break accounts;
    }
  }
  const held = exit === undefined && !failed && limited.size > 0;
  exit ??= held ? CODEX_LIMIT_EXIT : 77;
  const reasons = [...limited.values()];
  const reason = held ? reasons.join("; ") : undefined;
  if (skipIncompatible && exit !== 0 && !held) {
    const target = opts.chain ? "the chain" : `model ${codexModelId(opts.model!)}`;
    process.stderr.write(`wf-codex: no usable Codex account for ${target}\n`);
  }
  process.stdout.write(reason !== undefined ? `${reason}\n` : `${spent}\n`);
  if (opts.result) {
    const launched = lastRun?.choice;
    const tmp = `${opts.result}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          executor: "codex",
          model: launched ? `codex:${launched.model}` : null,
          effort: launched?.effort ?? null,
          account: launched?.account ?? null,
          accounts_limited: reasons,
          ...(held ? { limited_accounts: [...limited.keys()] } : {}),
          exit,
          duration_ms: lastRun === undefined ? 0 : Date.now() - lastRun.started,
          thread_id: lastRun?.parsed.threadId ?? null,
          tokens: lastRun?.usage
            ? { ...lastRun.usage, total: spent }
            : spent > 0
              ? { total: spent }
              : null,
          rate_limits: lastRun?.rateLimits ?? null,
          limit: reason !== undefined ? { reason, resets_at: lastRun?.limit?.resets_at } : null,
        },
        null,
        2,
      ) + "\n",
    );
    fs.renameSync(tmp, opts.result);
  }
  return exit;
}

/** Report what failed, including an empty or malformed stage verdict after a clean exit. */
function attemptFailure(attempt: Attempt, opts: CodexCliOptions): string | undefined {
  if (attempt.exit !== 0) {
    const detail =
      attempt.parsed.failures.at(-1) ??
      attempt.parsed.errors.at(-1) ??
      attempt.stderr.trim().split("\n").at(-1)?.trim();
    return `Codex exited ${attempt.exit}${detail ? `: ${detail}` : ""}`;
  }
  if (!opts.lastMessage) return undefined;
  let last: string;
  try {
    last = fs.readFileSync(opts.lastMessage, "utf8").trimEnd();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    last = "";
  }
  if (!last) return "no usable final message";
  switch (opts.expectVerdict) {
    case "repro": {
      const verdict = last
        .split("\n")
        .reverse()
        .find(line => /^REPRO-(READY|UNTESTABLE|NONE)/.test(line));
      if (!verdict || (verdict.startsWith("REPRO-READY") && !/test=[^ ]+/.test(verdict)))
        return "missing reproduction verdict or REPRO-READY test path";
      break;
    }
    case "review":
      if (!/^(VERDICT +)?(MERGE|FIXES)/m.test(last) && !/(^|[^A-Za-z])MERGE[.\s]*$/.test(last))
        return "missing review verdict";
      break;
    case undefined:
      break;
  }
  return undefined;
}

/** Check the limit, launch and publish any new limit under the same account lease. */
async function attemptOn(
  choice: LaunchChoice,
  home: string,
  args: readonly string[],
  brief: string,
  opts: CodexCliOptions,
  poolDir: string,
  wait: boolean,
): Promise<Attempt | { held: string }> {
  const { account } = choice;
  const started = Date.now();
  const priority = commandPriority(opts.cwd) ?? { priority: 0 };
  const ac = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => ac.abort(signal);
  for (const sig of FORWARDED) process.on(sig, interrupt);
  const stderrLines = (line: string) => {
    process.stderr.write(line);
    stderr = (stderr + line).slice(-8192);
  };
  let stderr = "";
  const chunks: Buffer[] = [];
  let code = 1;
  let cpuMs: number | undefined;
  const waitSec = opts.waitTimeoutSec ?? (wait ? DEFAULT_ATTEMPT_TIMEOUT_SEC : undefined);
  try {
    const attemptId = randomUUID();
    const pool = new Pool(poolDir);
    const got = await pool.acquire(
      {
        threads: 0,
        locks: [accountLock(account)],
        cwd: opts.cwd,
        ...priority,
        label: `codex ${account}`,
        sessionId: process.env.WF_SESSION_ID,
        ownsGroup: true,
        codexAttempt: attemptId,
      },
      {
        signal: ac.signal,
        waitTimeoutMs: waitSec === undefined ? undefined : waitSec * 1000,
        onProgress: (self, view) => stderrLines(describeWait(self, view) + "\n"),
      },
    );
    if (got.status !== "granted") {
      const interrupted = got.status === "aborted";
      if (!interrupted) stderrLines(`wf-codex: account ${account} stayed busy past ${waitSec}s\n`);
      return {
        launched: false,
        started,
        exit: interrupted ? 128 + os.constants.signals[ac.signal.reason as NodeJS.Signals] : 75,
        interrupted,
        parsed: parseExecEvents(""),
        stderr,
      };
    }
    const { lease } = got;
    let cleanupFailed = false;
    try {
      const held = activeLimit(poolDir, account);
      if (held) return { held: limitReason(held) };
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        CODEX_HOME: home,
        [SUPERVISOR_ENV]: attemptId,
      };
      delete env.WF_CODEX_ATTEMPT;
      if (opts.agentType) env[CODEX_AGENT_TYPE_ENV] = opts.agentType;
      else delete env[CODEX_AGENT_TYPE_ENV];
      const pending = opts.result && `${opts.result}.${attemptId}.tmp`;
      const events = opts.events ? fs.openSync(opts.events, "a") : undefined;
      try {
        delete env.WF_CODEX_LAUNCH_RESULT;
        if (pending) {
          fs.writeFileSync(
            pending,
            JSON.stringify({ ...choice, model: `codex:${choice.model}`, running: true }),
          );
          env.WF_CODEX_LAUNCH_RESULT = opts.result;
        }
        ({ code, cpuMs } = await runCommand(
          "python3",
          [
            path.join(PLUGIN_ROOT, "scripts/codex-supervise.py"),
            process.env.WF_CODEX_BIN || "codex",
            ...args,
          ],
          {
            ...priority,
            runTimeoutSec:
              opts.attemptTimeoutSec ?? (wait ? DEFAULT_ATTEMPT_TIMEOUT_SEC : undefined),
          },
          lease.threads,
          pgid => lease.attach(pgid),
          true,
          {
            cwd: opts.cwd,
            env,
            input: CODEX_PREAMBLE + brief,
            afterExit: async () => {
              try {
                await reapAttempt(attemptId);
              } catch (error) {
                cleanupFailed = true;
                throw error;
              }
            },
            stderr: stderrLines,
            stdout: chunk => {
              chunks.push(chunk);
              if (events !== undefined) fs.writeSync(events, chunk);
            },
          },
        ));
        const launched = !pending || !fs.existsSync(pending);
        return finishAttempt(
          choice,
          home,
          poolDir,
          started,
          code,
          chunks,
          stderr,
          ac.signal.aborted,
          launched,
        );
      } finally {
        if (pending) fs.rmSync(pending, { force: true });
        if (events !== undefined) fs.closeSync(events);
      }
    } finally {
      if (!cleanupFailed) await lease.release({ failed: code !== 0, cpuMs });
    }
  } finally {
    for (const sig of FORWARDED) process.off(sig, interrupt);
  }
}

function finishAttempt(
  { account, model, effort }: LaunchChoice,
  home: string,
  poolDir: string,
  started: number,
  code: number,
  chunks: Buffer[],
  stderr: string,
  interrupted: boolean,
  launched: boolean,
): Attempt {
  const parsed = parseExecEvents(Buffer.concat(chunks).toString("utf8"));
  const rollout = parsed.threadId ? findRollout(home, parsed.threadId) : undefined;
  const reading = rollout ? readRollout(rollout) : {};
  const usage = reading.usage ?? parsed.usage;
  const line = usageLine(usage, reading.rateLimits);
  const limitMsg = usageLimitMessage(parsed, code);
  let exit = code;
  let limit: { reason: string; resets_at?: string } | undefined;
  if (limitMsg !== undefined) {
    const resetFromRollout = limitResetsAt(reading.rateLimits);
    const resetsAt =
      resetFromRollout === undefined ? resetFromLimitMessage(limitMsg) : resetFromRollout * 1000;
    const at = new Date().toISOString();
    if (resetsAt !== undefined) {
      const rec = {
        account,
        reason: limitMsg,
        resets_at: new Date(resetsAt).toISOString(),
        at,
      };
      recordLimit(poolDir, rec);
      limit = { reason: limitReason(rec), resets_at: rec.resets_at };
    } else limit = { reason: `codex ${account} usage limit (reset not reported): ${limitMsg}` };
    fs.mkdirSync(path.dirname(lastLimitFile(poolDir, account)), { recursive: true });
    fs.writeFileSync(lastLimitFile(poolDir, account), limit.reason + "\n");
    exit = CODEX_LIMIT_EXIT;
  }
  if (launched)
    process.stderr.write(
      `wf-codex: codex:${model}/${effort}@${account} exit ${exit}${limit ? ` (${limit.reason})` : ""}${line ? `; ${line}` : ""}\n`,
    );
  return {
    launched,
    exit,
    stderr,
    interrupted,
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
    process.exit(await runCodex(opts));
  } catch (err) {
    process.stderr.write(`wf-codex: ${(err as Error).message}\n`);
    process.exit(2);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  void main();
