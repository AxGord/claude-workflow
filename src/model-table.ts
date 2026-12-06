// A task workflow's `model_table:` — difficulty → model/effort per named stage, its escalation and
// the reviewer's choice by the diff's class — as pure functions over a session's context and the
// visits of the frame that declares the table. The engine applies it on every write that sets one of
// its input keys or enters a state; this module holds no state.
import type { ModelTable } from "./types.js";
import { CODEX_MODEL_PREFIX, DIFFICULTY_MAX, DIFFICULTY_MIN } from "./types.js";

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
  /** Input: `codex` opts the task in to the table's Codex rows; anything else runs their Claude `fallback`. */
  executor: "executor",
  /** Input: why the task's Codex rows run their fallback after all (a usage limit); non-empty = off. */
  executorFallback: "executor_fallback",
  /** Output: the Codex account of the execute row (`account_<stage>` per stage); absent on a Claude row. */
  account: "account",
} as const;

/** The value of `context.executor` that opts a task in to the table's Codex rows. */
export const CODEX_EXECUTOR = "codex";

/** Whether `model` runs on Codex (`codex:<id>`). */
export function isCodexModel(model: unknown): boolean {
  return typeof model === "string" && model.startsWith(CODEX_MODEL_PREFIX);
}

/** Whether the task's context runs the table's Codex rows: opted in and not fallen back. */
export function codexOn(context: Readonly<Record<string, unknown>>): boolean {
  const fallback = context[MODEL_KEYS.executorFallback];
  return (
    context[MODEL_KEYS.executor] === CODEX_EXECUTOR &&
    !(typeof fallback === "string" && fallback.trim() !== "")
  );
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

/** The stage names a state's text reads as `context.model_<x>` / `context.effort_<x>`. */
export function stagesRead(state: unknown): string[] {
  const names = new Set<string>();
  for (const m of JSON.stringify(state ?? null).matchAll(
    /context\.(?:model|effort)_([a-z][a-z_]*)/g,
  )) {
    if (!RESERVED_STAGES.has(m[1])) names.add(m[1]);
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
  const names = new Set(stagesRead(state));
  const type = (state as { type?: unknown } | null)?.type;
  if (type !== "exec" && type !== "fetch") {
    const text = JSON.stringify(state ?? null);
    for (const [stage, alias] of Object.entries(SPAWN_ALIASES)) {
      if (new RegExp(`context\\.${alias.model}(?![a-z_])`).test(text)) names.add(stage);
    }
  }
  return [...names];
}

/** `context` with the as-run row of each stage `names` not yet recorded (first value wins); null when none is new. */
export function recordStagesUsed(
  context: Readonly<Record<string, unknown>>,
  names: readonly string[],
): Record<string, unknown> | null {
  const was = (context[MODEL_KEYS.stagesFirst] ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = { ...was };
  for (const name of names) {
    const k = stageKeys(name);
    const alias = SPAWN_ALIASES[name];
    const model = context[k.model] ?? (alias && context[alias.model]);
    const effort = context[k.effort] ?? (alias && context[alias.effort]);
    if (name in next || typeof model !== "string" || typeof effort !== "string") continue;
    next[name] = { model, effort };
  }
  return Object.keys(next).length === Object.keys(was).length
    ? null
    : { ...context, [MODEL_KEYS.stagesFirst]: next };
}

/** The stages `escalate` moves; the others keep the difficulty's own row. */
const ESCALATING: ReadonlySet<string> = new Set(["execute", "fix"]);

/** The context keys of one stage. */
export function stageKeys(stage: string): { model: string; effort: string; account: string } {
  return { model: `model_${stage}`, effort: `effort_${stage}`, account: `account_${stage}` };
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

type Rows = readonly NonNullable<ModelTable["rows"]>[number][];
type FallbackEffort = NonNullable<Rows[number]["fallback"]>["effort"];

/** The rows behind `model` / `effort`: `stages.execute`, else `rows`. */
function executeRows(t: ModelTable): Rows {
  return t.stages?.execute ?? t.rows ?? [];
}

function rowErrors(rows: Rows, rowLabel: string, endLabel: string): string[] {
  const errors: string[] = [];
  rows.forEach((r, i) => {
    if (i > 0 && r.upto <= rows[i - 1].upto)
      errors.push(`${rowLabel} ${i + 1}: upto ${r.upto} is not above ${rows[i - 1].upto}`);
    errors.push(...codexRowErrors(r).map(e => `${rowLabel} ${i + 1}: ${e}`));
  });
  const last = rows[rows.length - 1].upto;
  if (last !== DIFFICULTY_MAX)
    errors.push(`${endLabel}: the last row's upto is ${last}, not ${DIFFICULTY_MAX}`);
  return errors;
}

/** A Codex row names its account and a Claude fallback; a Claude row names neither and no Codex-only effort. */
function codexRowErrors(r: Rows[number]): string[] {
  if (!isCodexModel(r.model)) {
    const extra = [
      r.account !== undefined ? "`account`" : "",
      r.fallback !== undefined ? "`fallback`" : "",
      r.effort === "ultra" ? "effort `ultra`" : "",
    ].filter(Boolean);
    return extra.length > 0
      ? [`${extra.join(", ")} belong(s) to a Codex row (model \`${CODEX_MODEL_PREFIX}<id>\`)`]
      : [];
  }
  const errors: string[] = [];
  if (r.model.length === CODEX_MODEL_PREFIX.length)
    errors.push(`model "${r.model}" names no Codex model after \`${CODEX_MODEL_PREFIX}\``);
  if (r.account === undefined)
    errors.push("a Codex row needs `account` (a name settings.json `codex.accounts` maps)");
  if (r.fallback === undefined)
    errors.push(
      "a Codex row needs `fallback: { model, effort }` (the Claude row the stage runs on without Codex)",
    );
  else if (isCodexModel(r.fallback.model))
    errors.push("a Codex row's `fallback` is a Claude model, not another Codex one");
  return errors;
}

/**
 * What the schema cannot check: `upto` strictly ascending and ending at 10 (in `rows` and in every
 * stage); the execute rows given once; stage names well-formed and not reserved; `escalate` naming states; and, with
 * `states` given, no `context.model_<x>` / `context.effort_<x>` read of a stage the table lacks.
 */
export function modelTableErrors(
  t: ModelTable,
  stateNames: ReadonlySet<string>,
  states?: unknown,
): string[] {
  const errors: string[] = [];
  if (t.rows) errors.push(...rowErrors(t.rows, "model_table row", "model_table"));
  if (t.rows && t.stages?.execute)
    errors.push("model_table: `rows` and `stages.execute` both set — give the execute rows once");
  if (!t.rows && !t.stages?.execute) errors.push("model_table: needs `rows` or `stages.execute`");
  for (const [name, rows] of Object.entries(t.stages ?? {})) {
    if (!STAGE_NAME.test(name))
      errors.push(`model_table stages: stage name "${name}" does not match ${STAGE_NAME.source}`);
    else if (RESERVED_STAGES.has(name))
      errors.push(
        `model_table stages: "${name}" is not a stage name (it collides with the table's own keys)`,
      );
    errors.push(
      ...rowErrors(rows, `model_table stage "${name}" row`, `model_table stage "${name}"`),
    );
  }
  for (const s of Object.keys(t.escalate ?? {}))
    if (!stateNames.has(s)) errors.push(`model_table escalate → unknown state "${s}"`);
  if (t.stages && states !== undefined) {
    const declared = new Set(Object.keys(t.stages));
    const bad = new Set<string>();
    for (const m of JSON.stringify(states).matchAll(/context\.(?:model|effort)_([a-z0-9_]+)/g)) {
      const name = m[1];
      if (name !== "step" && name !== "reached" && !declared.has(name)) bad.add(name);
    }
    for (const name of bad)
      errors.push(
        `model_table: a state reads the stage "${name}", which stages does not declare ` +
          `(declared: ${[...declared].join(", ")})`,
      );
  }
  return errors;
}

/**
 * `t` with `stages` laid over it: each named stage's rows replace the table's own, a stage it lacks
 * is added. `execute` replaces the rows behind `model` / `effort` wherever they are (`rows`, or
 * `stages.execute`); `escalate` and `review` stay the table's. Not checked: `modelTableErrors` does.
 */
export function withStageOverrides(
  t: ModelTable,
  stages: Readonly<Record<string, Rows>>,
): ModelTable {
  const { execute, ...others } = stages;
  const keepRows = execute !== undefined && t.rows !== undefined && t.stages?.execute === undefined;
  const merged = {
    ...t.stages,
    ...others,
    ...(execute !== undefined && !keepRows ? { execute } : {}),
  };
  return {
    ...t,
    ...(keepRows ? { rows: execute } : {}),
    ...(Object.keys(merged).length > 0 ? { stages: merged } : {}),
  } as ModelTable;
}

/**
 * The engine's own Codex rows, by difficulty band: the model a task opted in to Codex (`executor: codex`)
 * runs a stage on when its workflow's table has no Codex row of its own. The account is never part of it
 * (settings name it), and the Claude row the table gives each band is the fallback.
 */
export const DEFAULT_CODEX_BANDS: readonly { upto: number; model: string; effort: "high" }[] = [
  { upto: 3, model: "codex:gpt-6.1-terra", effort: "high" },
  { upto: 6, model: "codex:gpt-6.2-sol", effort: "high" },
  { upto: 10, model: "codex:gpt-6.2-astra", effort: "high" },
];

/** The stages the default Codex rows cover, when the table has them: the others (review_verify, recon…) stay Claude. */
export const DEFAULT_CODEX_STAGES: readonly string[] = ["plan", "execute", "fix", "review"];

/** Whether any row of any stage (or of `rows`) is a Codex row: such a table is the workflow's own Codex choice. */
export function hasCodexRows(t: ModelTable): boolean {
  return [...(t.rows ?? []), ...Object.values(t.stages ?? {}).flat()].some(r =>
    isCodexModel(r.model),
  );
}

/** The stages of `t` that `withDefaultCodexRows` would give Codex rows: `execute` is `rows` when no stage holds it. */
export function defaultCodexStagesOf(t: ModelTable): string[] {
  if (hasCodexRows(t)) return [];
  return DEFAULT_CODEX_STAGES.filter(s =>
    s === "execute" ? executeRows(t).length > 0 : !!t.stages?.[s],
  );
}

/**
 * `claude` (a stage's own rows) with the default Codex band laid over it: the bands split where either
 * table does, so each resulting row has one Codex model and one Claude fallback (the table's own row there).
 */
function codexRowsOver(claude: Rows, account: string): Rows {
  const ups = [
    ...new Set([...DEFAULT_CODEX_BANDS.map(b => b.upto), ...claude.map(r => r.upto)]),
  ].sort((a, b) => a - b);
  return ups.map(upto => {
    const own = claude.find(r => upto <= r.upto) ?? claude[claude.length - 1];
    const band = DEFAULT_CODEX_BANDS.find(b => upto <= b.upto) ?? DEFAULT_CODEX_BANDS[2];
    return {
      upto,
      model: band.model,
      effort: band.effort,
      account,
      fallback: { model: own.model, effort: own.effort as FallbackEffort },
    };
  });
}

/**
 * `t` with the engine's default Codex rows (account `account`) laid over every stage of
 * `defaultCodexStagesOf`; `t` itself when its own rows already name a Codex model or it has no such
 * stage. `escalate` and `review` stay the table's: a `review_class` entry is still a Claude choice.
 */
export function withDefaultCodexRows(t: ModelTable, account: string): ModelTable {
  const stages = defaultCodexStagesOf(t);
  if (stages.length === 0) return t;
  const over: Record<string, Rows> = {};
  for (const s of stages)
    over[s] = codexRowsOver(s === "execute" ? executeRows(t) : t.stages![s], account);
  return withStageOverrides(t, over);
}

export interface ModelChoice {
  readonly model: string;
  readonly effort: string;
  /** The Codex account of a Codex row taken as Codex; absent on a Claude row or a fallback. */
  readonly account?: string;
  /** The row taken, 0-based. */
  readonly step: number;
  /** Rows above the difficulty's own: the escalations that took effect (capped by the last row). */
  readonly escalations: number;
}

/** The `escalate` entries whose state's visits reached the number (not capped by any rows). */
export function reachedCount(t: ModelTable, visits: Readonly<Record<string, number>>): number {
  return Object.entries(t.escalate ?? {}).filter(([s, n]) => (visits[s] ?? 0) >= n).length;
}

function pickRow(rows: Rows, difficulty: number, up: number, codex: boolean): ModelChoice {
  const at = rows.findIndex(r => difficulty <= r.upto);
  const base = at < 0 ? rows.length - 1 : at;
  const step = Math.min(base + up, rows.length - 1);
  const row = rows[step];
  // A Codex row runs as Codex only for an opted-in task; else (or after a usage limit) its Claude fallback.
  const asCodex = isCodexModel(row.model) && codex && row.account !== undefined;
  const ran = !isCodexModel(row.model) || asCodex ? row : (row.fallback ?? row);
  return {
    model: ran.model,
    effort: ran.effort,
    ...(asCodex ? { account: row.account } : {}),
    step,
    escalations: step - base,
  };
}

/**
 * The execute row of `difficulty` (valid), moved one row up per `escalate` entry its state's visits
 * reached; `codex` = the task runs Codex rows as Codex (`codexOn`), else their fallback.
 */
export function chooseModel(
  t: ModelTable,
  difficulty: number,
  visits: Readonly<Record<string, number>>,
  codex = false,
): ModelChoice {
  return pickRow(executeRows(t), difficulty, reachedCount(t, visits), codex);
}

/** The row of every declared stage; `escalate` moves execute and fix, the rest keep the difficulty's own. */
export function chooseStages(
  t: ModelTable,
  difficulty: number,
  visits: Readonly<Record<string, number>>,
  codex = false,
): Record<string, ModelChoice> {
  const up = reachedCount(t, visits);
  return Object.fromEntries(
    Object.entries(t.stages ?? {}).map(([name, rows]) => [
      name,
      pickRow(rows, difficulty, ESCALATING.has(name) ? up : 0, codex),
    ]),
  );
}

/** `out` with `key` set to `account`, or without it when there is none. */
function setAccount(out: Record<string, unknown>, key: string, account: string | undefined): void {
  if (account === undefined) delete out[key];
  else out[key] = account;
}

/** A choice as the note prints it: `model/effort`, `@account` for Codex. */
function shownChoice(c: ModelChoice): string {
  return `${c.model}/${c.effort}${c.account !== undefined ? `@${c.account}` : ""}`;
}

/**
 * The context after the table's derivations, with one line saying what changed; null = unchanged.
 * `changed` = the keys this write set. model/effort (the execute row) and, under `stages`, every
 * `model_<stage>` / `effort_<stage>` are (re)written when `difficulty`, `executor` or
 * `executor_fallback` was set or an escalation moved a row since the last write (`notice` joins the
 * line an executor change writes: why a task that opted in to Codex still runs Claude rows); a Codex row taken as
 * Codex also writes `account` / `account_<stage>` (removed otherwise). review_model/review_effort follow the review stage, and the
 * `review` entry of a `review_class` overrides it (without a stage: the task's own model and effort,
 * written when `review_class` was set).
 */
export function applyModelTable(
  context: Readonly<Record<string, unknown>>,
  t: ModelTable,
  visits: Readonly<Record<string, number>>,
  changed: ReadonlySet<string>,
  notice?: string,
): { context: Record<string, unknown>; note: string } | null {
  const K = MODEL_KEYS;
  const out: Record<string, unknown> = { ...context };
  const notes: string[] = [];
  const d = parseDifficulty(context[K.difficulty]);
  const codex = codexOn(context);
  const stages = d !== null && t.stages ? chooseStages(t, d, visits, codex) : null;
  let refreshed = false;
  if (d !== null) {
    const c = chooseModel(t, d, visits, codex);
    const reached = reachedCount(t, visits);
    const executorChanged = changed.has(K.executor) || changed.has(K.executorFallback);
    if (
      changed.has(K.difficulty) ||
      executorChanged ||
      context[K.step] !== c.step + 1 ||
      (stages !== null && context[K.reached] !== reached)
    ) {
      const was = context[K.step];
      out[K.claimDifficulty] ??= d;
      out[K.model] = c.model;
      out[K.effort] = c.effort;
      setAccount(out, K.account, c.account);
      out[K.step] = c.step + 1;
      out[K.escalations] = c.escalations;
      const shown: string[] = [];
      if (stages) {
        out[K.reached] = reached;
        for (const [name, sc] of Object.entries(stages)) {
          const k = stageKeys(name);
          out[k.model] = sc.model;
          out[k.effort] = sc.effort;
          setAccount(out, k.account, sc.account);
          shown.push(`${name} ${shownChoice(sc)}`);
        }
      }
      refreshed = true;
      const fellBack = context[K.executorFallback];
      const executor = context[K.executor];
      const why = changed.has(K.difficulty)
        ? `difficulty ${d}`
        : changed.has(K.executorFallback) && typeof fellBack === "string" && fellBack.trim() !== ""
          ? `executor fallback (${fellBack.trim()})`
          : executorChanged
            ? `executor ${typeof executor === "string" ? executor : "-"}`
            : `escalated from row ${typeof was === "number" ? was : "?"}`;
      notes.push(
        `${why} → ${shownChoice(c)} (row ${c.step + 1} of ${executeRows(t).length}` +
          `${c.escalations > 0 ? `, +${c.escalations}` : ""})` +
          `${shown.length > 0 ? ` [${shown.join(", ")}]` : ""}` +
          `${notice !== undefined && executorChanged ? ` — ${notice}` : ""}`,
      );
    }
  }
  const reviewStage = stages?.review;
  if (changed.has(K.reviewClass) || (refreshed && reviewStage)) {
    const raw = out[K.reviewClass];
    const cls = typeof raw === "string" ? raw.trim() : "";
    const own = t.review?.[cls];
    const model = own?.model ?? reviewStage?.model ?? out[K.model];
    const effort = own?.effort ?? reviewStage?.effort ?? out[K.effort];
    if (typeof model === "string" && typeof effort === "string") {
      out[K.reviewModel] = model;
      out[K.reviewEffort] = effort;
      if (reviewStage) {
        const k = stageKeys("review");
        out[k.model] = model;
        out[k.effort] = effort;
        // A class's own entry is a Claude choice: the review stage's Codex account no longer applies.
        setAccount(out, k.account, own ? undefined : reviewStage.account);
      }
      if (changed.has(K.reviewClass))
        notes.push(
          `review ${cls || "?"} → ${model}/${effort}${own ? "" : reviewStage ? " (the review stage)" : " (the task's own)"}`,
        );
    }
  }
  return notes.length > 0 ? { context: out, note: notes.join("; ") } : null;
}
