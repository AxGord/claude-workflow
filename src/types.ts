import { z } from "zod";
import type { AgentWatchRecord } from "./stale.js";
import type { EngineBuild } from "./engine-build.js";

// --- Workflow Definition (parsed from YAML) ---

/** `threads: "budget"` asks for `budget_ask_share` of the pool's budget (`budgetAsk()` in `pool.ts`, default 0.75) as configured when the request is made; a later raise of `budget` does not grow a waiting or held lease. */
export const RESOURCE_THREADS_BUDGET = "budget";

/** An exec's deadline stretches by its command's pool wait, up to this many times its `timeout`. */
export const POOL_WAIT_CEILING_FACTOR = 4;

/** A named lock: one word, no whitespace (`port:3000`, `ios-simulator`). */
export const LOCK_NAME_PATTERN = /^\S+$/;

/**
 * A session's priority level and the pool priority it stands for. A lease's
 * priority is its session's level plus the step's own `priority`, so a step
 * fine-tunes within its level as long as it stays under the level spacing.
 */
export const PRIORITY_LEVELS = { low: -100, normal: 0, high: 100, urgent: 200 } as const;
export type PriorityLevel = keyof typeof PRIORITY_LEVELS;
/** The pool offset of a queue line's `priority:` inside its session level: tens, so the order between levels (hundreds) never changes. */
export const TASK_PRIORITY_OFFSETS = { urgent: 20, high: 10, normal: 0, low: -10 } as const;
export const DEFAULT_PRIORITY_LEVEL: PriorityLevel = "normal";
export const PriorityLevelSchema = z.enum(["low", "normal", "high", "urgent"]);

const ThreadCountSchema = z.union([
  z.number().int().positive(),
  z.literal(RESOURCE_THREADS_BUDGET),
]);

/** `threads: { min, max }`: take what is free, at least `min`, at most `max`. */
export const FlexibleThreadsSchema = z
  .object({
    min: z.number().int().positive(),
    max: ThreadCountSchema,
  })
  .strict()
  .refine(t => t.max === RESOURCE_THREADS_BUDGET || t.min <= t.max, {
    message: "threads.min must not exceed threads.max",
  });

/** The keys of `resource:` (the loader names the nearest one for a typo). */
export const ResourceObjectSchema = z
  .object({
    threads: z.union([ThreadCountSchema, FlexibleThreadsSchema]).optional(),
    // flexible threads only: wait this long for the full max before taking what is free
    wait_full: z.number().nonnegative().optional(),
    // machine-wide mutual exclusion by name, granted atomically with the threads
    locks: z
      .array(z.string().regex(LOCK_NAME_PATTERN, "a lock name is one word without whitespace"))
      .nonempty()
      .optional(),
    priority: z.number().int().optional(),
    wait_timeout: z.number().nonnegative().optional(),
  })
  .strict();

export const ResourceSchema = ResourceObjectSchema.refine(
  r => r.threads !== undefined || r.locks !== undefined,
  { message: "resource needs threads, locks, or both" },
).refine(r => r.wait_full === undefined || typeof r.threads === "object", {
  message: "wait_full needs threads: { min, max }",
});

/**
 * The keys of `fanout:` (the loader names the nearest one for a typo): run the
 * exec's command `count` times (`WF_SHARD=i/N`, 1-based) or once per line
 * `items_command` prints (`WF_ITEM=<line>`), each instance under its own
 * pool lease of `threads_each` threads, at most `max_parallel` at once.
 */
export const FanoutObjectSchema = z
  .object({
    count: z.number().int().positive().optional(),
    items_command: z.string().min(1).optional(),
    threads_each: z.number().int().positive(),
    max_parallel: z.number().int().positive().optional(),
  })
  .strict();

export const FanoutSchema = FanoutObjectSchema.refine(
  f => (f.count === undefined) !== (f.items_command === undefined),
  { message: "fanout needs exactly one of count, items_command" },
);

/**
 * The keys of `detach:` (the loader names the nearest one for a typo): the engine starts the exec's
 * command and routes on at once; its result reaches the session context when the command ends.
 */
export const DetachObjectSchema = z
  .object({
    result_key: z.string().regex(/^[A-Za-z_]\w*$/, "result_key is one context key: \\w characters"),
    // `line` (default): the first stdout line; `all`: the whole stdout, its tail up to `max_output`
    stdout: z.enum(["line", "all"]).optional(),
  })
  .strict();

/** The context key that holds a detached result's exit code. */
export const detachExitKey = (resultKey: string): string => `${resultKey}_exit`;

/** A task's difficulty as a queue line's `difficulty:` and a session's `context.difficulty` carry it. */
export const DIFFICULTY_MIN = 1;
export const DIFFICULTY_MAX = 10;

/** The Agent tool's effort levels: a row naming another is a typo. */
export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

/** The prefix of a row's `model` that runs the stage on OpenAI Codex CLI (`codex:<model id>`), not a Claude agent. */
export const CODEX_MODEL_PREFIX = "codex:";

/**
 * The prefix of a stage's `model_<stage>` when its Claude row names an `account`: the stage runs as a headless `claude`
 * of that account (`claude:<model>`), not as an Agent of this process. A row itself names the plain model.
 */
export const CLAUDE_ACCOUNT_PREFIX = "claude:";

/** An account: the name the settings' `codex.accounts` maps to a `CODEX_HOME`, or `claude.accounts` to a Claude config directory. */
export const CodexAccountSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "an account name is letters, digits, `.`, `_` or `-`");

/**
 * A Codex row's `account`: one name, or an ordered chain of names (the stage runs on the first configured entry, the next one when a run hits its limit).
 */
export const CodexAccountsSchema = z.union([
  CodexAccountSchema,
  z
    .array(CodexAccountSchema)
    .nonempty()
    .refine(a => new Set(a).size === a.length, "an account appears once in a chain"),
]);

const CodexEffortSchema = z.union([EffortSchema, z.literal("ultra")]);

/** A service tier ID from a Codex account’s model catalog. */
const CodexServiceTierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);

/** An ordered stage launch chain, with model, optional effort and optional service tier per account. */
export const CodexModelSchema = z
  .string()
  .regex(/^(?:codex:)?[^\s:@]+$/, "expected a Codex model ID");

export const CodexChainSchema = z
  .array(
    z.strictObject({
      account: CodexAccountSchema,
      model: CodexModelSchema,
      effort: CodexEffortSchema.optional(),
      service_tier: CodexServiceTierSchema.optional(),
    }),
  )
  .nonempty()
  .refine(
    chain => new Set(chain.map(entry => entry.account)).size === chain.length,
    "an account appears once in a chain",
  );

export type CodexChain = z.infer<typeof CodexChainSchema>;

/** A tiered explicit row uses the same launch policy as the name-only --account path. */
export const CodexLaunchChainSchema = z
  .union([CodexChainSchema, z.strictObject({ explicit_row: CodexChainSchema })])
  .transform(value =>
    Array.isArray(value)
      ? { chain: value, explicitRow: false }
      : { chain: value.explicit_row, explicitRow: true },
  );

/** The accounts of `account` in order: a single name is a chain of one. */
export function accountChain(account: string | readonly string[]): string[] {
  return typeof account === "string" ? [account] : [...account];
}

/** The error shared by workflow and settings loaders. */
export const MODEL_TABLE_CONVERTER = "wf-validate --convert-model-table <file>...";

const ChoiceSchema = z
  .object({ model: z.string().regex(/^\S+$/), effort: CodexEffortSchema })
  .strict();

export function choiceText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const words = value.trim().match(/^(\S+)\s+(\S+)$/);
  return words ? { model: words[1], effort: words[2] } : value;
}

const FallbackSchema = z.preprocess(
  choiceText,
  ChoiceSchema.extend({ effort: EffortSchema }).refine(
    c => !c.model.startsWith(CODEX_MODEL_PREFIX) && !c.model.startsWith(CLAUDE_ACCOUNT_PREFIX),
    {
      message: "fallback must name a Claude model",
    },
  ),
);

export const ModelSelectionObjectSchema = ChoiceSchema.extend({
  account: CodexAccountsSchema.optional(),
  service_tier: CodexServiceTierSchema.optional(),
  fallback: z
    .string()
    .transform((text, ctx) => {
      const result = FallbackSchema.safeParse(text);
      if (result.success) return result.data;
      ctx.addIssue({ code: "custom", message: "expected a Claude fallback as <model> <effort>" });
      return z.NEVER;
    })
    .optional(),
});

const ModelSelectionSchema = z.preprocess(
  choiceText,
  ModelSelectionObjectSchema.superRefine((row, ctx) => {
    const fail = (message: string): void => ctx.addIssue({ code: "custom", message });
    if (row.model.startsWith(CODEX_MODEL_PREFIX)) {
      if (row.model === CODEX_MODEL_PREFIX) fail("a Codex row needs a model ID after codex:");
      if (row.account === undefined) fail("a Codex row needs account");
      if (row.fallback === undefined) fail("a Codex row needs fallback: <model> <effort>");
    } else if (row.model.startsWith(CLAUDE_ACCOUNT_PREFIX)) {
      fail("a Claude row names the plain model; `account: <name>` runs it on that account");
    } else if (row.fallback !== undefined || row.effort === "ultra") {
      fail("fallback and ultra belong to a Codex row");
    } else if (row.service_tier !== undefined) {
      fail("service_tier belongs to a Codex row");
    } else if (Array.isArray(row.account)) {
      // No chain: a limited stage waits for its own account's reset and never moves to another one by itself.
      fail("a Claude row names one account, not a list");
    }
  }),
);

export type ModelSelection = z.infer<typeof ModelSelectionSchema>;
export type ModelRow = ModelSelection & { from: number; upto: number; accountChain?: CodexChain };

/** Read ranges in source order. Files supply Maps because JS objects enumerate integer keys first. */
export function modelRanges(value: unknown): [string, unknown][] | undefined {
  if (value instanceof Map) return [...value].map(([key, row]) => [String(key), row]);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return Object.entries(value);
}

/** Parse ordered range keys for any stage or band value schema. */
export function difficultyRangesSchema<T, I>(choice: z.ZodType<T, z.ZodTypeDef, I>) {
  return z.unknown().transform((value, ctx): { from: number; upto: number; choice: T }[] => {
    const fail = (message: string, path: (string | number)[] = []): void =>
      ctx.addIssue({ code: "custom", message, path });
    const entries = modelRanges(value);
    if (!entries) {
      fail(
        Array.isArray(value)
          ? `old difficulty rows: run ${MODEL_TABLE_CONVERTER}`
          : "expected a map of difficulty ranges",
      );
      return z.NEVER;
    }
    let previous: { from: number; upto: number } | undefined;
    const rows: { from: number; upto: number; choice: T }[] = [];
    for (const [key, value] of entries) {
      const range = /^([1-9]|10)(?:-([1-9]|10))?$/.exec(key);
      const from = Number(range?.[1]);
      const upto = Number(range?.[2] ?? range?.[1]);
      if (!range || upto < from) {
        fail(`invalid difficulty range "${key}": use N or N-M within 1..10`, [key]);
        continue;
      }
      if (previous && from < previous.from) fail(`range "${key}" is out of order`, [key]);
      else if (previous && from <= previous.upto)
        fail(`range "${key}" overlaps the previous range`, [key]);
      previous = { from, upto };
      const selection = choice.safeParse(value);
      if (!selection.success) {
        for (const issue of selection.error.issues) {
          if (typeof value === "string" && issue.code === "invalid_type" && issue.path.length === 0)
            fail("expected <model> <effort>", [key]);
          else ctx.addIssue({ ...issue, path: [key, ...issue.path] });
        }
        continue;
      }
      rows.push({ from, upto, choice: selection.data });
    }
    return rows;
  });
}

export const ModelRangesSchema = difficultyRangesSchema(ModelSelectionSchema).transform(
  (rows): ModelRow[] => rows.map(({ from, upto, choice }) => ({ from, upto, ...choice })),
);

/** One source format: named stage range maps, visit thresholds and review class choices. */
export const ModelTableObjectSchema = z
  .object({
    stages: z.record(ModelRangesSchema).optional(),
    escalate: z.record(z.number().int().positive()).optional(),
    review: z.record(ModelSelectionSchema).optional(),
    rows: z
      .unknown()
      .superRefine((_value, ctx) => {
        ctx.addIssue({
          code: "custom",
          message: `old model table rows: run ${MODEL_TABLE_CONVERTER}`,
        });
      })
      .optional(),
  })
  .strict()
  .transform(({ stages, ...rest }, ctx) => {
    if (!stages?.execute) {
      ctx.addIssue({
        code: "custom",
        path: ["stages", "execute"],
        message: "model_table needs stages.execute",
      });
      return z.NEVER;
    }
    const resolved: Record<string, ModelRow[]> & { execute: ModelRow[] } = {
      ...stages,
      execute: stages.execute,
    };
    const { escalate, review } = rest;
    return { stages: resolved, ...(escalate && { escalate }), ...(review && { review }) };
  });

export type ModelTable = z.infer<typeof ModelTableObjectSchema>;

/**
 * A task workflow's `driver:` — the cheap agent that drives one task session for the dispatcher.
 * `prompt_ref` = the driver's instructions: a bare name (`task-driver`) is a shipped one
 * (`templates/drivers/<name>.md`), anything else a path (absolute, `~/…`, or relative to the session's cwd).
 * `agent_type` = the Agent call's `subagent_type` (default `workflow:driver`, the plugin's agents/driver.md:
 * workflow tools plus Agent / SendMessage / Read only, so the driver cannot edit code).
 * `start` of a session of such a workflow answers with the exact Agent call (src/driver.ts).
 */
export const DriverObjectSchema = z
  .object({
    model: z.string().min(1),
    effort: EffortSchema,
    prompt_ref: z.string().min(1),
    agent_type: z.string().min(1).optional(),
  })
  .strict();

/**
 * A dispatching workflow's `dispatcher:` — the cheap agent that drives the DISPATCHER session itself
 * (admission, task starts, driver spawns, slot bookkeeping) for the main conversation. Opt-in:
 * `env` = the environment variable that turns it on (absent = always on); off, the workflow is as if
 * it declared none. `after` = the state the main conversation still drives itself (building the
 * queue); the reply that leaves it repeats the block. `prompt_ref` / `agent_type` as in `driver:`
 * (default type `workflow:dispatcher`). At `report`, `collect` and `dispatch` the reply hands off
 * to an unlinked dispatcher. Task starts require the linked dispatcher's agent id as `actor`.
 * No `agent_step` or one-agent-per-visit reading of the session's children.
 * `refresh` is a retired key (the engine no longer replaces a dispatcher on its own: the agent auto-compacts):
 * accepted and ignored, so a workflow written for an earlier release still loads.
 */
export const DispatcherObjectSchema = z
  .object({
    model: z.string().min(1),
    effort: EffortSchema,
    prompt_ref: z.string().min(1),
    agent_type: z.string().min(1).optional(),
    env: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "an environment variable name")
      .optional(),
    after: z.string().min(1).optional(),
    refresh: z.unknown().optional(),
  })
  .strict();

/** A context key name: what `{{context.<key>}}` reads. */
const CONTEXT_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A task workflow's `resume:` — how the engine chooses, at a step that wakes an agent it already ran
 * (a fix round's worker), between `SendMessage` to that agent and a fresh spawn with a handoff brief.
 * `agent` = the context key holding the agent's id; `tokens` = the context key its tokens are kept in
 * (read only when its transcript has no readable turn). The agent was warm when its transcript changed
 * less than `idle_minutes` ago (default 60, the prompt cache's life): it is resumed. A cold one is
 * respawned when its context is above `context_tokens` (default 50000). `model` / `effort` are
 * templates for the spawn (empty = the step's usual); `after_respawn` is a template appended to the
 * spawn instruction (what to record of the new agent).
 */
export const ResumeObjectSchema = z
  .object({
    agent: z.string().regex(CONTEXT_KEY, "a context key name"),
    tokens: z.string().regex(CONTEXT_KEY, "a context key name").optional(),
    idle_minutes: z.number().positive().optional(),
    context_tokens: z.number().int().positive().optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    after_respawn: z.string().min(1).optional(),
  })
  .strict();

/**
 * A state's `resume:` — the step the engine renders as `{{resume}}`: `message` is what goes to the
 * agent when it is resumed (a template), `brief` the prompt of a fresh one (a template; required
 * unless `never_respawn`). `never_respawn: true` marks a step whose agent is always resumed, however
 * cold (a fix round whose worker's own reasoning matters).
 */
export const ResumeStepSchema = z
  .object({
    message: z.string().min(1),
    brief: z.string().min(1).optional(),
    never_respawn: z.boolean().optional(),
  })
  .strict();

/**
 * A state's `delivers:` — the context key the agent the state waits on writes its deliverable to (a bare
 * string is the key alone). The `context_set` of that key while the session stands at the state is the
 * DELIVERY: the engine records it (`SessionState.delivery`), tells the driver and the dispatcher at their
 * next `status` / `transition`, and fills `tokens` (the context key an agent's tokens are kept in) from the
 * agent's transcript. `agent` = the context key holding the agent's id; absent, the latest non-driver agent
 * linked to the session at this visit of the state.
 */
export const DeliversObjectSchema = z
  .object({
    key: z.string().regex(CONTEXT_KEY, "a context key name"),
    tokens: z.string().regex(CONTEXT_KEY, "a context key name").optional(),
    agent: z.string().regex(CONTEXT_KEY, "a context key name").optional(),
  })
  .strict();

export const DeliversSchema = z.union([
  z.string().regex(CONTEXT_KEY, "a context key name"),
  DeliversObjectSchema,
]);

export type Delivers = z.infer<typeof DeliversObjectSchema>;

/** A state's `delivers:` in its one object form (the bare key is `{ key }`). */
export const deliversOf = (d: z.infer<typeof DeliversSchema> | undefined): Delivers | undefined =>
  d === undefined ? undefined : typeof d === "string" ? { key: d } : d;

export type Resume = z.infer<typeof ResumeObjectSchema>;
export type ResumeStep = z.infer<typeof ResumeStepSchema>;

/** The engine's choice at a `resume:` step, recorded when the state is entered: what `{{resume}}` shows and `status` lists. */
export interface ResumeChoice {
  /** The stack frame and its workflow the state was entered in: a sub-workflow's own state of the same name is another step. */
  readonly frame: number;
  readonly workflow: string;
  readonly state: string;
  /** The state's visit number the choice was made at. */
  readonly visit: number;
  readonly choice: "resume" | "respawn";
  /** The agent's id (empty when the context named none). */
  readonly agent: string;
  /** Whole minutes since the agent's transcript last changed; absent when it could not be found. */
  readonly idle_minutes?: number;
  /** The agent's context: its last turn's size, else the `tokens` key. */
  readonly context?: number;
  readonly context_source?: "transcript" | "tokens";
  readonly reason: string;
  readonly at: string;
  /** The text `{{resume}}` renders to. */
  readonly instruction: string;
}

/**
 * A human wait (`human:` on a prompt state): the task waits for its owner's answer. Entering it records the
 * question and what to show, frees the task's window slot (its queue line goes `awaiting`) and holds the session
 * at the state; an answer, recorded by the `answer` tool or the dashboard, is one of the state's transitions.
 */
export const HumanWaitSchema = z
  .object({
    // the question for the owner; a template like `prompt`
    question: z.string().min(1),
    // links and files to show beside it; each a template, a value of several lines gives one entry per line
    show: z.array(z.string()).optional(),
    // the context key the answer's text goes to when the session leaves the state (default `human_answer`)
    answer_key: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "answer_key is a context key name")
      .optional(),
    // the answers that pass the line's `human_gate:` (default: every one)
    passes: z.array(z.string()).nonempty().optional(),
    // the waiting line also gives up its `touches:` claim (not an `exclusive:` or `owner:` one) while it waits, so a line that overlaps it can run
    frees_touches: z.boolean().optional(),
    // the state a passing answer enters instead of its target when the repo's HEAD moved during the wait (the project's rebase route)
    moved: z.string().optional(),
    // a command run once in the session's cwd when the session ends: it stops what the wait holds (a preview server, a port)
    stop: z.string().min(1).optional(),
    // Run once on pickup before announcing the wait.
    resume: z.string().min(1).optional(),
  })
  .strict();

export type HumanWaitSpec = z.infer<typeof HumanWaitSchema>;

/** The default context key a human answer's text is written to. */
export const HUMAN_ANSWER_KEY = "human_answer";

export type Driver = z.infer<typeof DriverObjectSchema>;
export type Dispatcher = z.infer<typeof DispatcherObjectSchema>;

// Single source of truth for state fields. Tool schemas derive from this.
// To hide internal fields from tools: StateDefinitionSchema.omit({ _field: true })
export const StateDefinitionSchema = z
  .object({
    // Resolve this rerun state's model keys from the Claude rows when the failure policy allows it.
    claude_fallback: z.literal(true).optional(),
    prompt: z.string().optional(),
    // The resume-or-respawn step `{{resume}}` renders in this state's prompt (workflow-level `resume:` holds the thresholds)
    resume: ResumeStepSchema.optional(),
    // The context key the agent this state waits on delivers to: its `context_set` is the delivery (see `DeliversObjectSchema`)
    delivers: DeliversSchema.optional(),
    transitions: z.record(z.string()).optional(),
    terminal: z.boolean().optional(),
    outcome: z.enum(["complete", "fail"]).optional(),
    // On a terminal state: when the session enters it, its own queue line (context `queue_file` + `task`)
    // that is still `running` is marked `failed` or `released` by the engine, so no line stays running
    // with no pipeline behind it. A line already marked is left as it is.
    queue_mark: z.enum(["failed", "released"]).optional(),
    max_visits: z.number().int().positive().optional(),
    // Reset these other states’ max_visits budgets on entry.
    resets_visits: z.array(z.string()).optional(),
    // a move past max_visits enters this state instead of being refused
    on_exhausted: z.string().optional(),
    // Route around a state when none of the stages it reads has a row for the difficulty.
    on_skip: z.string().min(1).optional(),
    sub_workflow: z.string().optional(),
    on_complete: z.string().optional(),
    on_fail: z.string().optional(),
    task: z.string().optional(),

    // The state asks its parent a question: entering it logs an `ask` event, leaving it an `answer`
    // (the live workflow map draws the pair)
    ask: z.literal("parent").optional(),

    // The state waits for a human (see `HumanWaitSchema`): its queue line frees the window slot until answered
    human: HumanWaitSchema.optional(),

    // Live workflow map: `false` keeps the state out of the band's stations (an exec helper), `true`
    // makes it one off the shortest path, and on a terminal picks the success end (src/stations.ts)
    station: z.boolean().optional(),

    // Skill gate: require skills to be loaded before proceeding
    skills: z.array(z.string()).optional(),

    // Include project-specific workflow list in prompt
    include_workflows: z.boolean().optional(),

    // Deliver a short digest instead of the full prompt when this state's
    // full prompt was already delivered once in this server process (the
    // agent's context already holds it; status() always returns the full text)
    digest_on_repeat: z.boolean().optional(),

    // Always deliver the full prompt, also on a revisit: the state's text carries what the agent must do
    // THIS time (a fresh session to start, a value that changed), not a rule it can recall from the first visit.
    full_on_revisit: z.boolean().optional(),

    // Template (rendered like `prompt`) shown on a revisit instead of the generic
    // "Revisit #N" line, for per-visit data such as an exec's {{stdout}}
    revisit_prompt: z.string().optional(),

    // Names of the prompt's template vars that are a SAFETY SIGNAL (a held window, a gate): the reply of a revisit
    // (`Revisit #N` / `revisit_prompt` / a digest) carries a one-line notice for each that is non-empty;
    // a context key is written `context.<key>`
    signal_vars: z.array(z.string().regex(/^\w+(\.\w+)?$/u)).optional(),

    // seconds the state may go with no engine call before `sessions` / `status` mark the session
    // STALE (0 = never); unset = the state type's default (`STALE_AFTER_DEFAULTS` in stale.ts)
    stale_after: z.number().int().nonnegative().optional(),

    // the silent-agent watch at this state, seconds, over the queue header's `agent_ping_after` /
    // `agent_parent_after`: silence before the driver is pinged (0 = no watch here), and after the
    // ping before the parent is told
    ping_after: z.number().int().nonnegative().optional(),
    parent_after: z.number().int().positive().optional(),

    // Action state fields
    type: z.enum(["prompt", "exec", "fetch"]).optional(),

    // exec
    command: z.string().optional(),
    cwd: z.string().optional(),
    // ms; counts the run, not a pool wait (its own lease's, or its session's `wf-run` waiter's, up to 4x)
    timeout: z.number().positive().optional(),
    env: z.record(z.string()).optional(),
    // Re-evaluate a read-only routing decision after adopting a previous server's exec.
    recheck_on_resume: z.boolean().optional(),
    background: z.boolean().optional(),
    max_output: z.number().int().positive().optional(), // stdout/stderr truncation limit in bytes (default 10KB)
    // heavy work: lease `threads` and/or named `locks` from the machine-wide
    // pool before running (wait_timeout seconds, then exit 75); foreground exec only
    resource: ResourceSchema.optional(),
    // run the command as N shards, each under its own pool lease; exit 0 only if every shard exits 0
    fanout: FanoutSchema.optional(),
    // start the command and route on at once; its result is written to the context when it ends
    detach: DetachObjectSchema.optional(),
    // exec killed by its `timeout` (exit 124) routes here instead of on_error/cases
    on_timeout: z.string().optional(),

    // fetch
    url: z.string().optional(),
    method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"]).optional(),
    headers: z.record(z.string()).optional(),
    body: z.string().optional(),

    // shared action routing
    on_success: z.string().optional(),
    on_error: z.string().optional(),
    cases: z.record(z.string()).optional(),
    default: z.string().optional(),
    success_prompt: z.string().optional(),
    error_prompt: z.string().optional(),
    retry: z
      .object({ max: z.number().int().positive(), interval: z.number().int().positive() })
      .strict()
      .optional(),
    context_set: z.record(z.string()).optional(), // auto-set context keys after action succeeds; values are templates (e.g. "{{stdout}}")
  })
  .strict(); // an unknown key is a typo, never a silently ignored field

export type StateDefinition = z.infer<typeof StateDefinitionSchema>;

export const WorkflowDefinitionSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    initial: z.string().min(1),
    max_transitions: z.number().int().positive().optional().default(50),
    model_table: ModelTableObjectSchema.optional(),
    resume: ResumeObjectSchema.optional(),
    driver: DriverObjectSchema.optional(),
    dispatcher: DispatcherObjectSchema.optional(),
    // Live map: `false` keeps a root session of this workflow with no children (a conversation, not a task) off the map
    map: z.boolean().optional(),
    states: z.record(StateDefinitionSchema),
  })
  .strict();

export const ResolvedWorkflowSchema = WorkflowDefinitionSchema.extend({
  model_table: z.custom<ModelTable>().optional(),
});

export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

/**
 * A workflow YAML file as written. With `extends: <workflow>` it is a heir:
 * the base's states plus its own (a state of the same name replaces the
 * base's whole), and `initial` / `max_transitions` / `description` / `model_table` / `resume` / `driver` / `dispatcher` from the
 * heir where it sets them. Without `extends`, `initial` and `states` are required.
 */
export const WorkflowFileObjectSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    extends: z.string().min(1).optional(),
    initial: z.string().min(1).optional(),
    max_transitions: z.number().int().positive().optional(),
    model_table: ModelTableObjectSchema.optional(),
    resume: ResumeObjectSchema.optional(),
    driver: DriverObjectSchema.optional(),
    dispatcher: DispatcherObjectSchema.optional(),
    map: z.boolean().optional(),
    states: z.record(StateDefinitionSchema).optional(),
  })
  .strict();

export const WorkflowFileSchema = WorkflowFileObjectSchema.refine(
  f => f.extends !== undefined || (f.initial !== undefined && f.states !== undefined),
  { message: "a workflow without extends needs initial and states" },
);

export type WorkflowFile = z.infer<typeof WorkflowFileSchema>;

// --- Action Result (from exec/fetch states) ---

export interface ActionResult {
  readonly type: "exec" | "fetch";
  readonly success: boolean;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exit_code?: number;
  readonly status?: number;
  readonly body?: string;
  readonly error?: string;
  readonly pid?: number;
  readonly duration_ms?: number;
  /** Time spent waiting for a pool lease (`resource:` execs); not part of duration_ms. */
  readonly wait_ms?: number;
  /** Threads the pool granted a `resource:` exec (absent when it got no lease). */
  readonly threads_granted?: number;
  /** A `fanout:` exec's instances, in shard order. */
  readonly shards?: readonly ShardResult[];
}

/** One instance of a `fanout:` exec. */
export interface ShardResult {
  /** `i/N` (1-based) for `count`, the item line for `items_command`. */
  readonly shard: string;
  readonly exit_code: number;
  readonly duration_ms: number;
  readonly wait_ms: number;
  readonly threads_granted?: number;
}

// --- Session State (persisted as JSON) ---

export interface StackFrame {
  readonly workflow: string;
  readonly current_state: string;
  readonly state_visits: Record<string, number>;
  readonly total_transitions: number;
  /** Dispatcher handoff for a nested campaign, discarded when this frame returns. */
  readonly dispatcher?: {
    readonly call: string;
    readonly after?: string;
    readonly agent_id?: string;
  };
  /** The visits each state had when an answer left a human wait: `max_visits` of the other states counts from there, so an owner's round does not use up the worker's or reviewer's cap. */
  readonly round_base?: Record<string, number>;
  /** Lifetime visit count at each explicit budget reset. */
  readonly visit_base?: Record<string, number>;
  /** Lifetime visit counts at the start of the current task attempt. */
  readonly task_retry_base?: Record<string, number>;
}

export interface HistoryEntry {
  readonly frame: number;
  readonly at: string;
  readonly from?: string;
  readonly to?: string;
  readonly via?: string;
  readonly event?: string;
  readonly workflow?: string;
  readonly actor?: string;
  readonly detail?: string;
  readonly exit_code?: number;
  readonly duration_ms?: number;
  readonly wait_ms?: number;
  readonly threads_granted?: number;
  /** A leased exec's step: `<project>|<workflow>|<state>` (project = the session cwd's git root). */
  readonly step_key?: string;
  readonly shards?: readonly ShardResult[];
}

export type SessionOutcome = "completed" | "failed" | "abandoned";

/**
 * The files of a foreground exec started detached in its own process group:
 * its output goes to `out` / `err` and its exit code to `rc`, so the run
 * outlives the server and a later one can take its result over.
 */
export interface DetachedRun {
  readonly pgid: number;
  readonly out: string;
  readonly err: string;
  readonly rc: string;
  readonly started_at: string;
  /** Machine boot time when it started: a different boot means the process is gone whatever its pgid shows. */
  readonly boot_ms: number;
}

/**
 * Where a parent stood when an agent was linked to its child: the active frame's workflow, state and
 * that state's visit. A later visit of the same state makes the agent an earlier visit's.
 */
export interface AgentStep {
  readonly workflow: string;
  readonly state: string;
  readonly visit: number;
}

/**
 * One `link_agent` call as the ledger's per-agent spend reads it: when it ran and the parent's state (and
 * the stage that state spawns on) the agent was linked at. A same agent linked again adds a row, so its turns
 * split at each link's time (`measureSpend`). Unlike `agent_step` it is recorded under any parent.
 */
export interface AgentLink {
  readonly agent_id: string;
  /** ISO time of the call. */
  readonly at: string;
  /** The parent's active state at the call; absent when the session has no active parent. */
  readonly state?: string;
  /** The first stage that state spawns on (`stagesSpawned`); absent when it spawns none. */
  readonly stage?: string;
  /** What the agent is to the session: `driver` (the agent that drives it) or another role (`worker`, `decider`, ...). Absent on a link made before roles. */
  readonly role?: string;
  /** The linked session's OWN step at the call; recorded for a non-driver link, which `agent_step` never holds. */
  readonly step?: AgentStep;
}

/** The role of the agent that drives a session: the one `agent_id` names. */
export const DRIVER_ROLE = "driver";

/** What a role name may be: lower-case words joined by `-` or `_`. */
export const ROLE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * An agent's delivery at a state that declares `delivers:`: the `context_set` of the deliverable key at
 * this step. It stands only while the session is still at the step it was made at (a move off it ends it).
 */
export interface Delivery extends AgentStep {
  readonly key: string;
  readonly at: string;
  /** The agent the tokens were read from (its transcript), when one could be named. */
  readonly agent?: string;
  /** The tokens context key the engine filled, and what it wrote: the value the key held when the step's first delivery came, plus the agent's context. */
  readonly tokens?: { readonly key: string; readonly base: number; readonly value: number };
}

/** The engine server process that runs a step: its pid and start time (`ps -o lstart`, absent when unread). */
export interface ServerRef {
  readonly pid: number;
  readonly start?: string;
}

/**
 * A `detach:` job, kept on its session under its result key: one per key. It is live until `ended_at`
 * is written, with the result, into the session context.
 */
export interface DetachedJob {
  readonly id: string;
  /** Which launch of this key it is: a write of an older snapshot never brings an older job back. */
  readonly seq: number;
  readonly started_at: string;
  /** The process and its files; absent once ended. */
  readonly run?: DetachedRun;
  /** ms from `started_at` after which the job is killed (exit 124). */
  readonly timeout?: number;
  readonly max_output?: number;
  readonly stdout?: "line" | "all";
  readonly ended_at?: string;
  readonly exit_code?: number;
}

/** A session's foreground exec in flight, recorded so a resume can take it over. */
export interface RunningExec extends DetachedRun {
  readonly frame: number;
  readonly state: string;
  /** The server that runs it: while that server lives, no other server of the same owner adopts it. */
  readonly server?: ServerRef;
}

/** Session context record written under the storage lock by the Claude limit hooks and pane. */
export const CLAUDE_LIMIT_WAKE_KEY = "claude_limit_wake";

export interface SessionState {
  /** The build of the server that last wrote the session: what the plan pane compares the dashboard's answers with. */
  readonly engine_build?: EngineBuild;
  /** Most recent exhausted Claude statusline window for this owning conversation. */
  readonly claude_statusline_reset?: { readonly owner: string; readonly resetAt: number };
  readonly session_id: string;
  readonly parent_session_id?: string;
  readonly root_session_id?: string;
  /** Inherited from the parent at start; `set_priority` changes it for the session and its descendants. Absent = normal. */
  readonly priority?: PriorityLevel;
  /** The pool offset of the queue line this session (or its ancestor) runs: added to the level in a lease's priority. Absent = 0. */
  readonly task_offset?: number;
  readonly stack: StackFrame[];
  readonly active_frame: number;
  readonly started_at: string;
  readonly updated_at: string;
  readonly history: HistoryEntry[];
  readonly overrides: Record<string, WorkflowOverrides>;
  readonly context: Record<string, unknown>;
  /** A root close or stop with a failure reason requests a failed mark at an unmarked root terminal. */
  readonly fail_queue_on_terminal?: true;
  readonly outcome?: SessionOutcome;
  readonly soft_terminal?: boolean;
  readonly last_action_result?: ActionResult;
  readonly background_pids?: Record<string, number>;
  readonly pending_pop?: { readonly outcome: "complete" | "fail" };
  readonly global_state_visits?: Record<string, number>;
  readonly skill_epoch?: number;
  readonly loaded_skills?: Record<string, number>;
  /** Set while the Claude Code process that owned the session is gone; `resume` clears it. */
  readonly suspended_at?: string;
  /** The Claude Code conversation that owns the session (pickup updates it with the owner PID). */
  readonly claude_session_id?: string;
  /** Source conversation of a restart pickup whose descendant writes are still pending. */
  readonly pending_pickup_from?: string;
  /** The Agent-tool id of the sub-agent driving this session (`link_agent`, role `driver`): a later link of another role never replaces it. */
  readonly agent_id?: string;
  /** Every agent `link_agent` ever linked to this session, in order (`agent_id` is only the latest driver: a respawned driver replaces it): what the ledger's spend sums. */
  readonly linked_agents?: readonly string[];
  /** Every `link_agent` call on this session, in order: what the ledger attributes each agent's spend to a state and stage by. */
  readonly agent_links?: readonly AgentLink[];
  /** The parent's step the driver's `link_agent` ran at; absent unless the parent was an active session of a `driver:` workflow then. */
  readonly agent_step?: AgentStep;
  /** The engine's resume-or-respawn choice at the latest entered state that declares `resume:`. */
  readonly resume_choice?: ResumeChoice;
  /** The latest delivery of a state's `delivers:` key; live only while the session stands at the step it names. */
  readonly delivery?: Delivery;
  /** The silent-agent watch's records, by agent id: written by the watchdog, never a move of the session. */
  readonly agent_watch?: Readonly<Record<string, AgentWatchRecord>>;
  readonly running_exec?: RunningExec;
  /** The `detach:` jobs of this session by result key; they outlive the state that started them. */
  readonly detached_jobs?: Readonly<Record<string, DetachedJob>>;
  /** The parent asked the current Codex limit wait to take its success route. */
  readonly codex_retry_requested?: true;
  /**
   * The action state a server began and has not routed yet, written before its
   * exec waits for a lease or spawns: left without a `running_exec` by a server
   * that is gone, the step never started, and its new owner runs it again.
   */
  readonly pending_action?: PendingAction;
  /** Completed action awaiting a route after the transition cap is raised. */
  readonly capped_action_result?: {
    readonly frame: number;
    readonly state: string;
    readonly result: ActionResult;
  };
  /** An automatic slot pick must record a wake in the same write that enters dispatch. */
  readonly wake_on_dispatch?: true;
  /** Set while the step's exec waits for a pool lease past the pool's `starve_after`: since when, and why. */
  readonly pool_starved?: { readonly since: string; readonly note: string };
  /** Set while the session stands at a human wait state. */
  readonly human_wait?: HumanWait;
  readonly human_resume_warning?: string;
  /** The `stop` commands of the human waits the session entered, run once when it ends. */
  readonly human_holds?: readonly HumanHold[];
}

/** A human wait the session stands at (`human:`): what it asks, what it shows, and the answer once recorded. */
export interface HumanWait {
  readonly frame: number;
  readonly state: string;
  readonly visit: number;
  readonly since: string;
  readonly question: string;
  readonly show: readonly string[];
  /** The state's transitions: the answers it takes. */
  readonly routes: readonly string[];
  /** HEAD of the session's repo when the wait began; absent outside git. */
  readonly head?: string;
  readonly answer?: HumanAnswer;
}

export interface HumanAnswer {
  readonly route: string;
  readonly text: string;
  readonly at: string;
  /** Who recorded it: `main` (the `answer` tool), `dashboard`. */
  readonly by: string;
  /** The wake of the session's linked driver that the workflow module owes; absent for a module-mode dispatcher, which wakes it itself. */
  readonly driver?: AnsweredDriver;
}

/** The driver an answer's wake goes to, and what the host said of it. */
export interface AnsweredDriver {
  readonly agent: string;
  readonly delivered_at?: string;
  /** The host delivered nothing: the driver is gone, so the verdict is to re-spawn it. */
  readonly refused?: { readonly at: string; readonly reason: string };
  /** The module's claim on the send (`changeWakeClaim`). */
  readonly claim?: unknown;
}

/** What a human wait holds while the slot is free (a preview server): its `stop` command, run once when the session ends. */
export interface HumanHold {
  readonly state: string;
  readonly command: string;
  readonly cwd: string;
}

/** Where a session's unrouted action step is: its frame and state. */
export interface PendingAction {
  readonly frame: number;
  readonly state: string;
  readonly at: string;
  /** When a `resource:` / `fanout:` exec's run began (its first lease granted): its stall clock starts there. */
  readonly run_at?: string;
  /** The server that runs the step: while that server lives, no other server of the same owner runs it again. */
  readonly server?: ServerRef;
  /** The automatic chain reached its per-call limit before this step: nothing runs it until the next call continues it. */
  readonly chain_paused?: true;
}

export interface WorkflowOverrides {
  readonly add_states?: Record<string, StateDefinition>;
  readonly modify_states?: Record<string, Partial<StateDefinition>>;
  readonly add_transitions?: Array<{ from: string; name: string; to: string }>;
  readonly remove_transitions?: Array<{ from: string; name: string }>;
}

// --- Tool input schemas ---

export const START_CWD_DESCRIPTION =
  "Absolute path of an existing directory the session works in (e.g. a sub-agent's git worktree); " +
  "exec states without their own cwd run there. Start checks model tables against this project's YAML settings. " +
  "Default: the server's cwd";

export const START_PRIORITY_DESCRIPTION =
  "Priority level of the session's pool leases: low | normal | high | urgent. Default: the parent session's level, else the project's `.claude/workflows/settings.yaml` priority, else normal";

export const WorkflowStartInputSchema = z.object({
  workflow: z.string().optional().describe('Name of the workflow to start. Defaults to "entry"'),
  actor: z.string().optional().describe("Identity of the agent performing this action"),
  parent_session_id: z.string().optional().describe("Parent session ID for sub-agent tracking"),
  cwd: z.string().optional().describe(START_CWD_DESCRIPTION),
  priority: PriorityLevelSchema.optional().describe(START_PRIORITY_DESCRIPTION),
});

export const WorkflowTransitionInputSchema = z.object({
  session_id: z.string().describe("Session identifier"),
  transition: z.string().describe("Name of the transition to take"),
  actor: z.string().optional().describe("Identity of the agent performing this action"),
});

/** A `status` key that is not a context key: the session's current transitions (a context key of this name wins). */
export const STATUS_ROUTES_KEY = "routes";

/** A `status` key that is not a context key: a task session's queue line as written (a context key of this name wins). */
export const STATUS_QUEUE_LINE_KEY = "queue_line";

export const STATUS_KEY_DESCRIPTION =
  "Return only this context key's FULL value (status cuts every value to 200 chars). `routes` (when the context has no such key): the session's transitions at its current state, `a|b|c`. `queue_line` (likewise, on a task session): its line of the queue (`queue_file` + `task` in context) as YAML, an archived line from the archive — the way to READ a line, `queue_edit` writes it. `module_dispatch` (likewise): what the workflow module owes a dispatching session in module mode, as JSON; refused on a session a dispatcher agent drives, which reads `status` with no key. `handback:<id>` (on a dispatching session, the call a delivered hand-back line names): that record whole, its text and the `Main:` line saying what to do";

export const WorkflowStatusInputSchema = z.object({
  session_id: z.string().describe("Session identifier"),
  key: z.string().optional().describe(STATUS_KEY_DESCRIPTION),
});

export const WorkflowContextSetInputSchema = z.object({
  session_id: z.string().describe("Session identifier"),
  key: z.string().describe("Context key"),
  value: z.unknown().describe("Context value"),
  actor: z.string().optional().describe("Identity of the agent performing this action"),
});

export const WorkflowModifyInputSchema = z.object({
  session_id: z.string().describe("Session identifier"),
  add_state: StateDefinitionSchema.extend({ name: z.string() })
    .optional()
    .describe("Add a new state to the current workflow"),
  add_transition: z
    .object({
      from: z.string(),
      name: z.string(),
      to: z.string(),
    })
    .optional()
    .describe("Add a transition between states"),
  remove_transition: z
    .object({
      from: z.string(),
      name: z.string(),
    })
    .optional()
    .describe("Remove a transition"),
});

export const WorkflowCreateInputSchema = z.object({
  name: z.string().min(1).describe("Workflow name (used as filename)"),
  definition: z
    .object({
      description: z.string().optional(),
      initial: z.string().min(1),
      max_transitions: z.number().int().positive().optional(),
      states: z.record(StateDefinitionSchema),
    })
    .describe("Full workflow definition"),
});

export const WorkflowAbortInputSchema = z.object({
  session_id: z.string().describe("Session identifier"),
});

export const WorkflowListInputSchema = z.object({}).optional();

export const WorkflowSessionsInputSchema = z.object({}).optional();

// --- Constants ---

export const MAX_STACK_DEPTH = 10;
export const DEFAULT_MAX_TRANSITIONS = 50;
export const LOCK_STALE_MS = 5000;
export const KEEP_TERMINAL_SESSIONS = 3;
/** A suspended session nobody resumed for this many days is abandoned (`WF_SUSPENDED_TTL_DAYS`). */
export const DEFAULT_SUSPENDED_TTL_DAYS = 7;
