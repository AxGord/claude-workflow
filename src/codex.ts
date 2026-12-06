// A workflow stage run on OpenAI Codex CLI (`wf-codex`, `codex-cli.ts`): the account's CODEX_HOME, the
// `codex exec` argv (sandbox, the engine's MCP server and gates), the run's usage and a usage limit read
// from Codex's own records. Pure but for the file reads named on each function.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEX_MODEL_PREFIX } from "./types.js";

/** `wf-codex` exits with this when Codex hit its usage limit, now or at a recorded reset not yet reached. */
export const CODEX_LIMIT_EXIT = 76;

/** The pool lock that makes one account one Codex worker at a time. */
export function accountLock(account: string): string {
  return `codex:${account}`;
}

/** `codex:<id>` → `<id>`; a bare id stays. */
export function codexModelId(model: string): string {
  return model.startsWith(CODEX_MODEL_PREFIX) ? model.slice(CODEX_MODEL_PREFIX.length) : model;
}

/**
 * The CODEX_HOME of `account` from the project's `codex.accounts` (`~/` expands to `home`). Throws for an
 * account the map lacks, a relative dir, and `<home>/.codex`: the interactive default home is never a
 * worker's account.
 */
export function accountHome(
  account: string,
  accounts: Readonly<Record<string, string>>,
  home: string = os.homedir(),
): string {
  const raw = Object.hasOwn(accounts, account) ? accounts[account] : undefined;
  if (raw === undefined)
    throw new Error(
      `codex account "${account}" is not in the project's .claude/workflows/settings.json or settings.local.json codex.accounts (${Object.keys(accounts).join(", ") || "none"})`,
    );
  const dir = raw === "~" ? home : raw.startsWith("~/") ? path.join(home, raw.slice(2)) : raw;
  if (!path.isAbsolute(dir))
    throw new Error(`codex account "${account}": "${raw}" is not an absolute path or ~/…`);
  const resolved = path.resolve(dir);
  if (resolved === path.join(home, ".codex"))
    throw new Error(
      `codex account "${account}" maps to ${resolved}, the interactive default home: a worker account is a directory of its own`,
    );
  return resolved;
}

/** A TOML basic string (JSON's escapes are TOML's for every character a path or env value holds). */
const tomlString = (s: string): string => JSON.stringify(s);

export interface CodexRunSpec {
  readonly model: string;
  readonly effort: string;
  readonly cwd: string;
  /** Directories writable beside `cwd` (the git common dir, the pool dir, a log dir). */
  readonly addDirs: readonly string[];
  /** The plugin root: its `build/index.js` is the MCP server, its `hooks/codex-gate.sh` the gate. */
  readonly pluginRoot: string;
  /** The env of the engine's MCP server inside Codex (`WF_OWNER_PID` and the engine's dirs). */
  readonly mcpEnv: Readonly<Record<string, string>>;
  /**
   * Names Codex copies from its own environment into the server's: the launching environment's variables
   * (a project's gate switches), by name so no value lands in argv. See `mcpEnvVarsOf`.
   */
  readonly mcpEnvVars?: readonly string[];
  /** The longest one MCP call may take: a `transition` runs the worker session's exec states. */
  readonly toolTimeoutSec: number;
  /** `codex exec -o`: the file the run's final message is written to. */
  readonly lastMessageFile?: string;
}

/** The `codex exec` argv of a stage run; the prompt goes on stdin (`-`). */
export function codexExecArgs(spec: CodexRunSpec): string[] {
  const gate = path.join(spec.pluginRoot, "hooks", "codex-gate.sh");
  const server = path.join(spec.pluginRoot, "build", "index.js");
  const env = Object.entries(spec.mcpEnv)
    .map(([k, v]) => `${k}=${tomlString(v)}`)
    .join(",");
  return [
    "exec",
    "--json",
    "-m",
    codexModelId(spec.model),
    "-c",
    `model_reasoning_effort=${tomlString(spec.effort)}`,
    "-c",
    'approval_policy="never"',
    "-s",
    "workspace-write",
    "-c",
    "sandbox_workspace_write.network_access=true",
    // The gate below is the engine's own, configured here: no persisted hook trust to ask for.
    "--dangerously-bypass-hook-trust",
    "-c",
    `hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=${tomlString(gate)}}]}]`,
    "-c",
    'mcp_servers.wf.command="node"',
    "-c",
    `mcp_servers.wf.args=[${tomlString(server)}]`,
    "-c",
    `mcp_servers.wf.env={${env}}`,
    "-c",
    `mcp_servers.wf.env_vars=[${(spec.mcpEnvVars ?? []).map(tomlString).join(",")}]`,
    // approval_policy=never refuses a tool call that needs approval, and only a `readOnlyHint` tool skips it:
    // the engine's own tools run without a prompt (values: auto, prompt, writes, approve).
    "-c",
    'mcp_servers.wf.default_tools_approval_mode="approve"',
    "-c",
    `mcp_servers.wf.tool_timeout_sec=${spec.toolTimeoutSec}`,
    "-c",
    "mcp_servers.wf.startup_timeout_sec=60",
    "-C",
    spec.cwd,
    ...spec.addDirs.flatMap(d => ["--add-dir", d]),
    ...(spec.lastMessageFile ? ["-o", spec.lastMessageFile] : []),
    "-",
  ];
}

/** The engine's per-agent keys: they describe one launch, so the worker's server never inherits them. */
const PER_AGENT_KEYS = new Set(["WF_THREADS", "WF_AGENT_TYPE"]);

/** The env names a delegate MCP server needs from its launcher: the engine's dirs and switches. */
export function mcpEnvOf(env: NodeJS.ProcessEnv, owner: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (
      (k.startsWith("WF_") && !PER_AGENT_KEYS.has(k)) ||
      k === "STATE_DIR" ||
      k === "WORKFLOW_DIR" ||
      k === "CLAUDE_CONFIG_DIR" ||
      k === "CLAUDE_SKILLS_DIR"
    )
      out[k] = v;
  }
  out.WF_OWNER_PID = String(owner);
  return out;
}

/**
 * The rest of the launching environment, by name: a gate run by the worker's `wf` server sees what a
 * Claude-run gate sees (a project's own switches). Left out: the per-agent keys, `CODEX_HOME` (the account's
 * home, the launcher's own), what `mcpEnvOf` already sets, and a name TOML or a shell would not take.
 */
export function mcpEnvVarsOf(
  env: NodeJS.ProcessEnv,
  mcpEnv: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(env)
    .filter(
      ([k, v]) =>
        v !== undefined &&
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) &&
        !PER_AGENT_KEYS.has(k) &&
        k !== "CODEX_HOME" &&
        !(k in mcpEnv),
    )
    .map(([k]) => k)
    .sort();
}

/** What the prompt says before the stage's brief: the tools' names and the unattended run. */
export const CODEX_PREAMBLE =
  "You run non-interactively as a workflow worker: nobody answers a question, so decide and go on. " +
  "The workflow tools the brief names (`status`, `transition`, `context_set`, ...) are the tools of the MCP server `wf`. " +
  "A tool call a gate refuses names why: follow it, never route around it.\n\n";

export interface TokenUsage {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
  readonly total: number;
}

export interface ExecEvents {
  readonly threadId?: string;
  /** Summed over the run's `turn.completed` events. */
  readonly usage?: TokenUsage;
  /** The messages of `turn.failed` events: the turn itself failed. */
  readonly failures: readonly string[];
  /** The messages of `error` events: a turn may still complete after one. */
  readonly errors: readonly string[];
}

/** Skip only on a readable catalog of model slugs. Codex can populate a missing or stale-format cache itself. */
export function cachedModelSupport(home: string, model: string): boolean | undefined {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8")) as {
      models?: { slug?: unknown }[];
    };
    const models = cache?.models;
    if (!Array.isArray(models) || !models.every(entry => typeof entry?.slug === "string"))
      return undefined;
    return models.some(entry => entry.slug === model);
  } catch {
    return undefined;
  }
}

/** A model rejection from Codex's JSON events or stderr. */
export function modelRejection(messages: readonly string[]): string | undefined {
  return messages.find(message =>
    /\bmodel_not_found\b|\bmodel\b.*\b(?:not supported|does not exist|not found)\b/i.test(message),
  );
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function usageOf(u: Record<string, unknown>): TokenUsage {
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  return {
    input,
    cached: num(u.cached_input_tokens),
    output,
    reasoning: num(u.reasoning_output_tokens),
    total: num(u.total_tokens) || input + output,
  };
}

function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (!a) return b;
  return {
    input: a.input + b.input,
    cached: a.cached + b.cached,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    total: a.total + b.total,
  };
}

/** The `codex exec --json` stream read: the thread, the usage, the failures. A line that is not JSON is skipped. */
export function parseExecEvents(jsonl: string): ExecEvents {
  let threadId: string | undefined;
  let usage: TokenUsage | undefined;
  const failures: string[] = [];
  const errors: string[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev.type === "thread.started" && typeof ev.thread_id === "string") threadId = ev.thread_id;
    else if (ev.type === "turn.completed" && ev.usage && typeof ev.usage === "object")
      usage = addUsage(usage, usageOf(ev.usage as Record<string, unknown>));
    else if (ev.type === "turn.failed") {
      const error = ev.error as { message?: unknown; code?: unknown } | undefined;
      const m = error?.message;
      if (typeof m === "string") failures.push(m);
      if (error?.code === "model_not_found") failures.push(error.code);
    } else if (ev.type === "error") {
      if (typeof ev.message === "string") errors.push(ev.message);
      if (ev.code === "model_not_found") errors.push(ev.code);
    }
  }
  return { threadId, usage, failures, errors };
}

/** Whether a Codex failure message is its usage limit. */
export function isUsageLimit(message: string): boolean {
  return /usage limit|rate limit reached|hit your limit/i.test(message);
}

/**
 * The usage-limit message of a run, or undefined: a `turn.failed` that names the limit, or an `error`
 * event that names it in a run Codex ended non-zero. A matching message in a run that succeeded (an
 * agent's words, a retried request) is no limit.
 */
export function usageLimitMessage(ev: ExecEvents, exitCode: number): string | undefined {
  return (
    ev.failures.find(isUsageLimit) ?? (exitCode !== 0 ? ev.errors.find(isUsageLimit) : undefined)
  );
}

export interface RateWindow {
  readonly usedPercent: number;
  readonly windowMinutes?: number;
  /** Epoch seconds. */
  readonly resetsAt?: number;
}

export interface RateLimits {
  readonly primary?: RateWindow;
  readonly secondary?: RateWindow;
  /** Codex's own word for the window it hit (`primary` / `secondary`), when it names one. */
  readonly reachedType?: string;
  readonly planType?: string;
}

export interface RolloutReading {
  readonly rateLimits?: RateLimits;
  readonly usage?: TokenUsage;
}

function windowOf(v: unknown): RateWindow | undefined {
  if (!v || typeof v !== "object") return undefined;
  const w = v as Record<string, unknown>;
  return {
    usedPercent: num(w.used_percent),
    ...(typeof w.window_minutes === "number" ? { windowMinutes: w.window_minutes } : {}),
    ...(typeof w.resets_at === "number" ? { resetsAt: w.resets_at } : {}),
  };
}

/** The rollout file of a thread under `<codexHome>/sessions/YYYY/MM/DD/`, newest day first; undefined when none. */
export function findRollout(codexHome: string, threadId: string): string | undefined {
  const root = path.join(codexHome, "sessions");
  const desc = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const y of desc(root))
    for (const m of desc(path.join(root, y)))
      for (const d of desc(path.join(root, y, m))) {
        const dir = path.join(root, y, m, d);
        const f = desc(dir).find(n => n.startsWith("rollout-") && n.endsWith(`${threadId}.jsonl`));
        if (f) return path.join(dir, f);
      }
  return undefined;
}

/** The last `token_count` record of a rollout: Codex's rate-limit windows and the thread's total usage. */
export function readRollout(file: string): RolloutReading {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return {};
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    let rec: { payload?: Record<string, unknown> };
    try {
      rec = JSON.parse(lines[i]) as { payload?: Record<string, unknown> };
    } catch {
      continue;
    }
    const p = rec.payload;
    if (p?.type !== "token_count") continue;
    const rl = p.rate_limits as Record<string, unknown> | undefined;
    const total = (p.info as { total_token_usage?: Record<string, unknown> } | undefined)
      ?.total_token_usage;
    return {
      ...(rl
        ? {
            rateLimits: {
              primary: windowOf(rl.primary),
              secondary: windowOf(rl.secondary),
              ...(typeof rl.rate_limit_reached_type === "string"
                ? { reachedType: rl.rate_limit_reached_type }
                : {}),
              ...(typeof rl.plan_type === "string" ? { planType: rl.plan_type } : {}),
            },
          }
        : {}),
      ...(total ? { usage: usageOf(total) } : {}),
    };
  }
  return {};
}

/**
 * When the limit Codex hit resets (epoch seconds), read from its windows: the one it names as reached,
 * else every window at 100% (the latest reset among them). Undefined when none is exhausted: the time
 * is never guessed.
 */
export function limitResetsAt(r: RateLimits | undefined): number | undefined {
  if (!r) return undefined;
  const named = r.reachedType ? (r as Record<string, unknown>)[r.reachedType] : undefined;
  const namedReset = (named as RateWindow | undefined)?.resetsAt;
  if (namedReset !== undefined) return namedReset;
  const full = [r.primary, r.secondary].filter(
    (w): w is RateWindow => w !== undefined && w.usedPercent >= 100 && w.resetsAt !== undefined,
  );
  return full.length > 0 ? Math.max(...full.map(w => w.resetsAt!)) : undefined;
}

/** One line of a run's usage: the tokens and each rate window's use. */
export function usageLine(usage: TokenUsage | undefined, r: RateLimits | undefined): string {
  const parts: string[] = [];
  if (usage)
    parts.push(
      `tokens total=${usage.total} input=${usage.input} cached=${usage.cached} output=${usage.output} reasoning=${usage.reasoning}`,
    );
  const win = (name: string, w: RateWindow | undefined): void => {
    if (!w) return;
    const reset =
      w.resetsAt !== undefined ? ` resets ${new Date(w.resetsAt * 1000).toISOString()}` : "";
    parts.push(`${name} ${w.usedPercent}%${reset}`);
  };
  win(r?.primary?.windowMinutes === 300 ? "5h" : "primary", r?.primary);
  win(r?.secondary?.windowMinutes === 10080 ? "weekly" : "secondary", r?.secondary);
  return parts.join("; ");
}

/** An account's recorded usage limit: why, and until when (ISO). */
export interface LimitRecord {
  readonly account: string;
  readonly reason: string;
  readonly resets_at: string;
  readonly at: string;
}

/** `<poolDir>/codex/<account>.limit.json`: the limit an account hit, kept until its reset passes. */
export function limitFile(poolDir: string, account: string): string {
  return path.join(poolDir, "codex", `${account}.limit.json`);
}

/** The account's limit record while its reset is still ahead of `now`; undefined otherwise (or unreadable). */
export function activeLimit(
  poolDir: string,
  account: string,
  now: number = Date.now(),
): LimitRecord | undefined {
  try {
    const rec = JSON.parse(fs.readFileSync(limitFile(poolDir, account), "utf8")) as LimitRecord;
    const until = Date.parse(rec.resets_at);
    return Number.isFinite(until) && until > now ? rec : undefined;
  } catch {
    return undefined;
  }
}

/** Record the limit an account hit (written whole, then renamed into place). */
export function recordLimit(poolDir: string, rec: LimitRecord): void {
  const file = limitFile(poolDir, rec.account);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

/** The one line a limit is reported by (the fallback's `executor_fallback`). */
export function limitReason(rec: Pick<LimitRecord, "account" | "reason" | "resets_at">): string {
  return `codex ${rec.account} usage limit until ${rec.resets_at}: ${rec.reason}`;
}
