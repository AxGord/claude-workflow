// A task workflow's `model_table:` — difficulty → model/effort per named stage, its escalation and
// the reviewer's choice by the diff's class — as pure functions over a session's context and the
// visits of the frame that declares the table. The engine applies it on every write that sets one of
// its input keys or enters a state; this module holds no state.
import { z } from "zod";
import { codexModelId } from "./codex.js";
import type { CodexChain, ModelRow, ModelSelection, ModelTable, StateDefinition } from "./types.js";
import {
  CLAUDE_ACCOUNT_PREFIX,
  CODEX_MODEL_PREFIX,
  CodexChainSchema,
  CodexLaunchChainSchema,
  CodexModelSchema,
  DIFFICULTY_MAX,
  DIFFICULTY_MIN,
  ModelRangesSchema,
  ModelSelectionObjectSchema,
  accountChain,
  choiceText,
  difficultyRangesSchema,
} from "./types.js";

/** The context keys the table reads (`difficulty`, `review_class`) and writes (the rest). */
export const MODEL_KEYS = {
  difficulty: "difficulty",
  model: "model",
  effort: "effort",
  step: "model_step",
  reached: "model_reached",
  escalations: "escalations",
  reviewClass: "review_class",
  reviewModel: "review_model",
  reviewEffort: "review_effort",
  claimDifficulty: "claim_difficulty",
  stagesFirst: "stages_first",
  /** Output: per stage, where each run entered so far ran (`codex`, `claude`, `claude:<account>`, in order of first appearance). */
  stagesExecutors: "stages_executors",
  /** Input: `codex` opts the task in to the table's Codex rows; anything else runs their Claude `fallback`. */
  executor: "executor",
  /** Input: why the task's Codex rows fall back in claude mode, and its rows on a second Claude account run on this process's own. */
  executorFallback: "executor_fallback",
  /** Output: the account the execute row runs on (`account_<stage>` per stage): the first of a Codex chain in configured order, or the one a Claude row names; absent on a plain Claude row. */
  account: "account",
  /** Output: the row's whole account chain, comma-joined, in order (`accounts_<stage>` per stage): what `wf-codex --account` takes. */
  accounts: "accounts",
  /** Output: JSON launch entries for a configured band or tiered explicit row (`codex_account_chain_<stage>` per stage). */
  accountChain: "codex_account_chain",
} as const;

/** The value of `context.executor` that opts a task in to the table's Codex rows. */
export const CODEX_EXECUTOR = "codex";

/** Whether `model` runs on Codex (`codex:<id>`). */
export function isCodexModel(model: unknown): boolean {
  return typeof model === "string" && model.startsWith(CODEX_MODEL_PREFIX);
}

/** Whether `model` runs on a second Claude account (`claude:<model>`), in a process of its own. */
export function isAccountModel(model: unknown): boolean {
  return typeof model === "string" && model.startsWith(CLAUDE_ACCOUNT_PREFIX);
}

/** Whether the task was put back on its plain Claude rows (`executor_fallback`). */
function fellBack(context: Readonly<Record<string, unknown>>): boolean {
  const fallback = context[MODEL_KEYS.executorFallback];
  return typeof fallback === "string" && fallback.trim() !== "";
}

/** Whether the task's context runs the table's Codex rows: opted in and not fallen back. */
export function codexOn(context: Readonly<Record<string, unknown>>, wait = false): boolean {
  return context[MODEL_KEYS.executor] === CODEX_EXECUTOR && (wait || !fellBack(context));
}

/** A stage name, any that matches: each stage writes `model_<stage>` / `effort_<stage>`; the bundled workflows give plan, execute, review, review_verify and fix a meaning. */
export const STAGE_NAME = /^[a-z][a-z_]*$/;

/** Names whose `model_<x>` / `effort_<x>` keys the table writes for itself (`model_step`, `model_reached`) or whose bare key it owns. */
const RESERVED_STAGES: ReadonlySet<string> = new Set(["model", "effort", "step", "reached"]);

/** The stage a context key `model_<x>` / `effort_<x>` belongs to, if `x` can be a stage name. */
export function stageOfKey(key: string, prefix: "model" | "effort"): string | undefined {
  if (!key.startsWith(`${prefix}_`)) return undefined;
  const name = key.slice(prefix.length + 1);
  return STAGE_NAME.test(name) && !RESERVED_STAGES.has(name) ? name : undefined;
}

/** A state's model/effort stage references, with optional reads included for run attribution. */
export function stagesRead(state: unknown, requiredOnly = false): string[] {
  const text = JSON.stringify(state ?? null);
  const reads = requiredOnly
    ? text.replace(/\{\{\?context\.(?:model|effort)_[a-z][a-z_]*\}\}/g, "")
    : text;
  const names = new Set<string>();
  for (const m of reads.matchAll(/context\.(?:model|effort)_([a-z0-9_]+)/g)) {
    if (m[1] !== "step" && m[1] !== "reached") names.add(m[1]);
  }
  return [...names];
}

/**
 * The bare keys a spawn may read in place of a stage's own: a workflow without a stage table for it
 * (or one that falls back) names the task's `model` / `effort` for the execute spawn and
 * `review_model` / `review_effort` for the review spawn.
 */
const SPAWN_ALIASES: Readonly<Record<string, { model: string; effort: string }>> = {
  // review first: a review spawn that falls back to the bare `model` / `effort` reads those too, and
  // the first stage a state spawns on (the one `link_agent` records) must be review, not execute.
  review: { model: MODEL_KEYS.reviewModel, effort: MODEL_KEYS.reviewEffort },
  execute: { model: MODEL_KEYS.model, effort: MODEL_KEYS.effort },
};

/**
 * The stages a state SPAWNS on: those it reads as `context.model_<x>` and, in a prompt state, the
 * execute / review stage when it reads their bare keys. An exec reads the bare keys into its env and
 * spawns nothing, so it records none; the claim prompt names no value for that reason.
 */
export function stagesSpawned(state: unknown): string[] {
  const names = new Set(
    stagesRead(state).filter(name => STAGE_NAME.test(name) && !RESERVED_STAGES.has(name)),
  );
  const type = (state as { type?: unknown } | null)?.type;
  if (type !== "exec" && type !== "fetch") {
    const text = JSON.stringify(state ?? null);
    for (const [stage, alias] of Object.entries(SPAWN_ALIASES)) {
      if (new RegExp(`context\\.${alias.model}(?![a-z_])`).test(text)) names.add(stage);
    }
  }
  return [...names];
}

/**
 * `context` with the as-run row of each stage `names` not yet recorded (first value wins) and the executor
 * (`codex`, `claude`, or `claude:<account>` for a second account) of each run not yet recorded for its stage; null
 * when none is new. The row keeps the plain model on a second account: a model costs the same wherever it runs.
 */
export function recordStagesUsed(
  context: Readonly<Record<string, unknown>>,
  names: readonly string[],
): Record<string, unknown> | null {
  const was = (context[MODEL_KEYS.stagesFirst] ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...was };
  const wasKinds = (context[MODEL_KEYS.stagesExecutors] ?? {}) as Record<string, readonly string[]>;
  const kinds: Record<string, readonly string[]> = { ...wasKinds };
  for (const name of names) {
    const k = stageKeys(name);
    const alias = SPAWN_ALIASES[name];
    const model = context[k.model] ?? (alias && context[alias.model]);
    const effort = context[k.effort] ?? (alias && context[alias.effort]);
    if (typeof model !== "string" || typeof effort !== "string") continue;
    const onAccount = isAccountModel(model);
    if (!(name in next))
      next[name] = { model: onAccount ? model.slice(CLAUDE_ACCOUNT_PREFIX.length) : model, effort };
    const account = accountName(context[k.account] ?? context[MODEL_KEYS.account]);
    const kind = isCodexModel(model) ? "codex" : onAccount ? `claude:${account}` : "claude";
    if (!(kinds[name] ?? []).includes(kind)) kinds[name] = [...(kinds[name] ?? []), kind];
  }
  const grown =
    Object.keys(next).length !== Object.keys(was).length ||
    Object.entries(kinds).some(([n, v]) => v.length !== (wasKinds[n] ?? []).length);
  return grown
    ? { ...context, [MODEL_KEYS.stagesFirst]: next, [MODEL_KEYS.stagesExecutors]: kinds }
    : null;
}

/** The stages `escalate` moves; the others keep the difficulty's own row. */
const ESCALATING: ReadonlySet<string> = new Set(["execute", "fix"]);

/** The context keys of one stage. */
export function stageKeys(stage: string): {
  model: string;
  effort: string;
  account: string;
  accounts: string;
  accountChain: string;
} {
  return {
    model: `model_${stage}`,
    effort: `effort_${stage}`,
    account: `account_${stage}`,
    accounts: `accounts_${stage}`,
    accountChain: `codex_account_chain_${stage}`,
  };
}

/** `v` as a difficulty: a whole number in 1..10, given as a number or its decimal string; else null. */
export function parseDifficulty(v: unknown): number | null {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n >= DIFFICULTY_MIN && n <= DIFFICULTY_MAX ? n : null;
}

/** Why `v` is not a difficulty, for a refusal. */
export function difficultyError(v: unknown): string {
  return `difficulty "${String(v)}" is not a whole number ${DIFFICULTY_MIN}..${DIFFICULTY_MAX}`;
}

type Row = ModelRow;
type Rows = readonly Row[];
type FallbackEffort = NonNullable<Row["fallback"]>["effort"];

/** The stages whose model keys a state actually interpolates. */
export function stageModelsRead(state: StateDefinition): string[] {
  return [
    ...new Set(
      [...JSON.stringify(state).matchAll(/\{\{context\.model_([a-z][a-z_]*)\}\}/g)]
        .map(m => m[1])
        .filter(name => !RESERVED_STAGES.has(name)),
    ),
  ];
}

function rowAt(rows: Rows, difficulty: number): number {
  return rows.findIndex(row => row.from <= difficulty && difficulty <= row.upto);
}

/** The state is skippable at this difficulty if it reads stages and all have a gap here. */
export function absentStages(t: ModelTable, names: string[], difficulty: number): string[] {
  return names.every(name => Object.hasOwn(t.stages, name) && rowAt(t.stages[name], difficulty) < 0)
    ? names
    : [];
}

function hasGap(rows: readonly Pick<ModelRow, "from" | "upto">[]): boolean {
  return (
    rows.at(-1)?.upto !== DIFFICULTY_MAX ||
    rows.some((row, i) => row.from !== (rows[i - 1]?.upto ?? DIFFICULTY_MIN - 1) + 1)
  );
}

/** References to stages that this table leaves undefined. */
function undeclaredStages(
  t: ModelTable,
  states: Readonly<Record<string, StateDefinition>>,
): string[] {
  const read = new Set(Object.values(states).flatMap(state => stagesRead(state, true)));
  return [...read].filter(name => !Object.hasOwn(t.stages, name));
}

/** Validate coverage and references against the merged workflow and table. */
export function modelTableErrors(
  t: ModelTable,
  stateNames: ReadonlySet<string>,
  states?: Readonly<Record<string, StateDefinition>>,
): string[] {
  const errors: string[] = [];
  for (const [name, rows] of Object.entries(t.stages)) {
    if (!STAGE_NAME.test(name))
      errors.push(`model_table stages: stage name "${name}" does not match ${STAGE_NAME.source}`);
    else if (RESERVED_STAGES.has(name))
      errors.push(
        `model_table stages: "${name}" is not a stage name (it collides with the table's own keys)`,
      );
    if (ESCALATING.has(name) && hasGap(rows))
      errors.push(`model_table stage "${name}": difficulty ranges must cover 1..10 without gaps`);
  }
  for (const s of Object.keys(t.escalate ?? {}))
    if (!stateNames.has(s)) errors.push(`model_table escalate → unknown state "${s}"`);
  if (states) {
    for (const [stateName, state] of Object.entries(states)) {
      const read = stageModelsRead(state);
      if (read.length === 0 || state.on_skip) continue;
      for (let d = DIFFICULTY_MIN; d <= DIFFICULTY_MAX; d++) {
        const missing = absentStages(t, read, d);
        if (missing.length === 0) continue;
        errors.push(
          `state "${stateName}" needs on_skip: stage ${missing.join(", ")} has no model for difficulty ${d}`,
        );
        break;
      }
    }
    for (const name of undeclaredStages(t, states))
      errors.push(
        `model_table: a state reads the stage "${name}", which stages does not declare ` +
          `(declared: ${Object.keys(t.stages).join(", ")})`,
      );
  }
  return errors;
}

/** A command that starts a Codex run: the engine's runner, or the CLI itself. */
const CODEX_RUN = /\bwf-codex\b|\bcodex exec\b/;

/** A workflow's state graph, as the Codex path rule walks it. */
export interface StateGraph {
  readonly initial: string;
  readonly states: Readonly<Record<string, StateDefinition>>;
}

/** The state names one state can move to. */
function movesOf(state: StateDefinition): string[] {
  return [
    ...Object.values(state.transitions ?? {}),
    ...Object.values(state.cases ?? {}),
    state.default,
    state.on_success,
    state.on_error,
    state.on_skip,
    state.on_exhausted,
    state.on_complete,
    state.on_fail,
    state.on_timeout,
    state.human?.moved,
  ].filter(name => typeof name === "string");
}

/** The states a session entered at `from` can get to, `from` included. */
function reachable(states: StateGraph["states"], from: string): [string, StateDefinition][] {
  const seen = new Set<string>();
  const queue = [from];
  const found: [string, StateDefinition][] = [];
  for (const name of queue) {
    const state = states[name];
    if (seen.has(name) || state === undefined) continue;
    seen.add(name);
    found.push([name, state]);
    queue.push(...movesOf(state));
  }
  return found;
}

const isExec = (state: StateDefinition): boolean => state.type === "exec";
const startsCodex = (state: StateDefinition): boolean =>
  isExec(state) && CODEX_RUN.test(state.command ?? "");

/** Whether an exec's own command or env reads the model of `stage` (the bare keys stand for execute and review). */
function readsStage(state: StateDefinition, stage: string): boolean {
  const reads = { command: state.command, env: state.env };
  const alias = SPAWN_ALIASES[stage];
  return (
    stagesRead(reads).includes(stage) ||
    (alias !== undefined &&
      new RegExp(`context\\.${alias.model}(?![a-z_])`).test(JSON.stringify(reads)))
  );
}

/**
 * Whether the workflow can run `stage` on Codex: among the states reachable from the initial one, an exec that reads
 * the stage's model and starts a Codex run, or one that hands the stage over as `codex_stage` and leads to a run. A
 * probe that only routes on `codex:` runs nothing. The order against the spawning prompt is not read: a prompt may
 * itself choose the Codex route.
 */
function runsOnCodex({ initial, states }: StateGraph, stage: string): boolean {
  return reachable(states, initial).some(([name, state]) => {
    if (!isExec(state)) return false;
    if (startsCodex(state) && readsStage(state, stage)) return true;
    return (
      state.context_set?.codex_stage === stage &&
      reachable(states, name).some(([, next]) => startsCodex(next))
    );
  });
}

/** A route on the `claude:` prefix: a shell pattern of an exec, or the prefix a prompt names. */
const ACCOUNT_ROUTE = /\bclaude:(?:\?|\*|`)/;

/** Whether the workflow tells a `claude:` model from a plain one; one written for `codex:` only would spawn it as an Agent. */
function routesAccounts({ states }: StateGraph): boolean {
  return Object.values(states).some(
    state => ACCOUNT_ROUTE.test(state.command ?? "") || ACCOUNT_ROUTE.test(state.prompt ?? ""),
  );
}

/**
 * Why a `codex:` row of `stages` (or of a `review` class), or a Claude row with an `account`, cannot run: a prompt
 * state spawns its stage and the workflow does not run it through `wf-codex`, so the model would reach the Agent
 * tool, which refuses it. A stage no prompt spawns is never spawned. For the rows a workflow or a project declares,
 * not the engine's default Codex rows.
 */
export function codexPathErrors(
  workflow: StateGraph,
  stages: Readonly<Record<string, readonly ModelRow[]>>,
  review: ModelTable["review"] = undefined,
): string[] {
  const spawned = new Set(
    Object.values(workflow.states)
      .filter(state => state.type !== "exec" && state.type !== "fetch")
      .flatMap(state => stagesSpawned(state)),
  );
  const routed = [...spawned].filter(stage => runsOnCodex(workflow, stage)).sort();
  const rows: (readonly [string, readonly Pick<ModelRow, "model" | "account">[]])[] =
    Object.entries(stages);
  rows.push(["review", Object.values(review ?? {}).filter(row => row !== undefined)]);
  const stuck = (
    on: readonly string[],
    runs: (row: Pick<ModelRow, "model" | "account">) => boolean,
  ) => [
    ...new Set(
      rows
        .filter(([name, list]) => spawned.has(name) && !on.includes(name) && list.some(runs))
        .map(([name]) => name),
    ),
  ];
  const onAccounts = routesAccounts(workflow) ? routed : [];
  return [
    ...stuck(routed, row => isCodexModel(row.model)).map(
      name =>
        `model_table stage "${name}": a codex: row, but no state of the workflow runs that stage on Codex ` +
        `(Codex stages: ${routed.join(", ") || "none"})`,
    ),
    ...stuck(onAccounts, onSecondAccount).map(
      name =>
        `model_table stage "${name}": a Claude row with an account, but no state of the workflow runs that stage on a second ` +
        `Claude account (such stages: ${onAccounts.join(", ") || "none: it has no `claude:` route"})`,
    ),
  ];
}

/** Whether a row asks for a second Claude account: a Claude model that names an `account`. */
function onSecondAccount(row: Pick<ModelRow, "model" | "account">): boolean {
  return !isCodexModel(row.model) && row.account !== undefined;
}

/** Each override replaces a whole stage, including its gaps. */
export function withStageOverrides(
  t: ModelTable,
  stages: Readonly<Record<string, ModelRow[]>>,
): ModelTable {
  return { ...t, stages: { ...t.stages, ...stages } };
}

/** The stages a workflow leaves on Claude get these Codex bands when the task opts in. */
function builtInBand(model: string): object {
  // The actual account and fallback come from project settings and the workflow's row.
  return { model, effort: "high", account: "default", fallback: "sonnet high" };
}

export const DEFAULT_CODEX_BANDS = ModelRangesSchema.parse({
  "1-3": builtInBand("codex:gpt-6.1-terra"),
  "4-6": builtInBand("codex:gpt-6.2-sol"),
  "7-10": builtInBand("codex:gpt-6.2-astra"),
}).map(({ from, upto, model, effort }) => ({ from, upto, model, effort }));
/**
 * Stages the default Codex rows leave on Claude, each with the reason its agent cannot run as Codex. A table's
 * every other stage gets a Codex row, so a stage a workflow adds needs no engine change. None today.
 */
export const CLAUDE_ONLY_STAGES: ReadonlyMap<string, string> = new Map();

/** Whether the workflow declares its own Codex choices. */
export function hasCodexRows(t: ModelTable): boolean {
  return [...Object.values(t.stages).flat(), ...Object.values(t.review ?? {})].some(r =>
    isCodexModel(r.model),
  );
}

/** Stages eligible for default Codex rows. Wait mode fills Claude ranges alongside explicit Codex rows. */
export function defaultCodexStagesOf(t: ModelTable, wait = false): string[] {
  if (!wait && hasCodexRows(t)) return [];
  return Object.keys(t.stages).filter(name => !CLAUDE_ONLY_STAGES.has(name));
}

/** Intersect the Codex bands with the stage's own ranges, keeping gaps and the rows that name an account. */
function codexRowsOver(claude: Rows, bands: Rows): ModelRow[] {
  return claude.flatMap(own => {
    if (isCodexModel(own.model) || onSecondAccount(own)) return [own];
    return bands.flatMap(band => {
      const from = Math.max(own.from, band.from);
      const upto = Math.min(own.upto, band.upto);
      return from <= upto
        ? [
            {
              ...band,
              from,
              upto,
              fallback: { model: own.model, effort: own.effort as FallbackEffort },
            },
          ]
        : [];
    });
  });
}

const CodexBandChoiceSchema = ModelSelectionObjectSchema.pick({
  model: true,
  effort: true,
  account: true,
  service_tier: true,
}).extend({ model: CodexModelSchema });

export const CodexBandsSchema = difficultyRangesSchema(
  z.union([
    z.string().pipe(z.preprocess(choiceText, CodexBandChoiceSchema)),
    CodexBandChoiceSchema.required({ account: true }),
    CodexChainSchema,
  ]),
).refine(rows => !hasGap(rows), "difficulty ranges must cover 1..10 without gaps");

export type CodexBands = readonly { from: number; upto: number; chain: CodexChain }[];

/**
 * Fill default Codex rows, preferring the stage's bands over the shared or built-in bands.
 * Wait mode keeps explicit Codex rows and permits an unconfigured chain, so the launcher
 * can name that error on the Codex route.
 */
export function withDefaultCodexRows(
  t: ModelTable,
  account: Rows[number]["account"],
  wait = false,
  configured?: { defaults?: CodexBands; stages?: Readonly<Record<string, CodexBands>> },
): ModelTable {
  const builtIn = DEFAULT_CODEX_BANDS.map(band => ({ ...band, account }));
  const over: Record<string, ModelRow[]> = {};
  for (const stage of defaultCodexStagesOf(t, wait)) {
    const overrides = configured?.stages;
    const bands =
      overrides && Object.hasOwn(overrides, stage) ? overrides[stage] : configured?.defaults;
    if (bands === undefined && account === undefined && !wait) continue;
    const rows =
      bands?.map(
        ({ from, upto, chain }): Row => ({
          from,
          upto,
          model: `${CODEX_MODEL_PREFIX}${codexModelId(chain[0].model)}`,
          effort: chain[0].effort ?? "high",
          account: chain.map(entry => entry.account) as [string, ...string[]],
          accountChain: chain,
        }),
      ) ?? builtIn;
    over[stage] = codexRowsOver(t.stages[stage], rows);
  }
  return Object.keys(over).length === 0 ? t : withStageOverrides(t, over);
}

/** How Codex stages handle failure: allow Claude fallback, or stay on Codex. */
export const WHEN_ALL_LIMITED_MODES = ["claude", "wait"] as const;
export type WhenAllLimited = (typeof WHEN_ALL_LIMITED_MODES)[number];

export interface ModelChoice {
  readonly model: string;
  readonly effort: string;
  /** The account the stage runs on: the first of a Codex row's chain, or a Claude row's own; absent on a plain Claude row or a fallback. */
  readonly account?: string;
  /** The whole chain of a Codex row taken as Codex, in order; a Claude row's one account. */
  readonly accounts?: readonly string[];
  /** A configured chain whose entries can launch different models. */
  readonly accountChain?: CodexChain;
  readonly explicitRow?: true;
  /** The row taken, 0-based. */
  readonly step: number;
  /** Rows above the difficulty's own: the escalations that took effect (capped by the last row). */
  readonly escalations: number;
}

/** The `escalate` entries whose state's visits reached the number (not capped by any rows). */
export function reachedCount(t: ModelTable, visits: Readonly<Record<string, number>>): number {
  return Object.entries(t.escalate ?? {}).filter(([s, n]) => (visits[s] ?? 0) >= n).length;
}

function pickRow(
  rows: Rows,
  difficulty: number,
  up: number,
  codex: boolean,
  wait = false,
  accounts = true,
): ModelChoice {
  const base = rowAt(rows, difficulty);
  if (base < 0) throw new Error(`No model range for difficulty ${difficulty}`);
  const step = Math.min(base + up, rows.length - 1);
  return { ...pickSelection(rows[step], codex, wait, accounts), step, escalations: step - base };
}

function pickSelection(
  row: ModelSelection & Pick<Row, "accountChain">,
  codex: boolean,
  wait: boolean,
  accounts: boolean,
): Omit<ModelChoice, "step" | "escalations"> {
  const chain = row.account !== undefined ? accountChain(row.account) : [];
  if (onSecondAccount(row))
    return accounts
      ? {
          model: `${CLAUDE_ACCOUNT_PREFIX}${row.model}`,
          effort: row.effort,
          account: chain[0],
          accounts: chain,
        }
      : { model: row.model, effort: row.effort };
  const account = isCodexModel(row.model) && codex ? chain[0] : undefined;
  const ran =
    !isCodexModel(row.model) || account !== undefined || (wait && codex)
      ? row
      : (row.fallback ?? row);
  const launchChain =
    row.accountChain ??
    (row.service_tier !== undefined && row.account !== undefined
      ? (accountChain(row.account).map(account => ({
          account,
          model: row.model,
          effort: row.effort,
          service_tier: row.service_tier,
        })) as CodexChain)
      : undefined);
  const chosen = launchChain?.find(entry => entry.account === account);
  return {
    model: chosen === undefined ? ran.model : `${CODEX_MODEL_PREFIX}${codexModelId(chosen.model)}`,
    effort: chosen === undefined ? ran.effort : (chosen.effort ?? "high"),
    ...(account !== undefined ? { account, accounts: chain } : {}),
    ...(account !== undefined && launchChain !== undefined
      ? {
          accountChain: launchChain,
          ...(row.accountChain === undefined ? { explicitRow: true } : {}),
        }
      : {}),
  };
}

/**
 * The execute row of `difficulty` (valid), moved one row up per `escalate` entry its state's visits
 * reached; `codex` = the task runs Codex rows as Codex (`codexOn`), else their fallback; `accounts` = a
 * Claude row runs on the account it names, else on this process's own.
 */
export function chooseModel(
  t: ModelTable,
  difficulty: number,
  visits: Readonly<Record<string, number>>,
  codex = false,
  wait = false,
  accounts = true,
): ModelChoice {
  return pickRow(t.stages.execute, difficulty, reachedCount(t, visits), codex, wait, accounts);
}

/** The row of every declared stage; `escalate` moves execute and fix, the rest keep the difficulty's own. */
export function chooseStages(
  t: ModelTable,
  difficulty: number,
  visits: Readonly<Record<string, number>>,
  codex = false,
  wait = false,
  accounts = true,
): Record<string, ModelChoice> {
  const up = reachedCount(t, visits);
  return Object.fromEntries(
    Object.entries(t.stages)
      .filter(([, rows]) => rowAt(rows, difficulty) >= 0)
      .map(([name, rows]) => [
        name,
        pickRow(rows, difficulty, ESCALATING.has(name) ? up : 0, codex, wait, accounts),
      ]),
  );
}

/** `out` with `key` set to `value`, or without it when there is none. */
function setAccount(out: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value === undefined) delete out[key];
  else out[key] = value;
}

/** The chain as the `accounts` keys hold it. */
const chainText = (c?: Pick<ModelChoice, "accounts">): string | undefined => c?.accounts?.join(",");

/** A choice as the note prints it: `model/effort`, `@account` when the row names one. */
function shownChoice(c: ModelChoice): string {
  return `${c.model}/${c.effort}${c.account !== undefined ? `@${c.account}` : ""}`;
}

/** Whether the context's account keys differ from the choice the table now picks. */
function accountsMoved(
  context: Readonly<Record<string, unknown>>,
  keys: Pick<ReturnType<typeof stageKeys>, "account" | "accounts" | "accountChain">,
  choice?: Omit<ModelChoice, "step" | "escalations">,
): boolean {
  return (
    context[keys.account] !== choice?.account ||
    context[keys.accounts] !== choice?.accounts?.join(",") ||
    context[keys.accountChain] !== chainPayload(choice)
  );
}

/** A JSON launch chain for wf-codex; name-only chains keep their comma-joined keys. */
const chainPayload = (choice?: Omit<ModelChoice, "step" | "escalations">): string | undefined =>
  choice?.accountChain === undefined
    ? undefined
    : JSON.stringify(
        choice.explicitRow ? { explicit_row: choice.accountChain } : choice.accountChain,
      );

/**
 * The context after the table's derivations, with one line saying what changed; null = unchanged.
 * `changed` = the keys this write set. model/effort (the execute row) and, under `stages`, every
 * `model_<stage>` / `effort_<stage>` are (re)written when `difficulty`, `executor` or
 * `executor_fallback` was set or an escalation moved a row since the last write (`notice` joins the
 * line an executor change writes: why a task that opted in to Codex still runs Claude rows); a Codex row taken as
 * Codex also writes `account` / `account_<stage>` (the first account of its chain) and
 * `accounts` / `accounts_<stage>` (all names) and, for configured bands or tiered explicit rows, `codex_account_chain` /
 * `codex_account_chain_<stage>` (the launch entries). A Claude row that names an `account` writes `claude:<model>` and the
 * account keys, or its plain model under `executor_fallback`. Review model and effort follow the review stage (or the
 * task's own row). A `review_class` entry can supply its own review model, effort and accounts
 * even in a table with only execute ranges, outside a Codex-only task.
 */
export function applyModelTable(
  context: Readonly<Record<string, unknown>>,
  t: ModelTable,
  visits: Readonly<Record<string, number>>,
  changed: ReadonlySet<string>,
  notice?: string,
  whenAllLimited: WhenAllLimited = "claude",
  claudeFallback = false,
  tableChanged = false,
): { context: Record<string, unknown>; note: string } | null {
  const K = MODEL_KEYS;
  const out: Record<string, unknown> = { ...context };
  const legacyWaitKeys = [
    "wait_until",
    ...Object.keys(t.stages ?? {}).map(stage => `wait_until_${stage}`),
  ];
  const clearedWait = legacyWaitKeys.some(key => Object.hasOwn(out, key));
  for (const key of legacyWaitKeys) delete out[key];
  const notes: string[] = clearedWait ? ["cleared obsolete Codex wait keys"] : [];
  const d = parseDifficulty(context[K.difficulty]);
  const wait = whenAllLimited === "wait";
  const codex = codexOn(context, wait) && (wait || !claudeFallback);
  const accounts = !claudeFallback && !fellBack(context);
  const review = wait && codex ? undefined : t.review;
  const rawClass = context[K.reviewClass];
  const cls = typeof rawClass === "string" ? rawClass.trim() : "";
  const override = review?.[cls];
  const own = override && pickSelection(override, codex, wait, accounts);
  const executorChanged = changed.has(K.executor) || changed.has(K.executorFallback);
  // A row on a second Claude account reads the key too: cleared, its stage would go back to that account.
  const clearFallback =
    wait &&
    codex &&
    K.executorFallback in out &&
    !Object.values(t.stages).flat().some(onSecondAccount);
  if (clearFallback) delete out[K.executorFallback];
  const stages = d !== null ? chooseStages(t, d, visits, codex, wait, accounts) : null;
  let refreshed = false;
  if (d !== null) {
    const c = chooseModel(t, d, visits, codex, wait, accounts);
    const reached = reachedCount(t, visits);
    const accountsChanged =
      accountsMoved(context, K, c) ||
      Object.keys(t.stages).some(name => {
        const k = stageKeys(name);
        const sc = stages?.[name];
        const picked = name === "review" && sc && own ? own : sc;
        return (
          accountsMoved(context, k, picked) ||
          (!sc && (context[k.model] !== undefined || context[k.effort] !== undefined)) ||
          (wait && codex && context[k.model] !== picked?.model)
        );
      });
    const escalatedNow =
      context[K.step] !== c.step + 1 || (stages !== null && context[K.reached] !== reached);
    if (
      tableChanged ||
      changed.has(K.difficulty) ||
      executorChanged ||
      accountsChanged ||
      escalatedNow ||
      (wait && codex && context[K.model] !== c.model)
    ) {
      const was = context[K.step];
      out[K.claimDifficulty] ??= d;
      out[K.model] = c.model;
      out[K.effort] = c.effort;
      setAccount(out, K.account, c.account);
      setAccount(out, K.accounts, chainText(c));
      setAccount(out, K.accountChain, chainPayload(c));
      out[K.step] = c.step + 1;
      out[K.escalations] = c.escalations;
      const shown: string[] = [];
      if (stages) {
        out[K.reached] = reached;
        for (const name of Object.keys(t.stages)) {
          const sc = stages[name];
          const k = stageKeys(name);
          setAccount(out, k.model, sc?.model);
          setAccount(out, k.effort, sc?.effort);
          setAccount(out, k.account, sc?.account);
          setAccount(out, k.accounts, chainText(sc));
          setAccount(out, k.accountChain, chainPayload(sc));
          if (sc) shown.push(`${name} ${shownChoice(sc)}`);
        }
      }
      refreshed = true;
      const fallback = context[K.executorFallback];
      const executor = context[K.executor];
      const why = tableChanged
        ? `entered model table at difficulty ${d}`
        : changed.has(K.difficulty)
          ? `difficulty ${d}`
          : !clearFallback &&
              changed.has(K.executorFallback) &&
              typeof fallback === "string" &&
              fallback.trim() !== ""
            ? `executor fallback (${fallback.trim()})`
            : executorChanged
              ? `executor ${typeof executor === "string" ? executor : "-"}`
              : !escalatedNow
                ? accountStages(context).length + accountStages(out).length > 0
                  ? "account rows"
                  : "codex account chain"
                : `escalated from row ${typeof was === "number" ? was : "?"}`;
      notes.push(
        `${why} → ${shownChoice(c)} (row ${c.step + 1} of ${t.stages.execute.length}` +
          `${c.escalations > 0 ? `, +${c.escalations}` : ""})` +
          `${shown.length > 0 ? ` [${shown.join(", ")}]` : ""}` +
          `${notice !== undefined && executorChanged ? ` — ${notice}` : ""}`,
      );
    }
  }
  const reviewStage = stages?.review;
  const hasReviewStage = Object.hasOwn(t.stages, "review");
  const classChanged = changed.has(K.reviewClass);
  if (classChanged || (refreshed && hasReviewStage) || ((refreshed || executorChanged) && cls)) {
    const model = own?.model ?? reviewStage?.model ?? out[K.model];
    const effort = own?.effort ?? reviewStage?.effort ?? out[K.effort];
    if (typeof model === "string" && typeof effort === "string") {
      out[K.reviewModel] = model;
      out[K.reviewEffort] = effort;
      const k = stageKeys("review");
      if (reviewStage) {
        out[k.model] = model;
        out[k.effort] = effort;
      }
      if (reviewStage || !hasReviewStage) {
        const selected = own ?? reviewStage;
        setAccount(out, k.account, selected?.account);
        setAccount(out, k.accounts, chainText(selected));
        setAccount(out, k.accountChain, chainPayload(selected));
      }
      if (classChanged || !refreshed)
        notes.push(
          `review ${cls || "?"} → ${model}/${effort}${own ? "" : reviewStage ? " (the review stage)" : " (the task's own)"}`,
        );
    }
  }
  if (clearFallback) notes.push("Codex wait mode cleared executor_fallback");
  return notes.length > 0 ? { context: out, note: notes.join("; ") } : null;
}

/** An account key's value as it is shown. */
function accountName(value: unknown): string {
  return typeof value === "string" && value !== "" ? value : "?";
}

/** The stages whose row now names a second Claude account, each with that account. */
function accountStages(context: Readonly<Record<string, unknown>>): [string, string][] {
  return Object.keys(context).flatMap(key => {
    const stage = stageOfKey(key, "model");
    if (stage === undefined || !isAccountModel(context[key])) return [];
    return [[stage, accountName(context[stageKeys(stage).account])] as [string, string]];
  });
}

/** One line that names the stages of the task that run on a second Claude account, by account; undefined when none does. */
export function claudeAccountsLine(context: Readonly<Record<string, unknown>>): string | undefined {
  const stages = new Map<string, string[]>();
  for (const [stage, account] of accountStages(context))
    stages.set(account, [...(stages.get(account) ?? []), stage]);
  if (stages.size === 0) return undefined;
  return `CLAUDE ACCOUNTS: ${[...stages].map(([account, names]) => `${names.join(", ")} on account ${account}`).join("; ")}`;
}

/**
 * One line for a task that opted in to Codex: the stages that ran on Codex and those that ran on Claude, so a Claude
 * run of an opted-in task is visible. A stage that ran on both (a Codex run, then its Claude rerun) is in both lists.
 * With `executor_fallback` set every later run is Claude, which the line says whatever the record holds. undefined for a
 * task that did not opt in or has no run recorded yet.
 */
export function codexStagesLine(context: Readonly<Record<string, unknown>>): string | undefined {
  if (context[MODEL_KEYS.executor] !== CODEX_EXECUTOR) return undefined;
  const kinds = context[MODEL_KEYS.stagesExecutors];
  const first = context[MODEL_KEYS.stagesFirst];
  const ran: Record<string, readonly string[]> = {};
  if (kinds && typeof kinds === "object") Object.assign(ran, kinds);
  else if (first && typeof first === "object")
    for (const [name, row] of Object.entries(first))
      ran[name] = [isCodexModel((row as { model?: unknown } | null)?.model) ? "codex" : "claude"];
  const on = Object.keys(ran).filter(n => ran[n].includes("codex"));
  const off = Object.keys(ran).filter(n => ran[n].some(kind => kind !== "codex"));
  const fallback = context[MODEL_KEYS.executorFallback];
  const fell = typeof fallback === "string" && fallback.trim() !== "" ? fallback.trim() : undefined;
  const tierStages = new Map<string, string>();
  for (const [key, value] of Object.entries(context)) {
    const prefix = MODEL_KEYS.accountChain;
    if ((key !== prefix && !key.startsWith(prefix + "_")) || typeof value !== "string") continue;
    try {
      const chain = CodexLaunchChainSchema.safeParse(JSON.parse(value));
      if (!chain.success) continue;
      const tiers = chain.data.chain.flatMap(entry =>
        entry.service_tier ? [`${entry.account}=${entry.service_tier}`] : [],
      );
      const stage = key === prefix ? "execute" : key.slice(prefix.length + 1);
      if (tiers.length > 0) tierStages.set(stage, `${stage} (${tiers.join(", ")})`);
    } catch {
      // Ignore malformed chain context from older or custom workflows.
    }
  }
  const tiers = [...tierStages.values()].join(", ");
  if (on.length + off.length === 0 && !tiers) return undefined;
  const claude =
    fell !== undefined
      ? `ON CLAUDE: ${off.join(", ") || "every stage after the fallback"} (executor_fallback: ${fell})`
      : off.length > 0
        ? `ON CLAUDE: ${off.join(", ")}`
        : "on Claude: none";
  const runs =
    on.length + off.length > 0
      ? `CODEX STAGES: on Codex: ${on.join(", ") || "none"}; ${claude}`
      : undefined;
  return [runs, tiers ? `CODEX SERVICE TIERS (configured): ${tiers}` : undefined]
    .filter(Boolean)
    .join("\n");
}
