// A project's own engine settings: `.claude/workflows/settings.yaml` at its root (a worktree
// counts as its main checkout, like the queue and the pool's project), with the user's gitignored
// `settings.local.yaml` beside it deep-merged over it (objects merge key by key; a scalar or an
// array of the local file replaces). Keys: `priority`, `memory_write_gate`, `trust_gate`,
// `git_tree_gate` (`off`, or `discard` / `foreign`: `deny`, `warn`, `off`), `cd_chain_gate` (`deny`,
// `warn`, `off`), `agents` (`max_live`),
// `codex` (`accounts`: the CODEX_HOME of each account a model_table Codex row names; `default_account`:
// the default account chain; `default_bands`: difficulty bands with a model and optional service tier per account;
// `stage_bands`: overrides by stage; `on_failure`: whether to allow Claude fallback),
// `claude` (`accounts`: the Claude config directory of each account a model_table Claude row names),
// `cloud` (`lines`: which queue lines the cloud window of a queue with `cloud_slots:` takes by default; `run`: how the engine
// starts a cloud session for one, finds its result and follows its step) and
// `model_table` (per workflow, per stage: a range map replacing the ranges of a declared stage).
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  CodexBandsSchema,
  type CodexBands,
  STAGE_NAME,
  defaultCodexStagesOf,
  codexPathErrors,
  modelTableErrors,
  type StateGraph,
  WHEN_ALL_LIMITED_MODES,
  type WhenAllLimited,
  withDefaultCodexRows,
  withStageOverrides,
} from "./model-table.js";
import { accountHome, cachedModelSupport, codexModelId } from "./codex.js";
import {
  LEGACY_SETTINGS_FILES,
  PROJECT_SETTINGS_FILE,
  PROJECT_LOCAL_SETTINGS_FILE,
  parseSettingsSource,
} from "./model-table-source.js";
import { projectRoot } from "./pool.js";
import {
  CodexAccountSchema,
  CodexAccountsSchema,
  MODEL_TABLE_CONVERTER,
  ModelRangesSchema,
  PriorityLevelSchema,
  type CodexChain,
  type ModelTable,
  type PriorityLevel,
  type WorkflowDefinition,
  accountChain,
} from "./types.js";

/** How the knowledge write gate answers a new memory file with no `why-memory:` line. */
export const MemoryWriteGateSchema = z.enum(["deny", "ask"]);
export type MemoryWriteGateMode = z.infer<typeof MemoryWriteGateSchema>;
export const TrustGateSchema = z.enum(["deny", "ask"]);
export type TrustGateMode = z.infer<typeof TrustGateSchema>;

/** How one half of the git tree gate answers: refuse, only warn, or not look. */
const GitTreeModeSchema = z.enum(["deny", "warn", "off"]);
export type GitTreeMode = z.infer<typeof GitTreeModeSchema>;
/** `discard`: a git call that would lose uncommitted work. `foreign`: one that would take changes not the session's. */
export interface GitTreeGateModes {
  readonly discard: GitTreeMode;
  readonly foreign: GitTreeMode;
}
const GitTreeGateSchema = z.union([
  z.literal("off"),
  z.strictObject({
    discard: GitTreeModeSchema.optional(),
    foreign: GitTreeModeSchema.optional(),
  }),
]);

/** How the cd chain gate answers: refuse, only warn, or not look. */
const CdChainModeSchema = z.enum(["deny", "warn", "off"]);
export type CdChainMode = z.infer<typeof CdChainModeSchema>;

/** The agent cap: the most agents of one session tree that may be live at once. */
const AgentsSettingsSchema = z.strictObject({
  max_live: z.number().int().positive(),
});

/**
 * Codex: each account a model_table row names → its `CODEX_HOME` directory (absolute, or `~/…`);
 * `default_account` = the account of the engine's default Codex rows, or an ordered chain of accounts (a
 * stage takes the first free eligible account; absent: the one account there is);
 * `default_bands` takes precedence and supplies an ordered chain of account/model choices with optional service tiers per band;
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
 * The user's other Claude accounts: each name a model_table Claude row may give as `account` → that account's config
 * directory (absolute, or `~/…`; the default `~/.claude` may be one). Only the directory is named: who is signed in
 * there is Claude Code's own business.
 */
const ClaudeSettingsSchema = z.strictObject({
  accounts: z.record(CodexAccountSchema, z.string().min(1)).optional(),
});

/**
 * Model ranges per workflow name, per stage (`execute` = the rows behind `model` / `effort`): each
 * entry replaces all the ranges of a stage declared in the workflow.
 */
const ModelTableSettingsSchema = z.record(
  z.string().min(1),
  z.record(
    z.string().regex(STAGE_NAME, "a stage name is lowercase letters and `_`"),
    ModelRangesSchema,
  ),
);

/** `cloud.lines.workflow`'s word for a line that names no workflow (nor does its queue's header): the dispatcher's own. */
export const DEFAULT_WORKFLOW_WORD = "default";

/**
 * Which queue lines the cloud window takes by default: a line whose workflow and repo are both listed. A list left
 * out does not restrict; leaving both out would send every line, so it is refused.
 */
const CloudLinesSchema = z
  .strictObject({
    workflow: z.array(z.string().min(1)).min(1).optional(),
    repo: z.array(z.string().min(1)).min(1).optional(),
  })
  .refine(l => l.workflow !== undefined || l.repo !== undefined, {
    message: "name `workflow:`, `repo:` or both",
  });
export type CloudLines = z.infer<typeof CloudLinesSchema>;

const ID_PLACE = "{{id}}";
const namesTheLine = (v: string): boolean => v.includes(ID_PLACE);
/** `text` with the queue line's id in every `{{id}}`. An id is letters, digits, `.`, `_` and `-`, so a shell reads it as one word. */
export const withLineId = (text: string, id: string): string => text.replaceAll(ID_PLACE, id);

const CloudBranchSchema = z
  .string()
  .regex(/^[A-Za-z0-9](?:[\w./-]|\{\{id\}\})*$/)
  .refine(namesTheLine, { message: `the branch names the line by ${ID_PLACE}` });

/**
 * How the engine runs a line of the cloud window: `brief` prints what the session is told (a shell command, run in the
 * project), `result_branch` is the branch of `origin` the session leaves its result on, `result_file` the file there whose first line
 * is `RESULT: READY` or `RESULT: STOPPED <why>`, `time_limit_hours` how long a run may stand without that branch.
 * `status_branch` (absent = none) is the branch of `origin` the engine of that session keeps the line's step on; with it the
 * time limit ends a silent run only, and a run that still tells its step ends at a fixed multiple of it (`cloud-run.ts`).
 * `questions: true` (absent = no) lets that status carry the question the session waits on, whose text is then on `origin`.
 */
const CloudRunSchema = z
  .strictObject({
    brief: z
      .string()
      .refine(namesTheLine, { message: `the command names the line by ${ID_PLACE}` }),
    model: z
      .string()
      .regex(/^[A-Za-z0-9][\w.:[\]-]*$/)
      .optional(),
    permission_mode: z
      .string()
      .regex(/^[A-Za-z]+$/)
      .optional(),
    result_branch: CloudBranchSchema,
    result_file: z
      .string()
      .regex(/^[A-Za-z0-9_][\w./-]*$/)
      .default("run.md"),
    status_branch: CloudBranchSchema.optional(),
    questions: z.boolean().optional(),
    time_limit_hours: z.number().positive().default(8),
  })
  .refine(r => r.questions !== true || r.status_branch !== undefined, {
    path: ["questions"],
    message: "a question travels on status_branch, and there is none",
  })
  // git keeps no branch whose name is a directory of another's
  .refine(
    r =>
      r.status_branch === undefined ||
      !(
        `${r.status_branch}/`.startsWith(`${r.result_branch}/`) ||
        `${r.result_branch}/`.startsWith(`${r.status_branch}/`)
      ),
    { path: ["status_branch"], message: "a branch beside result_branch, not the same or under it" },
  );
export type CloudRun = z.infer<typeof CloudRunSchema>;

const ProjectSettingsSchema = z.strictObject({
  /** The level of a session or a bare `wf-run` in the project that names no priority and has no parent. */
  priority: PriorityLevelSchema.optional(),
  /** Opt-in: absent = the gate is off and the project's memory writes are nobody's business. */
  memory_write_gate: MemoryWriteGateSchema.optional(),
  /** What the trust-write gate answers an agent's write to the trust record or the global workflows directory; absent = `deny`. */
  trust_gate: TrustGateSchema.optional(),
  /** The guard of uncommitted work (`git-tree-gate.ts`): absent = `deny` for both halves, `off` = no look. */
  git_tree_gate: GitTreeGateSchema.optional(),
  /** A failed `cd` the rest of a command runs on after (`cd-chain-gate.ts`): absent = `deny`, `off` = no look. */
  cd_chain_gate: CdChainModeSchema.optional(),
  /** Opt-in: absent = no cap, a spawn is nobody's business. */
  agents: AgentsSettingsSchema.optional(),
  /** Opt-in: absent = no Codex account, and a Codex row's stage cannot run on Codex. */
  codex: CodexSettingsSchema.optional(),
  /** Opt-in: absent = every Claude stage is an Agent of the session's own process and account. */
  claude: ClaudeSettingsSchema.optional(),
  /** Read only for a queue whose header has `cloud_slots:`; no `lines` = only a line with `cloud: true` goes to the cloud, no `run` = the engine starts no session for one. */
  cloud: z
    .strictObject({ lines: CloudLinesSchema.optional(), run: CloudRunSchema.optional() })
    .optional(),
  /** Opt-in: absent = every workflow runs its own model_table. */
  model_table: ModelTableSettingsSchema.optional(),
});
type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

// Tests may isolate incidental checkout lookups while retaining standalone temporary fixtures.
function settingsRoot(cwd: string): string {
  let root = projectRoot(cwd);
  const isolated = process.env.WF_TEST_SETTINGS_ROOT;
  if (!isolated) return root;
  try {
    root = fs.realpathSync(root);
  } catch {
    // A caller may name a path that does not exist yet.
  }
  const fixtures = process.env.WF_TEST_FIXTURES_ROOT;
  if (!fixtures) return isolated;
  const relative = path.relative(fs.realpathSync(fixtures), root);
  const fixture = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
  let resolvedCwd = path.resolve(cwd);
  try {
    resolvedCwd = fs.realpathSync(resolvedCwd);
  } catch {
    // A caller may name a path that does not exist yet.
  }
  const withinRoot = path.relative(root, resolvedCwd);
  return fixture && !withinRoot.startsWith("..") && !path.isAbsolute(withinRoot) ? root : isolated;
}

/** The settings file of the project `cwd` belongs to. */
export function projectSettingsPath(cwd: string): string {
  return path.join(settingsRoot(cwd), ".claude", "workflows", PROJECT_SETTINGS_FILE);
}

/** The user's local settings file of the project `cwd` belongs to. */
export function projectLocalSettingsPath(cwd: string): string {
  return path.join(settingsRoot(cwd), ".claude", "workflows", PROJECT_LOCAL_SETTINGS_FILE);
}

function readSettingsText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${file}: ${(err as Error).message}`);
  }
}

/** `file` parsed against the schema, `{}` when it does not exist; any other fault throws naming the file. */
function readSettingsFile(file: string): ProjectSettings {
  const text = readSettingsText(file);
  if (text === undefined) return {};
  try {
    const settings = ProjectSettingsSchema.parse(parseSettingsSource(text));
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

function settingsDir(cwd: string): string {
  return path.join(settingsRoot(cwd), ".claude", "workflows");
}

function refuseLegacySettings(dir: string): void {
  const files = [...LEGACY_SETTINGS_FILES.keys()]
    .map(file => path.join(dir, file))
    .filter(file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined);
  if (files.length > 0) {
    throw new Error(
      `legacy project settings: ${files.join(", ")}. Run ${MODEL_TABLE_CONVERTER} with these paths before restarting.`,
    );
  }
}

/** Check the file names even when priority comes from a flag, session or environment. */
export function assertNoLegacyProjectSettings(cwd: string): void {
  refuseLegacySettings(settingsDir(cwd));
}

type CodexSettings = NonNullable<ProjectSettings["codex"]>;
type ResolvedSettings = Omit<ProjectSettings, "codex"> & {
  codex?: Omit<CodexSettings, "default_bands" | "stage_bands"> & {
    default_bands?: CodexBands;
    stage_bands?: Record<string, CodexBands>;
  };
};

/** Parse each YAML layer first, then merge it. Parsed range maps replace whole bands or stages. */
function readProjectSettings(cwd: string): ResolvedSettings {
  const root = settingsDir(cwd);
  refuseLegacySettings(root);
  const shared = readSettingsFile(path.join(root, PROJECT_SETTINGS_FILE));
  const local = readSettingsFile(path.join(root, PROJECT_LOCAL_SETTINGS_FILE));
  const { codex, ...settings }: ProjectSettings = deepMerge(shared, local);
  if (codex === undefined) return settings;
  const { default_bands, stage_bands, ...rest } = codex;
  const resolve = (bands: z.infer<typeof CodexBandsSchema>, setting: string, fromLocal: boolean) =>
    resolveCodexBands(
      bands,
      rest,
      path.join(root, fromLocal ? PROJECT_LOCAL_SETTINGS_FILE : PROJECT_SETTINGS_FILE),
      setting,
    );
  return {
    ...settings,
    codex: {
      ...rest,
      default_bands:
        default_bands &&
        resolve(default_bands, "codex.default_bands", local.codex?.default_bands !== undefined),
      stage_bands:
        stage_bands &&
        Object.fromEntries(
          Object.entries(stage_bands).map(([stage, bands]) => [
            stage,
            resolve(
              bands,
              `codex.stage_bands.${stage}`,
              local.codex?.stage_bands?.[stage] !== undefined,
            ),
          ]),
        ),
    },
  };
}

// Settings are reread on every state entry. Warn once per configured account/model mismatch.
const warnedBandModels = new Set<string>();

function resolveCodexBands(
  bands: z.infer<typeof CodexBandsSchema>,
  codex: Pick<CodexSettings, "accounts" | "default_account">,
  file: string,
  setting: string,
): CodexBands {
  return bands.map(({ from, upto, choice }) => {
    const where = `${file}: ${setting} (${from}-${upto})`;
    const chain = Array.isArray(choice)
      ? choice
      : expandBandChoice(choice, codex.default_account, where);
    for (const entry of chain) {
      let home: string;
      try {
        home = accountHome(entry.account, codex.accounts ?? {});
      } catch (err) {
        throw new Error(`${where}: ${(err as Error).message}`, { cause: err });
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
    return { from, upto, chain };
  });
}

function expandBandChoice(
  choice: {
    model: string;
    effort: NonNullable<CodexChain[number]["effort"]>;
    account?: CodexSettings["default_account"];
    service_tier?: CodexChain[number]["service_tier"];
  },
  defaultAccount: CodexSettings["default_account"],
  where: string,
): CodexChain {
  const account = choice.account ?? defaultAccount;
  if (account === undefined) throw new Error(`${where}: a scalar band needs codex.default_account`);
  const [first, ...rest] = accountChain(account);
  const entry = (account: string) => ({
    account,
    model: choice.model,
    effort: choice.effort,
    ...(choice.service_tier !== undefined ? { service_tier: choice.service_tier } : {}),
  });
  return [entry(first), ...rest.map(entry)];
}

/** The project's default priority level, or undefined when the file names none. */
export function projectDefaultPriority(cwd: string): PriorityLevel | undefined {
  return readProjectSettings(cwd).priority;
}

/** The project's `memory_write_gate` mode, or undefined (the gate is off) when the file names none. */
export function projectMemoryWriteGate(cwd: string): MemoryWriteGateMode | undefined {
  return readProjectSettings(cwd).memory_write_gate;
}

/** The project's `trust_gate` mode; absent = `deny`. */
export function projectTrustGate(cwd: string): TrustGateMode {
  return readProjectSettings(cwd).trust_gate ?? "deny";
}

/** The project's `git_tree_gate`, each half `deny` when the file names none. */
export function projectGitTreeGate(cwd: string): GitTreeGateModes {
  const gate = readProjectSettings(cwd).git_tree_gate;
  if (gate === "off") return { discard: "off", foreign: "off" };
  return { discard: gate?.discard ?? "deny", foreign: gate?.foreign ?? "deny" };
}

/** The project's `cd_chain_gate`; absent = `deny`. */
export function projectCdChainGate(cwd: string): CdChainMode {
  return readProjectSettings(cwd).cd_chain_gate ?? "deny";
}

/** The project's `agents.max_live`, or undefined (no cap) when the file names none. */
export function projectAgentCap(cwd: string): number | undefined {
  return readProjectSettings(cwd).agents?.max_live;
}

/** The project's `cloud.lines`, or undefined (no line goes to the cloud by default) when the file names none. */
export function projectCloudLines(cwd: string): CloudLines | undefined {
  return readProjectSettings(cwd).cloud?.lines;
}

/** The project's `cloud.run`, or undefined (the engine starts no cloud session) when the file names none. */
export function projectCloudRun(cwd: string): CloudRun | undefined {
  return readProjectSettings(cwd).cloud?.run;
}

/** The project's Codex accounts (name → `CODEX_HOME` as written), `{}` when the file names none. */
export function projectCodexAccounts(cwd: string): Readonly<Record<string, string>> {
  return readProjectSettings(cwd).codex?.accounts ?? {};
}

/** The project's second Claude accounts (name → config directory as written), `{}` when the file names none. */
export function projectClaudeAccounts(cwd: string): Readonly<Record<string, string>> {
  return readProjectSettings(cwd).claude?.accounts ?? {};
}

/** `codex.on_failure` of the settings: `claude` unless the project says `wait`. */
export function projectCodexWhenAllLimited(cwd: string): WhenAllLimited {
  return readProjectSettings(cwd).codex?.on_failure ?? "claude";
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
  codex: Pick<CodexSettings, "accounts" | "default_account"> | undefined,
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

/** A stage override can apply to any loaded model table, using its declared stages. */
export function assertProjectCodexStages(
  cwd: string,
  workflows: ReadonlyMap<string, Pick<WorkflowDefinition, "model_table">>,
): void {
  const settings = readProjectSettings(cwd);
  const stages = Object.keys(settings.codex?.stage_bands ?? {});
  if (stages.length === 0) return;
  const known = new Set<string>();
  for (const { model_table } of workflows.values())
    for (const stage of Object.keys(model_table?.stages ?? {})) known.add(stage);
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
  const root = settingsDir(cwd);
  return [PROJECT_SETTINGS_FILE, PROJECT_LOCAL_SETTINGS_FILE]
    .map(f => path.join(root, f))
    .filter(f => readSettingsFile(f).model_table?.[name] !== undefined)
    .join(" and ");
}

/** The workflow names the project's settings give `model_table` rows for. */
export function projectModelTableWorkflows(cwd: string): string[] {
  return Object.keys(readProjectSettings(cwd).model_table ?? {});
}

/** A refusal's tail for a stage the template on disk declares: this process loaded an older one. */
function restartHint(name: string, stage: string, onDisk?: () => ReadonlySet<string>): string {
  return onDisk?.().has(stage)
    ? `; the ${name} template on disk declares it: restart Claude Code to load the new ${name} template`
    : "";
}

/** A workflow with no table cannot accept stage overrides from either settings layer. */
export function assertNoProjectModelStages(
  cwd: string,
  name: string,
  onDisk?: () => ReadonlySet<string>,
): void {
  const root = settingsDir(cwd);
  for (const filename of [PROJECT_SETTINGS_FILE, PROJECT_LOCAL_SETTINGS_FILE]) {
    const file = path.join(root, filename);
    const text = readSettingsText(file);
    if (text === undefined) continue;
    let settings: unknown;
    try {
      settings = parseSettingsSource(text);
    } catch {
      // No identifiable override. Consumers of other settings (such as priority) validate them.
      continue;
    }
    if (!isObject(settings) || !isObject(settings.model_table)) continue;
    if (!Object.hasOwn(settings.model_table, name)) continue;
    const stages = settings.model_table[name];
    const [stage] = isObject(stages) ? Object.keys(stages) : [];
    throw new Error(
      `${file}: model_table.${name}: ` +
        (stage === undefined
          ? "the workflow declares no model_table"
          : `stage "${stage}" is not a stage of the workflow's model_table (none declared)` +
            restartHint(name, stage, onDisk)),
    );
  }
}

function overrideErrors(
  merged: ModelTable,
  stages: Readonly<Record<string, ModelTable["stages"][string]>>,
  workflow: StateGraph,
): string[] {
  return [
    ...modelTableErrors(merged, new Set(Object.keys(workflow.states)), workflow.states),
    ...codexPathErrors(workflow, stages),
  ];
}

/**
 * Replace the named workflow's declared stage ranges, refusing a row the table cannot take. `onDisk`:
 * the stages of the template on disk, asked only to word a refusal.
 */
export function projectModelTable(
  cwd: string,
  name: string,
  table: ModelTable,
  workflow: StateGraph,
  onDisk?: () => ReadonlySet<string>,
): ModelTable {
  const stages = readProjectSettings(cwd).model_table?.[name];
  if (stages === undefined) return table;
  const where = (): string => `${modelTableSources(cwd, name)}: model_table.${name}`;
  for (const stage of Object.keys(stages)) {
    if (!Object.hasOwn(table.stages, stage))
      throw new Error(
        `${where()}: stage "${stage}" is not a stage of the workflow's model_table (declared: ${Object.keys(table.stages).join(", ")})` +
          restartHint(name, stage, onDisk),
      );
  }
  const merged = withStageOverrides(table, stages);
  const errors = overrideErrors(merged, stages, workflow);
  if (errors.length > 0) throw new Error(`${where()}: ${errors.join("; ")}`);
  return merged;
}

/** `projectModelTable` that refuses nothing: each row the table can take applies, the others are left out. */
export function salvageModelTable(
  cwd: string,
  name: string,
  table: ModelTable,
  workflow: StateGraph,
): ModelTable {
  let merged = table;
  const rows = readProjectSettings(cwd).model_table?.[name] ?? {};
  for (const [stage, ranges] of Object.entries(rows)) {
    if (!Object.hasOwn(table.stages, stage)) continue;
    const next = withStageOverrides(merged, { [stage]: ranges });
    if (overrideErrors(next, { [stage]: ranges }, workflow).length === 0) merged = next;
  }
  return merged;
}
