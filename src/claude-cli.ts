// A workflow stage run as a headless `claude -p` on another Claude account of the user: the account's config
// directory, the argv, the process's environment, and the run's stream read (final message, usage, limit, refused
// calls). `codex-cli.ts` owns the run itself (lease, supervisor, retries, records); this module holds no state.
//
// The run keeps the account's own permission settings. Nothing here may add a permission mode, an allow rule, a
// directory grant or a bypass: a call those settings do not allow ends the stage, named.
import os from "node:os";
import path from "node:path";
import { claudeLimitReset } from "./claude-limit-wake.js";
import type { CodexRunSpec, RateWindow, StageExecutor, StageReading, TokenUsage } from "./codex.js";
import { OWNER_PID_ENV, STAGE_SESSION_ENV, delegatedOwnerPid } from "./owner-pid.js";
import { projectClaudeAccounts } from "./project-settings.js";
import { CLAUDE_ACCOUNT_PREFIX } from "./types.js";

/** `wf-codex` exits with this when a permission rule refused a call of the stage. */
export const CLAUDE_DENIED_EXIT = 78;

/** `claude:<model>` → `<model>`; a plain model stays. */
export function claudeModelId(model: string): string {
  return model.startsWith(CLAUDE_ACCOUNT_PREFIX)
    ? model.slice(CLAUDE_ACCOUNT_PREFIX.length)
    : model;
}

/**
 * The config directory of `account` from the project's `claude.accounts` (`~/` expands to `home`). The default
 * `<home>/.claude` is a valid one: the account a plain `claude` runs on. Throws for a name the map lacks and for a
 * relative directory.
 */
export function claudeConfigDir(
  account: string,
  accounts: Readonly<Record<string, string>>,
  home: string = os.homedir(),
): string {
  const raw = Object.hasOwn(accounts, account) ? accounts[account] : undefined;
  if (raw === undefined)
    throw new Error(
      `Claude account "${account}" is not in the project's .claude/workflows/settings.yaml or settings.local.yaml claude.accounts (${Object.keys(accounts).join(", ") || "none"})`,
    );
  const dir = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(dir))
    throw new Error(`Claude account "${account}": "${raw}" is not an absolute path or ~/…`);
  return path.resolve(dir);
}

/** The `claude -p` argv of a stage run; the prompt goes on stdin. */
export function claudeArgs(spec: CodexRunSpec): string[] {
  return [
    "-p",
    "--model",
    claudeModelId(spec.model),
    "--effort",
    spec.effort,
    "--output-format",
    "stream-json",
    "--verbose",
    // The engine of this very process, whatever version of the plugin that account has installed.
    "--plugin-dir",
    spec.pluginRoot,
    ...(spec.agentType !== undefined ? ["--agent", spec.agentType] : []),
    ...(spec.resume !== undefined ? ["--resume", spec.resume] : []),
  ];
}

/** What the outer Claude Code hands its children, by name: its account, its credentials, its session. */
const OUTER_CLAUDE = /^(?:CLAUDE|ANTHROPIC_|AI_AGENT$)/;

/**
 * The environment of a stage on the account of `configDir`. Everything of the outer Claude Code is left out: an
 * inherited token or API key would win over the account's own sign-in. The default directory is given by leaving
 * `CLAUDE_CONFIG_DIR` unset, because Claude Code looks for the sign-in of a named directory elsewhere.
 * `WF_STAGE_SESSION` keeps the stage's server and hooks off the sessions of the outer process.
 */
export function claudeEnv(
  base: NodeJS.ProcessEnv,
  configDir: string,
  home: string = os.homedir(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base))
    if (!OUTER_CLAUDE.test(name) || name === "CLAUDE_SKILLS_DIR") env[name] = value;
  delete env.WF_AGENT_TYPE;
  if (configDir !== path.join(home, ".claude")) env.CLAUDE_CONFIG_DIR = configDir;
  env[OWNER_PID_ENV] = String(delegatedOwnerPid(base) ?? process.ppid);
  env[STAGE_SESSION_ENV] = base.WF_SESSION_ID || "none (run by hand)";
  return env;
}

/** How a stage's answer starts when a call was refused for want of permission. `readClaudeStream` reads it back. */
const REFUSED_ANSWER = "BLOCKED: permission refused:";

/** What the prompt says before the stage's brief. */
export const CLAUDE_PREAMBLE =
  "You run non-interactively as one stage of a workflow: nobody answers a question, so decide and go on. " +
  "Do not call `start()` and do not look for a session, whatever your standing instructions say: the session is the " +
  "one the brief names, and every workflow call passes its id. A brief that names none needs no workflow tool. " +
  "A tool call a gate refuses names why: follow it, never route around it. " +
  "A tool call refused for want of permission ends the stage: try no other way to the same end, stop, and answer with " +
  `one line \`${REFUSED_ANSWER} <the call>\`.\n\n`;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null;
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A tool call as a permission rule names it: `Bash(npm test)`, `Edit(/repo/a.ts)`. */
function callName(tool: string, input: unknown): string {
  if (!isObject(input)) return tool;
  const main = ["command", "file_path", "path", "url", "skill"].find(
    k => typeof input[k] === "string",
  );
  if (main === undefined) return tool;
  return `${tool}(${oneLine(String(input[main]))})`;
}

/** `text` on one line, cut at 200 characters. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/**
 * The call an answer that starts with `REFUSED_ANSWER` names, without the Markdown marks around the line; "" when it
 * names none, undefined for any other answer.
 */
function refusedCall(answer: string): string | undefined {
  const [first] = answer.trim().split("\n", 1);
  const line = first.replace(/^[`*]+/, "");
  if (!line.startsWith(REFUSED_ANSWER)) return undefined;
  const call = oneLine(line.slice(REFUSED_ANSWER.length));
  return line === first ? call : call.replace(/[`*]+$/, "");
}

/**
 * Whether both name one call: the agent writes ``Bash `npm test` `` where the event gives `Bash(npm test)`. An empty
 * name is any call.
 */
function sameCall(a: string, b: string): boolean {
  const [x, y] = [a, b].map(call => call.replace(/[^\p{L}\p{N}]+/gu, ""));
  return x.includes(y) || y.includes(x);
}

/** The run's tokens. `modelUsage` counts the sub-agents too, `usage` the main conversation only. */
function usageOf(result: Json): TokenUsage | undefined {
  const main = isObject(result.usage) ? result.usage : undefined;
  const models = isObject(result.modelUsage)
    ? Object.values(result.modelUsage).filter(isObject)
    : [];
  if (!main && models.length === 0) return undefined;
  const sum = (of: (m: Json) => unknown): number => models.reduce((n, m) => n + num(of(m)), 0);
  const details = isObject(main?.output_tokens_details) ? main.output_tokens_details : {};
  const [fresh, written, cached, output] =
    models.length > 0
      ? [
          sum(m => m.inputTokens),
          sum(m => m.cacheCreationInputTokens),
          sum(m => m.cacheReadInputTokens),
          sum(m => m.outputTokens),
        ]
      : [
          num(main?.input_tokens),
          num(main?.cache_creation_input_tokens),
          num(main?.cache_read_input_tokens),
          num(main?.output_tokens),
        ];
  const input = fresh + written + cached;
  return {
    input,
    cached,
    output,
    reasoning: num(details.thinking_tokens),
    total: input + output,
  };
}

function windowOf(v: unknown, windowMinutes: number): RateWindow | undefined {
  if (!isObject(v) || typeof v.utilization !== "number") return undefined;
  return {
    usedPercent: Math.round(v.utilization * 100),
    windowMinutes,
    ...(typeof v.resetsAt === "number" ? { resetsAt: v.resetsAt } : {}),
  };
}

/** When the limit a `rate_limit_event` reports as reached resets (epoch seconds): the last of its refused windows. */
function rejectedUntil(info: Json): number | undefined {
  const windows = isObject(info.unifiedWindows) ? Object.values(info.unifiedWindows) : [];
  const resets = windows
    .filter(isObject)
    .filter(w => w.status === "rejected" && typeof w.resetsAt === "number")
    .map(w => w.resetsAt as number);
  if (resets.length > 0) return Math.max(...resets);
  return typeof info.resetsAt === "number" ? info.resetsAt : undefined;
}

/** Claude Code's own words for an account at its limit: "You've hit your session limit · resets 3pm (Europe/Paris)". */
const LIMIT_TEXT = /\b(?:hit|reached) your\b[^.\n]*\blimit\b|\busage limit reached\b/i;

/**
 * The `--output-format stream-json` stream of a run. A limit counts only in a run that failed: an agent's words about
 * one, and a retried request, are none. A refused call counts whatever the run came to: from the `permission_denied`
 * event, and from the answer `REFUSED_ANSWER` starts, because a file call refused by a path rule sends no event. The
 * result's own list is not read: it also holds the calls a gate refused, which the agent may answer.
 */
export function readClaudeStream(
  jsonl: string,
  exitCode: number,
  now: number = Date.now(),
): StageReading {
  let result: Json | undefined;
  let threadId: string | undefined;
  let rate: Json | undefined;
  const inputs = new Map<string, unknown>();
  const denied: string[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(event)) continue;
    if (typeof event.session_id === "string") threadId = event.session_id;
    if (event.type === "result") result = event;
    else if (event.type === "rate_limit_event" && isObject(event.rate_limit_info))
      rate = event.rate_limit_info;
    else if (event.type === "assistant" && isObject(event.message)) {
      const content: unknown[] = Array.isArray(event.message.content) ? event.message.content : [];
      for (const block of content)
        if (isObject(block) && block.type === "tool_use" && typeof block.id === "string")
          inputs.set(block.id, block.input);
    } else if (event.type === "system" && event.subtype === "permission_denied") {
      const call = callName(String(event.tool_name), inputs.get(String(event.tool_use_id)));
      if (!denied.includes(call)) denied.push(call);
    }
  }
  const text = typeof result?.result === "string" ? result.result : undefined;
  const told = text !== undefined ? refusedCall(text) : undefined;
  if (told !== undefined && !denied.some(call => sameCall(call, told)))
    denied.push(told || "a call it did not name");
  const failed = exitCode !== 0 || result?.is_error === true;
  const errors = Array.isArray(result?.errors) ? result.errors.map(String).join("; ") : "";
  const failures = failed && result ? [text || errors || String(result.subtype)] : [];
  const rejected = failed && rate?.status === "rejected" ? rate : undefined;
  const limitText = failures.find(message => LIMIT_TEXT.test(message));
  const windows = isObject(rate?.unifiedWindows) ? rate.unifiedWindows : {};
  const until = rejected && rejectedUntil(rejected);
  const resetsAt =
    until !== undefined ? until * 1000 : limitText && claudeLimitReset(limitText, now);
  const usage = result && usageOf(result);
  return {
    ...(threadId !== undefined ? { threadId } : {}),
    ...(usage ? { usage } : {}),
    failures,
    errors: [],
    ...(rate
      ? {
          rateLimits: {
            primary: windowOf(windows.five_hour, 300),
            secondary: windowOf(windows.seven_day, 10080),
          },
        }
      : {}),
    ...(rejected || limitText
      ? {
          limit: {
            message: limitText ?? text ?? "rate limit rejected",
            ...(typeof resetsAt === "number" ? { resetsAt } : {}),
          },
        }
      : {}),
    ...(typeof result?.total_cost_usd === "number" ? { costUsd: result.total_cost_usd } : {}),
    ...(denied.length > 0 ? { denied } : {}),
    ...(!failed && text !== undefined ? { lastMessage: text } : {}),
  };
}

export const CLAUDE_EXECUTOR: StageExecutor = {
  name: "claude",
  prefix: CLAUDE_ACCOUNT_PREFIX,
  bin: env => env.WF_CLAUDE_BIN || "claude",
  homes: (cwd, accounts) => {
    const settings = projectClaudeAccounts(cwd);
    return new Map(accounts.map(account => [account, claudeConfigDir(account, settings)]));
  },
  // One lock per run: unlike Codex, parallel processes of one account share its sign-in safely.
  lock: (account, run) => `claude:${account}:${run}`,
  preamble: CLAUDE_PREAMBLE,
  args: claudeArgs,
  env: (base, configDir) => claudeEnv(base, configDir),
  read: (stdout, exitCode) => readClaudeStream(stdout, exitCode),
};
