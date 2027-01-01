// A workflow stage run on OpenAI Codex CLI (`wf-codex`, `codex-cli.ts`): the account's CODEX_HOME, the
// `codex exec` argv (sandbox, the engine's MCP server and gates), the run's usage and a usage limit read
// from Codex's own records. Pure but for the file reads named on each function.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEX_MODEL_PREFIX } from "./types.js";

/** `wf-codex` exits with this when the current chain attempt exhausts accounts at their usage limit. */
export const CODEX_LIMIT_EXIT = 76;

/** Keep one worker per account for the whole run. Codex shares OAuth credentials and the model cache. */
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
      `codex account "${account}" is not in the project's .claude/workflows/settings.yaml or settings.local.yaml codex.accounts (${Object.keys(accounts).join(", ") || "none"})`,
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
  readonly service_tier?: string;
  readonly cwd: string;
  /** Directories writable beside `cwd` (the git common dir, the pool dir, a log dir). */
  readonly addDirs: readonly string[];
  /** The plugin root: its `build/index.js` is the MCP server, its `hooks/codex-gate.mjs` the gate. */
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
  /** Absolute paths of existing images, each passed as `--image`: Codex reads them with the prompt. */
  readonly images?: readonly string[];
  /** The agent type the stage stands for; a Claude run takes it as `--agent`, Codex's gate reads it from the env. */
  readonly agentType?: string;
  /** Claude only: the conversation to go on with, in place of a new one. */
  readonly resume?: string;
}

/** The `codex exec` argv of a stage run; the prompt goes on stdin (`-`). */
export function codexExecArgs(spec: CodexRunSpec): string[] {
  const gate = `node "${path.join(spec.pluginRoot, "hooks", "codex-gate.mjs")}"`;
  const server = path.join(spec.pluginRoot, "build", "index.js");
  const env = Object.entries(spec.mcpEnv)
    .map(([k, v]) => `${k}=${tomlString(v)}`)
    .join(",");
  return [
    "exec",
    "--json",
    // `--image` takes values until the next flag, so each is followed by one: never put one last, before `-`.
    ...(spec.images ?? []).flatMap(image => ["--image", image]),
    "-m",
    codexModelId(spec.model),
    "-c",
    `model_reasoning_effort=${tomlString(spec.effort)}`,
    ...(spec.service_tier === undefined
      ? []
      : ["-c", `service_tier=${tomlString(spec.service_tier)}`]),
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

function cachedModels(home: string): { slug: string; service_tiers?: unknown }[] | undefined {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8")) as {
      models?: { slug: string; service_tiers?: unknown }[];
    };
    const models = cache?.models;
    if (!Array.isArray(models) || !models.every(entry => typeof entry?.slug === "string"))
      return undefined;
    return models;
  } catch {
    return undefined;
  }
}

/** Skip only on a readable catalog of model slugs. Codex can populate a missing or stale-format cache itself. */
export function cachedModelSupport(home: string, model: string): boolean | undefined {
  return cachedModels(home)?.some(entry => entry.slug === model);
}

/** Whether the account cache advertises this tier for the selected model. */
export function cachedServiceTierSupport(
  home: string,
  model: string,
  tier: string,
): boolean | undefined {
  return cachedModels(home)?.some(
    entry =>
      entry.slug === model &&
      Array.isArray(entry.service_tiers) &&
      entry.service_tiers.some((service: { id?: unknown } | null) => service?.id === tier),
  );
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

/** What one finished run of a stage left: the CLI's own events and records, read by its adapter. */
export interface StageReading extends ExecEvents {
  readonly rateLimits?: RateLimits;
  /** The usage limit that stopped the run; `resetsAt` in epoch milliseconds when the CLI reported it. */
  readonly limit?: { readonly message: string; readonly resetsAt?: number };
  /** The list price of the run, when the CLI reports one. */
  readonly costUsd?: number;
  /** The calls a permission rule refused, as `Tool(input)`: nobody is there to allow them. */
  readonly denied?: readonly string[];
  /** The final message, when the launcher is to write `--last-message` itself. */
  readonly lastMessage?: string;
}

/** The CLI a stage runs on, as `wf-codex` starts and reads it: the lease, the supervisor and the retries are shared. */
export interface StageExecutor {
  readonly name: "codex" | "claude";
  /** The prefix of this executor's models in a context (`codex:` / `claude:`). */
  readonly prefix: string;
  readonly bin: (env: NodeJS.ProcessEnv) => string;
  /** The account's own directory from the project's settings; throws for a name they lack. */
  readonly homes: (cwd: string, accounts: readonly string[]) => ReadonlyMap<string, string>;
  /** The pool lock a run on `account` holds; `run` is unique to this launcher call. */
  readonly lock: (account: string, run: string) => string;
  readonly preamble: string;
  readonly args: (spec: CodexRunSpec) => string[];
  readonly env: (base: NodeJS.ProcessEnv, home: string, agentType?: string) => NodeJS.ProcessEnv;
  readonly read: (stdout: string, exitCode: number, home: string) => StageReading;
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
