#!/usr/bin/env node
// wf-codex: run one workflow stage outside this Claude Code process: on OpenAI Codex CLI, or as a headless `claude`
// on another Claude account of the user. One owner for both: the lease, the supervisor, the retries and the records.
//   wf-codex (--account NAME[,NAME…] --model codex:<id> --effort LEVEL | --chain JSON)
//            [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE]
//            [--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE]
//            [--wait-timeout SEC] [--tool-timeout SEC] [--attempt-timeout SEC] [--expect-verdict repro|review]
//            [--probe-until ISO] [--image ABS_PATH]…
//   wf-codex --account NAME --model claude:<model> --effort LEVEL [--resume ID] [the flags above but --image, --chain]
//   wf-codex --failure-mode [--model MODEL] [--cwd DIR]
//   wf-codex --wait-reset ISO
//   wf-codex judge --images P1,P2,… --brief FILE --out FILE [--account NAME[,NAME…]] [--model codex:<id>] [--effort LEVEL]
//            [--cwd DIR] [--wait-timeout SEC] [--attempt-timeout SEC] [--events FILE] [--context SESSION:KEY]
// The pool serializes runs for each account and grants the first available lock in preference order.
// The launcher excludes accounts limited in this run. Exit 76 reports those limits and the earliest reset.
// In wait mode every entry must answer with a limit before exit 76.
// A `claude:` model names one account of `claude.accounts` and always waits: its stage never moves to another account.
// `--add-dir` grants it nothing (the account's own settings say what it may touch), and exit 78 names the call those
// settings refused. `--resume` goes on with a conversation of that account; a second attempt starts a new one.
// `judge` is a shadow look: it never routes and never waits on a limit. It writes MATCH or MISMATCH, else
// `SKIPPED: <reason>`, as the first line of --out and exits 0 whatever Codex did.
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
  cachedServiceTierSupport,
  codexExecArgs,
  findRollout,
  limitResetsAt,
  mcpEnvOf,
  mcpEnvVarsOf,
  modelRejection,
  parseExecEvents,
  readRollout,
  type CodexRunSpec,
  type StageExecutor,
  type StageReading,
  usageLimitMessage,
  usageLine,
} from "./codex.js";
import { CLAUDE_DENIED_EXIT, CLAUDE_EXECUTOR } from "./claude-cli.js";
import {
  SUPERVISOR_ENV,
  SUPERVISOR_PARENT_ENV,
  SUPERVISOR_POOL_ENV,
  reapAttempt,
} from "./codex-processes.js";
import { CODEX_AGENT_TYPE_ENV } from "./codex-gate.js";
import { delegatedOwnerPid } from "./owner-pid.js";
import { withExternalResult } from "./detached-result.js";
import { Storage } from "./storage.js";
import { stateDir } from "./workflow-dirs.js";
import { Pool, describeWait, resolvePoolDir } from "./pool.js";
import { commandPriority, FORWARDED, runCommand } from "./pool-command.js";
import { DEFAULT_CODEX_BANDS, isAccountModel } from "./model-table.js";
import {
  projectCodexAccounts,
  projectCodexWhenAllLimited,
  projectDefaultCodexAccounts,
} from "./project-settings.js";
import {
  CODEX_MODEL_PREFIX,
  CodexAccountSchema,
  CodexLaunchChainSchema,
  type CodexChain,
} from "./types.js";

const USAGE =
  "usage: wf-codex (--account NAME[,NAME…] --model codex:<id> --effort LEVEL | --chain JSON) [--cwd DIR] [--add-dir DIR]… [--agent-type TYPE] " +
  "[--prompt TEXT | --prompt-file FILE] [--result FILE] [--last-message FILE] [--events FILE] [--wait-timeout SEC] [--tool-timeout SEC] [--attempt-timeout SEC] [--expect-verdict repro|review] [--probe-until ISO] [--image ABS_PATH]…\n" +
  "       wf-codex --account NAME --model claude:<model> --effort LEVEL [--resume ID] [the flags above but --image, --chain]\n" +
  "       wf-codex --failure-mode [--model MODEL] [--cwd DIR]\n" +
  "       wf-codex --wait-reset ISO\n" +
  "       wf-codex judge --images P1,P2,… --brief FILE --out FILE [--account NAME[,NAME…]] [--model codex:<id>] [--effort LEVEL] [--cwd DIR] [--wait-timeout SEC] [--attempt-timeout SEC] [--events FILE] [--context SESSION:KEY]\n";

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
  readonly explicitRow?: boolean;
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
  /** `--resume`: the conversation of the account a `claude:` run goes on with. */
  readonly resume?: string;
  /** `--failure-mode` or `--limit-mode`: print `codex.on_failure` (`wait` for a `claude:` model) and exit. */
  readonly limitMode: boolean;
  /** `--wait-reset`: sleep until this run's reset timestamp. */
  readonly waitReset?: number;
  /** `--probe-until`: stop probing at this reset and let the workflow retry the stage. */
  readonly probeUntil?: number;
  /** `--image`: absolute paths of existing images, passed to Codex with the prompt. */
  readonly images: readonly string[];
  /** A shadow look (`judge`): the brief is the whole prompt, and a limit is never waited on. */
  readonly shadow?: boolean;
}

/** `paths` checked as images Codex can read: each absolute and an existing file; throws naming the first that is not. */
export function checkImages(paths: readonly string[], flag = "--image"): readonly string[] {
  for (const p of paths) {
    if (!path.isAbsolute(p)) throw new Error(`${flag} "${p}": not an absolute path`);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(p);
    } catch {
      stat = undefined;
    }
    if (!stat) throw new Error(`${flag} "${p}": no such file`);
    if (!stat.isFile()) throw new Error(`${flag} "${p}": not a file`);
  }
  return paths;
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
  let limitMode = false;
  let waitReset: number | undefined;
  const o: Record<string, string> = {};
  const addDirs: string[] = [];
  const images: string[] = [];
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
      case "--failure-mode":
      case "--limit-mode":
        limitMode = true;
        break;
      case "--wait-reset":
        waitReset = Date.parse(value());
        if (!Number.isFinite(waitReset)) throw new Error("--wait-reset requires a reset timestamp");
        break;
      case "--add-dir":
        addDirs.push(path.resolve(cwd, value()));
        break;
      case "--image":
        images.push(value());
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
      case "--probe-until":
      case "--resume":
        o[flag.slice(2)] = value();
        break;
      default:
        throw new Error(`unknown argument ${flag}`);
    }
  }
  let launchChain: ReturnType<typeof CodexLaunchChainSchema.parse> | undefined;
  if (o.chain !== undefined) {
    if (
      account !== undefined ||
      limitMode ||
      waitReset !== undefined ||
      o.model !== undefined ||
      o.effort !== undefined
    )
      throw new Error("--chain replaces --account, --model and --effort for stage runs");
    try {
      launchChain = CodexLaunchChainSchema.parse(JSON.parse(o.chain));
    } catch (err) {
      throw new Error(`--chain: ${(err as Error).message}`, { cause: err });
    }
  }
  if (account === "")
    throw new Error(
      "empty Codex account chain: configure codex.stage_bands, codex.default_bands, codex.default_account or one codex.accounts entry in the project’s settings.yaml or settings.local.yaml",
    );
  if (!account && !launchChain && !limitMode && waitReset === undefined)
    throw new Error("--account, --chain, --failure-mode or --wait-reset is required");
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
  const probeUntil = o["probe-until"] === undefined ? undefined : Date.parse(o["probe-until"]);
  if (
    probeUntil !== undefined &&
    (!Number.isFinite(probeUntil) || limitMode || waitReset !== undefined)
  )
    throw new Error("--probe-until requires a reset timestamp and an account or chain run");
  const opts: CodexCliOptions = {
    accounts:
      launchChain?.chain.map(entry => entry.account) ?? (account ? parseAccountChain(account) : []),
    ...launchChain,
    limitMode,
    ...(waitReset !== undefined ? { waitReset } : {}),
    ...(probeUntil !== undefined ? { probeUntil } : {}),
    cwd: path.resolve(cwd, o.cwd ?? "."),
    addDirs,
    images: limitMode || waitReset !== undefined ? images : checkImages(images),
    ...(attemptTimeoutSec !== undefined ? { attemptTimeoutSec } : {}),
    ...(expectVerdict !== undefined ? { expectVerdict } : {}),
    toolTimeoutSec: secs("tool-timeout") ?? DEFAULT_TOOL_TIMEOUT_SEC,
    ...(o.model !== undefined ? { model: o.model } : {}),
    ...(o.effort !== undefined ? { effort: o.effort } : {}),
    ...(o.resume ? { resume: o.resume } : {}),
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
  if (limitMode || waitReset !== undefined) return opts;
  if (!launchChain) {
    if (!opts.model || modelIdOn(executorOf(opts), opts.model) === "")
      throw new Error("--model is required");
    if (!opts.effort) throw new Error("--effort is required");
  }
  if (isAccountModel(opts.model)) {
    if (opts.accounts.length > 1)
      throw new Error("a claude: model runs on one account: a limited stage waits for its reset");
    if (images.length > 0) throw new Error("--image is for a codex: model");
  } else if (opts.resume !== undefined) throw new Error("--resume is for a claude: model");
  if ((opts.prompt === undefined) === (opts.promptFile === undefined))
    throw new Error("give exactly one of --prompt and --prompt-file");
  return opts;
}

/** Sleep to the reported deadline, including resets beyond Node's timer range. */
async function sleepUntil(deadline: number): Promise<void> {
  const maxDelay = 2_147_483_647;
  for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now())
    await new Promise(resolve => setTimeout(resolve, Math.min(left, maxDelay)));
}

interface LimitAnswer {
  readonly reason: string;
  readonly resets_at?: string;
}

function earliestReset(limits: Iterable<LimitAnswer>): string | undefined {
  let earliest: string | undefined;
  for (const { resets_at } of limits)
    if (resets_at !== undefined && (earliest === undefined || resets_at < earliest))
      earliest = resets_at;
  return earliest;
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
        timeout: 10_000,
        killSignal: "SIGKILL",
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
  readonly choice?: LaunchChoice;
  readonly accountReason?: string;
  readonly exit: number;
  readonly stderr: string;
  readonly interrupted: boolean;
  readonly limit?: LimitAnswer;
  readonly reading: StageReading;
  readonly started: number;
}

/** A run that never started read nothing. */
const NO_READING: StageReading = { failures: [], errors: [] };

type LaunchChoice = Pick<CodexRunSpec, "model" | "effort" | "service_tier"> & { account: string };

/** Codex's own records of a run: the event stream, and the rollout of its thread under the account's home. */
function readCodexRun(stdout: string, exitCode: number, home: string): StageReading {
  const parsed = parseExecEvents(stdout);
  const rollout = parsed.threadId ? findRollout(home, parsed.threadId) : undefined;
  const reading = rollout ? readRollout(rollout) : {};
  const message =
    usageLimitMessage(parsed, exitCode) ??
    (exitCode !== 0 && reading.rateLimits?.reachedType
      ? reading.rateLimits.reachedType
      : undefined);
  const reset = message === undefined ? undefined : limitResetsAt(reading.rateLimits);
  const resetsAt =
    message === undefined
      ? undefined
      : reset === undefined
        ? resetFromLimitMessage(message)
        : reset * 1000;
  return {
    ...parsed,
    usage: reading.usage ?? parsed.usage,
    rateLimits: reading.rateLimits,
    ...(message !== undefined
      ? { limit: { message, ...(resetsAt !== undefined ? { resetsAt } : {}) } }
      : {}),
  };
}

const CODEX_CLI: StageExecutor = {
  name: "codex",
  prefix: CODEX_MODEL_PREFIX,
  bin: env => env.WF_CODEX_BIN || "codex",
  homes: (cwd, accounts) => {
    const settings = projectCodexAccounts(cwd);
    return new Map(accounts.map(a => [a, accountHome(a, settings)]));
  },
  lock: accountLock,
  preamble: CODEX_PREAMBLE,
  args: codexExecArgs,
  env: (base, home, agentType) => {
    const env: NodeJS.ProcessEnv = { ...base, CODEX_HOME: home };
    if (agentType) env[CODEX_AGENT_TYPE_ENV] = agentType;
    else delete env[CODEX_AGENT_TYPE_ENV];
    return env;
  },
  read: readCodexRun,
};

/** The CLI a run's model names; a chain is Codex's. */
function executorOf(opts: Pick<CodexCliOptions, "model">): StageExecutor {
  return isAccountModel(opts.model) ? CLAUDE_EXECUTOR : CODEX_CLI;
}

/** The model id as that CLI takes it: without the executor's prefix. */
function modelIdOn(executor: StageExecutor, model: string): string {
  return model.startsWith(executor.prefix) ? model.slice(executor.prefix.length) : model;
}

export async function runCodex(opts: CodexCliOptions): Promise<number> {
  const env = process.env;
  const poolDir = resolvePoolDir(env);
  const executor = executorOf(opts);
  const onClaude = executor.name === "claude";
  if (opts.limitMode) {
    process.stdout.write(`${onClaude ? "wait" : projectCodexWhenAllLimited(opts.cwd)}\n`);
    return 0;
  }
  if (opts.waitReset !== undefined) {
    await sleepUntil(opts.waitReset);
    return 0;
  }
  // A shadow look never holds a task on a limit, whatever the project says.
  const wait = onClaude || (!opts.shadow && projectCodexWhenAllLimited(opts.cwd) === "wait");
  // Validate the entire chain before launching any entry.
  const homes = executor.homes(opts.cwd, opts.accounts);
  const runId = randomUUID().slice(0, 8);
  const lockOf = (account: string): string => executor.lock(account, runId);
  const brief = opts.prompt ?? fs.readFileSync(opts.promptFile!, "utf8");
  if (opts.events) fs.writeFileSync(opts.events, "");
  const owner = delegatedOwnerPid(env);
  const entries =
    opts.chain ??
    opts.accounts.map(account => ({
      account,
      model: opts.model!,
      effort: opts.effort!,
      service_tier: undefined,
    }));
  const skipIncompatible =
    wait || opts.shadow === true || (opts.chain !== undefined && !opts.explicitRow);
  const limited = new Map<string, LimitAnswer>();
  let exit: number | undefined;
  let failed = false;
  let spent = 0;
  let cost: number | undefined;
  let resume = opts.resume;
  let lastRun: (Attempt & { choice: LaunchChoice }) | undefined;
  if (opts.result) fs.rmSync(opts.result, { force: true });
  const remaining = new Map<string, LaunchChoice>();
  for (const entry of entries) {
    const { account } = entry;
    const model = modelIdOn(executor, entry.model);
    if (!onClaude && skipIncompatible && cachedModelSupport(homes.get(account)!, model) === false) {
      process.stderr.write(
        `wf-codex: skipping ${account}: model ${model} is absent from models_cache.json\n`,
      );
      continue;
    }
    const { service_tier } = entry;
    remaining.set(lockOf(account), {
      account,
      model,
      effort: entry.effort ?? "high",
      service_tier,
    });
  }
  const retries = new Map<string, number>();
  const maxAttempts = wait ? WAIT_ATTEMPTS_PER_ACCOUNT : 1;
  let launch: Omit<CodexRunSpec, keyof LaunchChoice> | undefined;
  while (remaining.size > 0) {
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
        ...(opts.images.length > 0 ? { images: opts.images } : {}),
        ...(opts.lastMessage !== undefined ? { lastMessageFile: opts.lastMessage } : {}),
        ...(opts.agentType ? { agentType: opts.agentType } : {}),
      };
    }
    if (opts.probeUntil !== undefined && Date.now() >= opts.probeUntil) return 0;
    if (skipIncompatible && opts.lastMessage) fs.rmSync(opts.lastMessage, { force: true });
    const attempt = await attemptOn(
      executor,
      remaining,
      homes,
      { ...launch, ...(resume !== undefined ? { resume } : {}) },
      brief,
      opts,
      poolDir,
      wait,
      limited,
    );
    if (opts.probeUntil !== undefined && Date.now() >= opts.probeUntil) return 0;
    const { choice } = attempt;
    if (attempt.launched && choice) {
      lastRun = { ...attempt, choice };
      // The brief is whole on its own: a conversation that is gone, or broke the run, is not asked twice.
      resume = undefined;
    }
    spent += attempt.reading.usage?.total ?? 0;
    if (attempt.reading.costUsd !== undefined) cost = (cost ?? 0) + attempt.reading.costUsd;
    if (attempt.interrupted) {
      exit = wait || attempt.exit === 0 || attempt.exit === CODEX_LIMIT_EXIT ? 77 : attempt.exit;
      break;
    }
    if (!choice) {
      if (wait && attempt.exit === 75) {
        // Every eligible lock used one attempt during the shared wait window.
        for (const lock of remaining.keys()) {
          const n = (retries.get(lock) ?? 0) + 1;
          retries.set(lock, n);
          if (n === maxAttempts) {
            failed = true;
            remaining.delete(lock);
          }
        }
        continue;
      }
      exit = wait ? 77 : attempt.exit;
      break;
    }
    const { account } = choice;
    if (attempt.limit !== undefined) {
      limited.set(account, attempt.limit);
      remaining.delete(lockOf(account));
      continue;
    }
    if (attempt.exit === CLAUDE_DENIED_EXIT && attempt.reading.denied) {
      process.stderr.write(
        `wf-codex: BLOCKED: permission refused on Claude account ${account}: ${attempt.reading.denied.join("; ")}\n`,
      );
      exit = CLAUDE_DENIED_EXIT;
      break;
    }
    if (skipIncompatible) {
      const why = attemptFailure(executor, attempt, opts);
      // A terminal turn failure takes precedence even if Codex left a verdict.
      // Recoverable events and stderr only explain an otherwise unsuccessful attempt.
      const rejection =
        modelRejection(attempt.reading.failures) ??
        (why && modelRejection([...attempt.reading.errors, ...attempt.stderr.split("\n")]));
      if (rejection !== undefined) {
        process.stderr.write(`wf-codex: skipping ${account}: ${rejection}\n`);
        remaining.delete(lockOf(account));
        continue;
      }
      if (wait && why !== undefined) {
        const lock = lockOf(account);
        const n = (retries.get(lock) ?? 0) + 1;
        retries.set(lock, n);
        process.stderr.write(`wf-codex: ${account} attempt ${n}/${maxAttempts} failed: ${why}\n`);
        if (n === maxAttempts) {
          failed = true;
          remaining.delete(lock);
        }
        continue;
      }
    }
    // Only a classified usage limit can enter the workflow's limit route.
    exit = attempt.exit === CODEX_LIMIT_EXIT ? 77 : attempt.exit;
    break;
  }
  const allLimited = limited.size === entries.length;
  const held = exit === undefined && !failed && limited.size > 0 && (!wait || allLimited);
  exit ??= held ? CODEX_LIMIT_EXIT : 77;
  const reasons = [...limited.values()].map(limit => limit.reason);
  const reset = earliestReset(limited.values());
  const reason = held ? reasons.join("; ") : undefined;
  if (skipIncompatible && exit !== 0 && exit !== CLAUDE_DENIED_EXIT && !held) {
    const target = opts.chain ? "the chain" : `model ${modelIdOn(executor, opts.model!)}`;
    process.stderr.write(
      onClaude
        ? `wf-codex: the stage did not complete on Claude account ${opts.accounts[0]} (${target})\n`
        : `wf-codex: no usable Codex account for ${target}\n`,
    );
  }
  process.stdout.write(reason !== undefined ? `${reason}\n` : `${spent}\n`);
  if (opts.result) {
    const launched = lastRun?.choice;
    const tmp = `${opts.result}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify(
        {
          executor: executor.name,
          model: launched ? `${executor.prefix}${launched.model}` : null,
          effort: launched?.effort ?? null,
          ...(launched?.service_tier !== undefined ? { service_tier: launched.service_tier } : {}),
          account: launched?.account ?? null,
          account_reason: lastRun?.accountReason ?? null,
          accounts_limited: reasons,
          ...(held
            ? {
                all_accounts_limited: allLimited,
                limited_accounts: [...limited.keys()],
                limit_answers: [...limited].map(([account, answer]) => ({ account, ...answer })),
              }
            : {}),
          exit,
          duration_ms: lastRun === undefined ? 0 : Date.now() - lastRun.started,
          thread_id: lastRun?.reading.threadId ?? null,
          tokens: lastRun?.reading.usage
            ? { ...lastRun.reading.usage, total: spent }
            : spent > 0
              ? { total: spent }
              : null,
          ...(cost !== undefined ? { cost_usd: cost } : {}),
          ...(lastRun?.reading.denied ? { denied: lastRun.reading.denied } : {}),
          rate_limits: lastRun?.reading.rateLimits ?? null,
          // A shadow look has no workflow to read stderr: it records why the last attempt failed.
          ...(opts.shadow
            ? { failure: (lastRun && attemptFailure(executor, lastRun, opts)) ?? null }
            : {}),
          limit: reason !== undefined ? { reason, resets_at: reset } : null,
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
function attemptFailure(
  executor: StageExecutor,
  attempt: Attempt,
  opts: CodexCliOptions,
): string | undefined {
  if (attempt.exit !== 0) {
    const detail =
      attempt.reading.failures.at(-1) ??
      attempt.reading.errors.at(-1) ??
      attempt.stderr.trim().split("\n").at(-1)?.trim();
    const cli = executor.name === "claude" ? "Claude" : "Codex";
    return `${cli} exited ${attempt.exit}${detail ? `: ${detail}` : ""}`;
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

/** Lease one eligible account and hold it through launch, result collection and cleanup. */
async function attemptOn(
  executor: StageExecutor,
  choices: ReadonlyMap<string, LaunchChoice>,
  homes: ReadonlyMap<string, string>,
  launch: Omit<CodexRunSpec, keyof LaunchChoice>,
  brief: string,
  opts: CodexCliOptions,
  poolDir: string,
  wait: boolean,
  limited: ReadonlyMap<string, LimitAnswer>,
): Promise<Attempt> {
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
  const waitTimeoutMs = boundedByReset(
    waitSec === undefined ? undefined : waitSec * 1000,
    opts.probeUntil,
  );
  try {
    const attemptId = randomUUID();
    const pool = new Pool(poolDir);
    const limitNote = limited.size > 0 ? ` (limited: ${[...limited.keys()].join(", ")})` : "";
    const got = await pool.acquire(
      {
        threads: 0,
        locks: [...choices.keys()],
        chooseLock: true,
        cwd: opts.cwd,
        ...priority,
        label: `${executor.name}${limitNote}`,
        sessionId: process.env.WF_SESSION_ID,
        ownsGroup: true,
        codexAttempt: attemptId,
      },
      {
        signal: ac.signal,
        waitTimeoutMs,
        onProgress: (self, view) => stderrLines(describeWait(self, view) + "\n"),
      },
    );
    if (got.status !== "granted") {
      const interrupted = got.status === "aborted";
      if (!interrupted)
        stderrLines(
          `wf-codex: no eligible account became free (${[...choices.values()].map(c => c.account).join(", ")})\n`,
        );
      return {
        launched: false,
        started,
        exit: interrupted ? 128 + os.constants.signals[ac.signal.reason as NodeJS.Signals] : 75,
        interrupted,
        reading: NO_READING,
        stderr,
      };
    }
    const { lease } = got;
    let cleanupFailed = false;
    try {
      const choice = choices.get(lease.entry.locks![0])!;
      const { account, model, service_tier } = choice;
      const home = homes.get(account)!;
      const accountReason = `${lease.entry.lock_choice_reason}${limitNote}`;
      const args = executor.args({ ...launch, ...choice });
      const attemptSec = opts.attemptTimeoutSec ?? (wait ? DEFAULT_ATTEMPT_TIMEOUT_SEC : undefined);
      const runTimeoutMs = boundedByReset(
        attemptSec === undefined ? undefined : attemptSec * 1000,
        opts.probeUntil,
      );
      if (runTimeoutMs === 0)
        return {
          launched: false,
          started,
          exit: 124,
          interrupted: false,
          reading: NO_READING,
          stderr,
        };
      if (
        service_tier !== undefined &&
        cachedServiceTierSupport(home, model, service_tier) !== true
      ) {
        stderrLines(
          `wf-codex: warning: ${account}'s models_cache.json does not confirm service tier ${service_tier} for model ${model}; passing the configured tier to Codex\n`,
        );
      }
      stderrLines(`wf-codex: selected ${account}: ${accountReason}\n`);
      const env: NodeJS.ProcessEnv = {
        ...executor.env(process.env, home, opts.agentType),
        [SUPERVISOR_ENV]: attemptId,
        [SUPERVISOR_POOL_ENV]: poolDir,
      };
      delete env.WF_CODEX_ATTEMPT;
      const pending = opts.result && `${opts.result}.${attemptId}.tmp`;
      const events = opts.events ? fs.openSync(opts.events, "a") : undefined;
      try {
        delete env.WF_CODEX_LAUNCH_RESULT;
        if (pending) {
          fs.writeFileSync(
            pending,
            JSON.stringify({
              ...choice,
              model: `${executor.prefix}${model}`,
              account_reason: accountReason,
              running: true,
            }),
          );
          env.WF_CODEX_LAUNCH_RESULT = opts.result;
        }
        ({ code, cpuMs } = await runCommand(
          process.execPath,
          [
            fileURLToPath(new URL("./codex-supervisor.js", import.meta.url)),
            executor.bin(process.env),
            ...args,
          ],
          {
            ...priority,
            runTimeoutSec: runTimeoutMs === undefined ? undefined : runTimeoutMs / 1000,
          },
          lease.threads,
          pgid => lease.attach(pgid),
          true,
          {
            cwd: opts.cwd,
            env,
            input: (opts.shadow ? "" : executor.preamble) + brief,
            measuringShellPidEnv: SUPERVISOR_PARENT_ENV,
            afterExit: async () => {
              try {
                if (pool.codexCleanupPending(attemptId))
                  throw new Error(
                    `native cleanup unconfirmed for ${executor.name === "claude" ? "Claude" : "Codex"} account ${account}; lease held`,
                  );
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
        const attempt = finishAttempt(
          executor,
          choice,
          home,
          started,
          code,
          chunks,
          stderr,
          ac.signal.aborted,
          launched,
        );
        // Codex writes the file itself (`-o`); a headless Claude only prints its answer.
        if (opts.lastMessage && attempt.reading.lastMessage !== undefined)
          fs.writeFileSync(opts.lastMessage, `${attempt.reading.lastMessage}\n`);
        return { ...attempt, choice, accountReason };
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

function boundedByReset(
  timeoutMs: number | undefined,
  reset: number | undefined,
): number | undefined {
  if (reset === undefined) return timeoutMs;
  return Math.max(0, Math.min(timeoutMs ?? 2_147_483_647, reset - Date.now()));
}

function finishAttempt(
  executor: StageExecutor,
  { account, model, effort, service_tier }: LaunchChoice,
  home: string,
  started: number,
  code: number,
  chunks: Buffer[],
  stderr: string,
  interrupted: boolean,
  launched: boolean,
): Attempt {
  const reading = executor.read(Buffer.concat(chunks).toString("utf8"), code, home);
  const line = usageLine(reading.usage, reading.rateLimits);
  // A headless Claude can end 0 on an answer it marks as an error.
  const failedQuietly = executor.name === "claude" && code === 0 && reading.failures.length > 0;
  let exit = failedQuietly ? 1 : code;
  let limit: { reason: string; resets_at?: string } | undefined;
  if (reading.limit !== undefined) {
    const { message, resetsAt } = reading.limit;
    const who = `${executor.name} ${account} usage limit`;
    if (resetsAt !== undefined) {
      const reset = new Date(resetsAt).toISOString();
      limit = { reason: `${who} until ${reset}: ${message}`, resets_at: reset };
    } else limit = { reason: `${who} (reset not reported): ${message}` };
    exit = CODEX_LIMIT_EXIT;
  } else if (reading.denied) exit = CLAUDE_DENIED_EXIT;
  const cost = reading.costUsd !== undefined ? `; cost $${reading.costUsd.toFixed(4)}` : "";
  if (launched)
    process.stderr.write(
      `wf-codex: ${executor.prefix}${model}/${effort}@${account} exit ${exit}${limit ? ` (${limit.reason})` : ""}${service_tier !== undefined ? `; service_tier=${service_tier}` : ""}${line ? `; ${line}` : ""}${cost}\n`,
    );
  return {
    launched,
    exit,
    stderr,
    interrupted,
    ...(limit ? { limit } : {}),
    reading,
    started,
  };
}

export interface JudgeOptions {
  readonly images: readonly string[];
  readonly brief: string;
  readonly out: string;
  readonly cwd: string;
  readonly accounts?: readonly string[];
  readonly model?: string;
  readonly effort?: string;
  readonly events?: string;
  readonly waitTimeoutSec: number;
  readonly attemptTimeoutSec: number;
  /** `--context SESSION:KEY`: the verdict line also goes into that session's context. */
  readonly context?: { readonly sessionId: string; readonly key: string };
}

/** How long a shadow look waits for a free account, and how long Codex may run, unless the call says. */
const JUDGE_WAIT_SEC = 600;
const JUDGE_ATTEMPT_SEC = 900;

/** The argv of `wf-codex judge`, checked for what the caller must give; the images are checked when it runs. */
export function parseJudgeArgs(argv: readonly string[], cwd: string): JudgeOptions {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (
      !["--images", "--brief", "--out", "--account", "--model", "--effort", "--cwd"].includes(
        flag,
      ) &&
      !["--events", "--wait-timeout", "--attempt-timeout", "--context"].includes(flag)
    )
      throw new Error(`unknown argument ${flag}`);
    const v = argv[++i];
    if (v === undefined) throw new Error(`${flag} needs a value`);
    o[flag.slice(2)] = v;
  }
  for (const need of ["images", "brief", "out"])
    if (!o[need]) throw new Error(`judge requires --${need}`);
  const secs = (name: string, dflt: number): number => {
    if (o[name] === undefined) return dflt;
    const n = Number(o[name]);
    if (!Number.isInteger(n) || n <= 0 || n * 1000 > 2_147_483_647)
      throw new Error(`--${name}: a whole number of seconds, got ${o[name]}`);
    return n;
  };
  const images = o.images
    .split(",")
    .map(p => p.trim())
    .filter(p => p !== "");
  if (images.length === 0) throw new Error("--images: give at least one path");
  const context =
    o.context === undefined ? undefined : /^([A-Za-z0-9_-]+):([A-Za-z_]\w*)$/.exec(o.context);
  if (context === null) throw new Error(`--context: SESSION:KEY, got ${o.context}`);
  return {
    ...(context ? { context: { sessionId: context[1], key: context[2] } } : {}),
    images,
    brief: path.resolve(cwd, o.brief),
    out: path.resolve(cwd, o.out),
    cwd: path.resolve(cwd, o.cwd ?? "."),
    ...(o.account !== undefined ? { accounts: parseAccountChain(o.account) } : {}),
    ...(o.model !== undefined ? { model: o.model } : {}),
    ...(o.effort !== undefined ? { effort: o.effort } : {}),
    ...(o.events !== undefined ? { events: path.resolve(cwd, o.events) } : {}),
    waitTimeoutSec: secs("wait-timeout", JUDGE_WAIT_SEC),
    attemptTimeoutSec: secs("attempt-timeout", JUDGE_ATTEMPT_SEC),
  };
}

/** The prompt of a shadow look: the brief behind a fixed instruction and the answer format. */
function judgePrompt(images: readonly string[], brief: string): string {
  return (
    "You are a visual judge. Nobody answers a question: decide and answer.\n" +
    `The image${images.length === 1 ? " is" : "s are"} attached, in this order:\n` +
    images.map((p, i) => `${i + 1}. ${p}`).join("\n") +
    "\nLook at each one; if one is not shown to you, open it with your image-viewing tool. " +
    "Do not run commands, edit files or call any other tool.\n" +
    "Answer with a first line that is exactly MATCH or MISMATCH, then your reasons. " +
    "MATCH only when what the image(s) show satisfies the brief; when in doubt, MISMATCH.\n\n" +
    `Brief:\n${brief}\n`
  );
}

/** The verdict of Codex's final message: its first non-empty line is MATCH or MISMATCH, markdown marks aside. */
export function parseVerdict(
  message: string,
): { verdict: "MATCH" | "MISMATCH"; reasons: string } | undefined {
  const lines = message.split("\n");
  const at = lines.findIndex(line => line.trim() !== "");
  if (at < 0) return undefined;
  const head = /^[\s>*_`#]*(MISMATCH|MATCH)\b[\s*_`.:\-–—]*(.*)$/.exec(lines[at]);
  if (!head) return undefined;
  const reasons = [head[2], ...lines.slice(at + 1)].join("\n").trim();
  return { verdict: head[1] as "MATCH" | "MISMATCH", reasons };
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** `--context`: the verdict line into the session's context. A session that cannot be written never fails the look. */
async function recordVerdict(
  context: NonNullable<JudgeOptions["context"]>,
  line: string,
): Promise<void> {
  const { sessionId, key } = context;
  try {
    const written = await new Storage(stateDir(), { eventLog: false }).update(sessionId, cur =>
      cur ? withExternalResult(cur, key, line, 0) : null,
    );
    if (!written)
      process.stderr.write(`wf-codex judge: no session ${sessionId}: ${key} not written\n`);
  } catch (err) {
    process.stderr.write(`wf-codex judge: ${key} not written: ${(err as Error).message}\n`);
  }
}

/**
 * Run a shadow look. The verdict file starts with MATCH or MISMATCH, else `SKIPPED: <reason>` (an all-accounts
 * limit, a Codex failure, an unreadable brief or image, no account): the exit is 0 either way, so a workflow's
 * `exec` state never fails on it. With `--context` that first line also goes into a session's context.
 */
export async function runJudge(opts: JudgeOptions): Promise<number> {
  const code = await judgeToFile(opts);
  if (opts.context) {
    const line = fs.readFileSync(opts.out, "utf8").split("\n", 1)[0];
    await recordVerdict(opts.context, line);
  }
  return code;
}

async function judgeToFile(opts: JudgeOptions): Promise<number> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-judge-"));
  const skipped = (reason: string): number => {
    const line = reason.replace(/\s+/g, " ").trim().slice(0, 400);
    writeAtomic(opts.out, `SKIPPED: ${line}\n`);
    process.stdout.write(`wf-codex judge: SKIPPED: ${line}\n`);
    return 0;
  };
  try {
    let args: CodexCliOptions;
    try {
      const images = checkImages(opts.images, "--images");
      const brief = fs.readFileSync(opts.brief, "utf8");
      const accounts = opts.accounts ?? projectDefaultCodexAccounts(opts.cwd);
      if (!accounts)
        return skipped(
          "no Codex account: set codex.default_account, or map exactly one codex.accounts entry, in the project’s settings",
        );
      const band =
        DEFAULT_CODEX_BANDS.find(b => b.from <= 4 && 4 <= b.upto) ?? DEFAULT_CODEX_BANDS[0];
      args = {
        accounts,
        limitMode: false,
        cwd: opts.cwd,
        addDirs: [],
        images,
        shadow: true,
        toolTimeoutSec: DEFAULT_TOOL_TIMEOUT_SEC,
        waitTimeoutSec: opts.waitTimeoutSec,
        attemptTimeoutSec: opts.attemptTimeoutSec,
        model: opts.model ?? band.model,
        effort: opts.effort ?? band.effort,
        prompt: judgePrompt(images, brief),
        result: path.join(dir, "result.json"),
        lastMessage: path.join(dir, "last.txt"),
        ...(opts.events !== undefined ? { events: opts.events } : {}),
      };
    } catch (err) {
      return skipped((err as Error).message);
    }
    let code: number;
    try {
      code = await runCodex(args);
    } catch (err) {
      return skipped((err as Error).message);
    }
    if (code === 0) {
      const last = fs.existsSync(args.lastMessage!)
        ? fs.readFileSync(args.lastMessage!, "utf8")
        : "";
      const parsed = parseVerdict(last);
      if (!parsed)
        return skipped(
          last.trim() === ""
            ? "Codex wrote no final message"
            : `Codex's answer does not start with MATCH or MISMATCH: ${last.trim()}`,
        );
      writeAtomic(opts.out, `${parsed.verdict}\n${parsed.reasons}${parsed.reasons ? "\n" : ""}`);
      process.stdout.write(`wf-codex judge: ${parsed.verdict}\n`);
      return 0;
    }
    let recorded: { accounts_limited?: string[]; failure?: string | null } = {};
    try {
      recorded = JSON.parse(fs.readFileSync(args.result!, "utf8")) as typeof recorded;
    } catch {
      /* no result: the generic reason stands */
    }
    const limits = recorded.accounts_limited ?? [];
    if (code === CODEX_LIMIT_EXIT)
      return skipped(
        `every Codex account is at its usage limit${limits.length ? `: ${limits.join("; ")}` : ""}`,
      );
    if (code === 75)
      return skipped(`no Codex account became free within ${opts.waitTimeoutSec} seconds`);
    if (code === 77) return skipped("no usable Codex account for the model");
    return skipped(recorded.failure ?? `Codex failed (exit ${code})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === "judge") {
    let opts: JudgeOptions;
    try {
      opts = parseJudgeArgs(process.argv.slice(3), process.cwd());
    } catch (err) {
      process.stderr.write(`wf-codex: ${(err as Error).message}\n${USAGE}`);
      process.exit(2);
    }
    try {
      process.exit(await runJudge(opts));
    } catch (err) {
      process.stderr.write(`wf-codex: ${(err as Error).message}\n`);
      process.exit(2);
    }
  }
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
