// A project's own engine settings: `.claude/workflows/settings.json` at its root (a worktree
// counts as its main checkout, like the queue and the pool's project), with the user's gitignored
// `settings.local.json` beside it deep-merged over it (objects merge key by key; a scalar or an
// array of the local file replaces). Keys: `priority`, `memory_write_gate`, `agents` (`max_live`),
// `codex` (`accounts`: the CODEX_HOME of each account a model_table Codex row names; `default_account`:
// the default account chain; `default_bands`: difficulty bands with a model per account;
// `stage_bands`: overrides by stage; `on_failure`: whether to allow Claude fallback) and
// `model_table` (per workflow, per stage: rows that replace the workflow's own rows of that stage).
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  STAGE_NAME,
  defaultCodexStagesOf,
  modelTableErrors,
  stagesSpawned,
  WHEN_ALL_LIMITED_MODES,
  type WhenAllLimited,
  withDefaultCodexRows,
  withStageOverrides,
} from "./model-table.js";
import {
  accountHome,
  activeLimit,
  cachedModelSupport,
  codexModelId,
  type LimitRecord,
} from "./codex.js";
import { projectRoot, resolvePoolDir } from "./pool.js";
import {
  CodexAccountSchema,
  CodexAccountsSchema,
  CodexChainSchema,
  DIFFICULTY_MAX,
  DIFFICULTY_MIN,
  ModelRowObjectSchema,
  PriorityLevelSchema,
  type ModelTable,
  type PriorityLevel,
  type StateDefinition,
  type WorkflowDefinition,
  accountChain,
} from "./types.js";

export const PROJECT_SETTINGS_FILE = "settings.json";
/** The user's own layer of the project settings: machine paths and personal choices, kept out of git. */
export const PROJECT_LOCAL_SETTINGS_FILE = "settings.local.json";

/** How the knowledge write gate answers a new memory file with no `why-memory:` line. */
export const MemoryWriteGateSchema = z.enum(["deny", "ask"]);
export type MemoryWriteGateMode = z.infer<typeof MemoryWriteGateSchema>;

/** The agent cap: the most agents of one session tree that may be live at once. */
const AgentsSettingsSchema = z.strictObject({
  max_live: z.number().int().positive(),
});

const CodexBandsSchema = z
  .array(
    z.strictObject({
      upto: z.number().int().min(DIFFICULTY_MIN).max(DIFFICULTY_MAX),
      chain: CodexChainSchema,
    }),
  )
  .nonempty()
  .refine(
    bands => bands.every((band, i) => i === 0 || band.upto > bands[i - 1].upto),
    "bands must have strictly ascending upto",
  )
  .refine(
    bands => bands.at(-1)?.upto === DIFFICULTY_MAX,
    `the last upto must be ${DIFFICULTY_MAX}`,
  );

/**
 * Codex: each account a model_table row names → its `CODEX_HOME` directory (absolute, or `~/…`);
 * `default_account` = the account of the engine's default Codex rows, or an ordered chain of accounts (a
 * stage runs on the first whose usage limit is not ahead; absent: the one account there is);
 * `default_bands` takes precedence and supplies an ordered chain of account/model choices per band;
 * `stage_bands` overrides those choices for the named stages;
 * `on_failure` = allow Claude fallback (default) or stay on Codex (`wait`).
 * `when_all_limited` is the old spelling. The local layer wins under either spelling.
 */
const CodexSettingsSchema = z.strictObject({
  accounts: z.record(CodexAccountSchema, z.string().min(1)).optional(),
  default_account: CodexAccountsSchema.optional(),
  default_bands: CodexBandsSchema.optional(),
  stage_bands: z.record(z.string().regex(STAGE_NAME), CodexBandsSchema).optional(),
  when_all_limited: z.enum(WHEN_ALL_LIMITED_MODES).optional(),
  on_failure: z.enum(WHEN_ALL_LIMITED_MODES).optional(),
});

/**
 * Model rows per workflow name, per stage (`execute` = the rows behind `model` / `effort`): each
 * stage's rows replace the workflow's own rows of that stage, a stage it lacks is added.
 */
const ModelTableSettingsSchema = z.record(
  z.string().min(1),
  z.record(
    z.string().regex(STAGE_NAME, "a stage name is lowercase letters and `_`"),
    z.array(ModelRowObjectSchema).nonempty(),
  ),
);

const ProjectSettingsSchema = z.strictObject({
  /** The level of a session or a bare `wf-run` in the project that names no priority and has no parent. */
  priority: PriorityLevelSchema.optional(),
  /** Opt-in: absent = the gate is off and the project's memory writes are nobody's business. */
  memory_write_gate: MemoryWriteGateSchema.optional(),
  /** Opt-in: absent = no cap, a spawn is nobody's business. */
  agents: AgentsSettingsSchema.optional(),
  /** Opt-in: absent = no Codex account, and a Codex row's stage cannot run on Codex. */
  codex: CodexSettingsSchema.optional(),
  /** Opt-in: absent = every workflow runs its own model_table. */
  model_table: ModelTableSettingsSchema.optional(),
});
type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

/** The settings file of the project `cwd` belongs to. */
export function projectSettingsPath(cwd: string): string {
  return path.join(projectRoot(cwd), ".claude", "workflows", PROJECT_SETTINGS_FILE);
}

/** The user's local settings file of the project `cwd` belongs to. */
export function projectLocalSettingsPath(cwd: string): string {
  return path.join(projectRoot(cwd), ".claude", "workflows", PROJECT_LOCAL_SETTINGS_FILE);
}

/** `file` parsed against the schema, `{}` when it does not exist; any other fault throws naming the file. */
function readSettingsFile(file: string): ProjectSettings {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file}: ${(err as Error).message}`);
  }
  try {
    const settings = ProjectSettingsSchema.parse(JSON.parse(text));
    const codex = settings.codex;
    if (codex?.when_all_limited !== undefined) codex.on_failure ??= codex.when_all_limited;
    return settings;
  } catch (err) {
    const why =
      err instanceof z.ZodError
        ? err.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")
        : (err as Error).message;
    throw new Error(`${file}: ${why}`, { cause: err });
  }
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `over` laid on `base`: objects merge key by key, anything else (a scalar, an array) is `over`'s. */
function deepMerge(base: Json, over: Json): Json {
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const was = out[k];
    out[k] = isObject(was) && isObject(v) ? deepMerge(was, v) : v;
  }
  return out;
}

/**
 * The project's settings: `settings.json` with `settings.local.json` merged over it, `{}` when
 * neither exists. Each file is checked on its own: one that is not JSON, names an unknown key or a
 * value outside its key's words throws, naming it — a silently ignored typo would run every task at
 * the wrong level, leave a gate off or run a stage on the wrong model.
 */
function readProjectSettings(cwd: string): ProjectSettings {
  const root = path.join(projectRoot(cwd), ".claude", "workflows");
  const shared = readSettingsFile(path.join(root, PROJECT_SETTINGS_FILE));
  const local = readSettingsFile(path.join(root, PROJECT_LOCAL_SETTINGS_FILE));
  const settings: ProjectSettings = deepMerge(shared, local);
  const codex = settings.codex;
  if (codex?.default_bands !== undefined) {
    const file =
      local.codex?.default_bands === undefined
        ? PROJECT_SETTINGS_FILE
        : PROJECT_LOCAL_SETTINGS_FILE;
    validateCodexBands(
      codex.default_bands,
      codex.accounts ?? {},
      path.join(root, file),
      "codex.default_bands",
    );
  }
  for (const [stage, bands] of Object.entries(codex?.stage_bands ?? {})) {
    const file =
      local.codex?.stage_bands?.[stage] === undefined
        ? PROJECT_SETTINGS_FILE
        : PROJECT_LOCAL_SETTINGS_FILE;
    validateCodexBands(
      bands,
      codex?.accounts ?? {},
      path.join(root, file),
      `codex.stage_bands.${stage}`,
    );
  }
  return settings;
}

// Settings are reread on every state entry. Warn once per configured account/model mismatch.
const warnedBandModels = new Set<string>();

function validateCodexBands(
  bands: z.infer<typeof CodexBandsSchema>,
  accounts: Readonly<Record<string, string>>,
  file: string,
  setting: string,
): void {
  for (const { upto, chain } of bands) {
    for (const entry of chain) {
      let home: string;
      try {
        home = accountHome(entry.account, accounts);
      } catch (err) {
        throw new Error(`${file}: ${setting} (upto ${upto}): ${(err as Error).message}`, {
          cause: err,
        });
      }
      const model = codexModelId(entry.model);
      const key = JSON.stringify([file, entry.account, home, model]);
      if (!warnedBandModels.has(key) && cachedModelSupport(home, model) === false) {
        warnedBandModels.add(key);
        console.error(
          `${file}: ${setting} warning: account "${entry.account}" model "${model}" is absent from models_cache.json`,
        );
      }
    }
  }
}

/** The project's default priority level, or undefined when the file names none. */
export function projectDefaultPriority(cwd: string): PriorityLevel | undefined {
  return readProjectSettings(cwd).priority;
}

/** The project's `memory_write_gate` mode, or undefined (the gate is off) when the file names none. */
export function projectMemoryWriteGate(cwd: string): MemoryWriteGateMode | undefined {
  return readProjectSettings(cwd).memory_write_gate;
}

/** The project's `agents.max_live`, or undefined (no cap) when the file names none. */
export function projectAgentCap(cwd: string): number | undefined {
  return readProjectSettings(cwd).agents?.max_live;
}

/** The project's Codex accounts (name → `CODEX_HOME` as written), `{}` when the file names none. */
export function projectCodexAccounts(cwd: string): Readonly<Record<string, string>> {
  return readProjectSettings(cwd).codex?.accounts ?? {};
}

/** `codex.on_failure` of the settings: `claude` unless the project says `wait`. */
export function projectCodexWhenAllLimited(cwd: string): WhenAllLimited {
  return readProjectSettings(cwd).codex?.on_failure ?? "claude";
}

/**
 * Why no new Codex task may start: with `codex.on_failure: wait`, every account the default rows run on (else
 * every mapped one) has a usage limit still ahead. undefined otherwise, and for a settings file that throws (the
 * session start names that error).
 */
export function codexAdmissionHold(
  cwd: string,
  poolDir: string = resolvePoolDir(),
  now: number = Date.now(),
): string | undefined {
  try {
    const codex = readProjectSettings(cwd).codex;
    if (codex?.on_failure !== "wait") return undefined;
    const homes = codex.accounts ?? {};
    const bands = [
      ...(codex.default_bands ?? []),
      ...Object.values(codex.stage_bands ?? {}).flat(),
    ];
    const fallback = codex.default_bands ? [] : (defaultCodexAccounts(codex) ?? []);
    const accounts =
      bands.length === 0
        ? fallback.length > 0
          ? fallback
          : Object.keys(homes)
        : [
            ...new Set([
              ...fallback,
              ...bands.flatMap(band => band.chain.map(entry => entry.account)),
            ]),
          ];
    for (const account of accounts) accountHome(account, homes);
    const limits = accounts.map(a => activeLimit(poolDir, a, now));
    const held = limits.filter((l): l is LimitRecord => l !== undefined);
    if (accounts.length === 0 || held.length < accounts.length) return undefined;
    const soonest = held.reduce((a, b) =>
      Date.parse(b.resets_at) < Date.parse(a.resets_at) ? b : a,
    );
    return `codex: every account is at its usage limit until ${soonest.resets_at} (codex.on_failure: wait)`;
  } catch {
    return undefined;
  }
}

/**
 * The name-only chain for the built-in Codex bands: `codex.default_account` (a name or a list), else
 * the sole mapped account; undefined when there is none or several and none is named. A
 * `default_account` name the accounts do not map throws, naming it.
 */
export function projectDefaultCodexAccounts(
  cwd: string,
  validate = true,
): [string, ...string[]] | undefined {
  return defaultCodexAccounts(readProjectSettings(cwd).codex, validate);
}

function defaultCodexAccounts(
  codex: ProjectSettings["codex"],
  validate = true,
): [string, ...string[]] | undefined {
  if (codex === undefined) return undefined;
  const names = Object.keys(codex.accounts ?? {});
  if (codex.default_account !== undefined) {
    const chain = accountChain(codex.default_account);
    for (const name of chain)
      if (validate && !names.includes(name))
        throw new Error(
          `settings codex.default_account "${name}" is not in codex.accounts (${names.join(", ") || "none"})`,
        );
    return chain as [string, ...string[]];
  }
  return names.length === 1 ? [names[0]] : undefined;
}

/**
 * `table` for a task that opted in to Codex (`context.executor` is `codex`): the engine's default Codex
 * rows laid over it when it has no Codex row of its own (`withDefaultCodexRows`), using the configured
 * bands or the built-in bands and name-only chain. In claude mode a missing chain leaves the table on Claude and adds a
 * notice. In wait mode the Codex rows remain selectable so the stage can report the missing chain.
 */
export function projectCodexDefaults(
  cwd: string,
  table: ModelTable,
  wait = false,
): { table: ModelTable; notice?: string } {
  if (defaultCodexStagesOf(table, wait).length === 0) return { table };
  const codex = readProjectSettings(cwd).codex;
  // In wait mode keep the Codex route even with a missing mapping. The stage launcher
  // checks its entire chain and reports the configuration error before starting Codex.
  const chain = codex?.default_bands === undefined ? defaultCodexAccounts(codex, !wait) : undefined;
  const over = withDefaultCodexRows(table, chain?.length === 1 ? chain[0] : chain, wait, {
    defaults: codex?.default_bands,
    stages: codex?.stage_bands,
  });
  return over === table
    ? {
        table,
        notice:
          "no Codex account: settings codex.accounts maps none (or several and no codex.default_account), so every stage runs its Claude row",
      }
    : { table: over };
}

/** A stage override can apply to any loaded model table, including stages added in settings. */
export function assertProjectCodexStages(
  cwd: string,
  workflows: ReadonlyMap<string, Pick<WorkflowDefinition, "model_table" | "states">>,
): void {
  const settings = readProjectSettings(cwd);
  const stages = Object.keys(settings.codex?.stage_bands ?? {});
  if (stages.length === 0) return;
  const known = new Set<string>();
  for (const [name, { model_table, states }] of workflows) {
    if (!model_table) continue;
    known.add("execute");
    const declared = Object.keys(model_table.stages ?? {});
    for (const stage of declared) known.add(stage);
    const overrides = settings.model_table?.[name];
    if (
      overrides &&
      stages.some(
        stage =>
          stage !== "execute" && !declared.includes(stage) && Object.hasOwn(overrides, stage),
      )
    ) {
      const validated = projectModelTable(cwd, name, model_table, states);
      for (const stage of Object.keys(validated.stages ?? {})) known.add(stage);
    }
  }
  const unknown = stages.filter(stage => !known.has(stage));
  if (unknown.length === 0) return;
  const localFile = projectLocalSettingsPath(cwd);
  const local = readSettingsFile(localFile);
  throw new Error(
    unknown
      .map(stage => {
        const file =
          local.codex?.stage_bands?.[stage] === undefined ? projectSettingsPath(cwd) : localFile;
        return `${file}: codex.stage_bands.${stage} is not a stage of any loaded model_table`;
      })
      .join("; "),
  );
}

/** The settings files that carry `model_table` rows for the workflow `name`, for an error to name. */
export function modelTableSources(cwd: string, name: string): string {
  const root = path.join(projectRoot(cwd), ".claude", "workflows");
  return [PROJECT_SETTINGS_FILE, PROJECT_LOCAL_SETTINGS_FILE]
    .map(f => path.join(root, f))
    .filter(f => readSettingsFile(f).model_table?.[name] !== undefined)
    .join(" and ");
}

/** The workflow names the project's settings give `model_table` rows for. */
export function projectModelTableWorkflows(cwd: string): string[] {
  return Object.keys(readProjectSettings(cwd).model_table ?? {});
}

/**
 * `table` (the workflow `name`'s own model_table) with the project's `model_table` rows for `name`
 * laid over it, stage by stage; `table` itself when the settings name no stage of that workflow. A
 * stage the table lacks is added only when a state reads or spawns on it (a misspelled stage would
 * otherwise sit unread while the stage meant keeps its committed model). A result the table checks
 * refuse (rows not ascending, a Codex row without `account` / `fallback`, a stage a state reads that
 * the table lacks) throws too, naming the settings file the rows came from, so a bad row never runs a
 * task on a half-built table.
 */
export function projectModelTable(
  cwd: string,
  name: string,
  table: ModelTable,
  states: Readonly<Record<string, StateDefinition>>,
): ModelTable {
  const stages = readProjectSettings(cwd).model_table?.[name];
  if (stages === undefined) return table;
  const known = new Set(["execute", ...Object.keys(table.stages ?? {}), ...stagesSpawned(states)]);
  const unknown = Object.keys(stages).filter(stage => !known.has(stage));
  const where = (): string => `${modelTableSources(cwd, name)}: model_table.${name}`;
  if (unknown.length > 0)
    throw new Error(
      `${where()}: stage ${unknown.map(u => `"${u}"`).join(", ")} is not a stage of the workflow's ` +
        `model_table and no state reads it (stages: ${[...known].join(", ")})`,
    );
  const merged = withStageOverrides(table, stages);
  const errors = modelTableErrors(merged, new Set(Object.keys(states)), states);
  if (errors.length > 0) throw new Error(`${where()}: ${errors.join("; ")}`);
  return merged;
}
