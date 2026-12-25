import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ZodError } from "zod";
import { resetDeliveredPrompts } from "./tools.js";
import type { StateDefinition, WorkflowDefinition, WorkflowFile } from "./types.js";
import {
  ResolvedWorkflowSchema,
  WorkflowFileSchema,
  WorkflowFileObjectSchema,
  StateDefinitionSchema,
  ResourceObjectSchema,
  FanoutObjectSchema,
  DetachObjectSchema,
  detachExitKey,
  ModelTableObjectSchema,
  ModelSelectionObjectSchema,
} from "./types.js";
import { carryRules, expandRules } from "./brief-rules.js";
import { stationWarnings } from "./stations.js";
import { driverRefError } from "./driver.js";
import { POOL_GATE_FILE } from "./pool-gate.js";
import { isProjectSettingsFile, parseWorkflowSource } from "./model-table-source.js";
import { codexPathErrors, modelTableErrors } from "./model-table.js";
import { resumeErrors } from "./resume.js";
import {
  ENTRY_WORKFLOW,
  LEGACY_ENTRY_WORKFLOW,
  canonicalWorkflowName,
  legacyEntryUse,
  type LegacyEntryUse,
} from "./entry-alias.js";
import {
  TrustStore,
  actionStateNames,
  hashContent,
  projectOfWorkflowsDir,
  untrustedReason,
} from "./trust.js";

/** A parsed workflow file of one load tier (bundled, global, project). */
interface TierEntry {
  readonly def: WorkflowFile;
  readonly file: string;
}

type Tier = Map<string, TierEntry>;

/** A workflow file that did not load (or whose reload was refused), with the loader's reason. */
export interface BrokenFile {
  readonly name: string;
  readonly file: string;
  readonly reason: string;
  /** The bundled template's last good copy is still served: only the new text was refused. */
  readonly stale: boolean;
}

/** A workflow name two files of one directory define: neither is the one the user meant. */
export interface NameClash {
  readonly name: string;
  readonly dir: string;
  readonly reason: string;
}

/** What reading a user's workflow directory finds besides its definitions. */
interface TierReport {
  readonly clashes: NameClash[];
  readonly legacy: LegacyEntryUse[];
}

/** The bundled tier as a server read it: handed to a project loader so it never re-reads the live checkout. */
interface BundledTier {
  readonly tier: Tier;
  readonly broken: readonly BrokenFile[];
}

const ENTRY_FILE_STEMS: ReadonlySet<string> = new Set([ENTRY_WORKFLOW, LEGACY_ENTRY_WORKFLOW]);

/**
 * The template directories a restart may load: the loaded one, re-read, and, for a plugin installed
 * in Claude Code's cache, that of any other version of it that `installed_plugins.json` now names.
 */
function templateDirsOnDisk(bundledDir: string): string[] {
  const root = path.dirname(bundledDir);
  const dirs = new Set([bundledDir]);
  try {
    // <plugins>/cache/<marketplace>/<plugin>/<version>
    const record = path.resolve(root, "..", "..", "..", "..", "installed_plugins.json");
    const installed = JSON.parse(fs.readFileSync(record, "utf-8")) as {
      plugins?: Record<string, readonly { installPath?: string }[]>;
    };
    for (const { installPath } of Object.values(installed.plugins ?? {}).flat())
      if (installPath && path.dirname(installPath) === path.dirname(root))
        dirs.add(path.join(installPath, path.basename(bundledDir)));
  } catch {
    // not an installed plugin: the loaded directory is the only one
  }
  return [...dirs];
}

/** The one diagnostic of a directory where two files define `name`. */
function clashReason(name: string, dir: string, files: readonly string[]): string {
  const alias =
    name === ENTRY_WORKFLOW
      ? ` ("${LEGACY_ENTRY_WORKFLOW}" is the deprecated name of "${ENTRY_WORKFLOW}")`
      : "";
  return `"${name}" is defined twice in ${dir}: ${files.join(" and ")}${alias}: keep one of them`;
}

const OLDER_SERVER =
  "this server is older than the template (it does not know that key): restart Claude Code to load the engine that came with it";

/** A project workflow file left out of the load: it declares exec/fetch states and its project is not trusted. */
export interface UntrustedFile {
  readonly name: string;
  readonly file: string;
  readonly hash: string;
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

function nearest(key: string, known: readonly string[]): string {
  let best = known[0];
  for (const k of known) if (editDistance(key, k) < editDistance(key, best)) best = k;
  return best;
}

/** The keys a schema object at `issuePath` accepts (workflow, state, a state's retry, the model table). */
function knownKeysAt(issuePath: readonly (string | number)[]): readonly string[] {
  if (issuePath.length === 0) return Object.keys(WorkflowFileObjectSchema.shape);
  if (issuePath[0] === "model_table") {
    if (issuePath[1] === "rows" || issuePath[1] === "stages")
      return Object.keys(ModelSelectionObjectSchema.shape);
    if (issuePath[1] === "review") return Object.keys(ModelSelectionObjectSchema.shape);
    return Object.keys(ModelTableObjectSchema.innerType().shape);
  }
  if (issuePath[2] === "retry") return ["max", "interval"];
  if (issuePath[2] === "resource") return Object.keys(ResourceObjectSchema.shape);
  if (issuePath[2] === "fanout") return Object.keys(FanoutObjectSchema.shape);
  if (issuePath[2] === "detach") return Object.keys(DetachObjectSchema.shape);
  return Object.keys(StateDefinitionSchema.shape);
}

/**
 * Turn a schema failure into one line per problem; an unknown key names the
 * file, the state, the key and the nearest known key (a typo is the usual cause).
 */
export function describeSchemaError(file: string, err: ZodError): string {
  return err.issues
    .map(issue => {
      if (issue.code !== "unrecognized_keys") {
        return `${file}: ${issue.path.join(".") || "(root)"}: ${issue.message}`;
      }
      const where =
        issue.path[0] === "states" && issue.path[1] !== undefined
          ? `state "${issue.path[1]}"${issue.path.length > 2 ? ` (${issue.path.slice(2).join(".")})` : ""}`
          : issue.path.length > 0
            ? issue.path.join(".")
            : "workflow";
      const known = knownKeysAt(issue.path);
      return issue.keys
        .map(k => `${file}: ${where}: unknown key "${k}" — did you mean "${nearest(k, known)}"?`)
        .join("\n");
    })
    .join("\n");
}

export class Loader {
  // Shared by project loaders. Session snapshots keep these objects across reloads.
  private static readonly _batchParentFixInputs = new WeakSet<
    NonNullable<StateDefinition["context_set"]>
  >();

  private readonly _bundledDir: string | null;
  private readonly _globalDir: string;
  private readonly _projectDir: string | null;
  private _workflows: Map<string, WorkflowDefinition> = new Map();
  /** The names whose loaded definition is the project tier's own file. */
  private _projectNames: ReadonlySet<string> = new Set();
  /** Parsed files by tier, including definitions shadowed by a higher tier. */
  private _tiers: readonly Tier[] = [];
  private _untrusted: readonly UntrustedFile[] = [];
  private _broken: readonly BrokenFile[] = [];
  private _clashes: readonly NameClash[] = [];
  private _legacy: readonly LegacyEntryUse[] = [];
  /** The bundled tier of the last load; a file that fails the next read keeps its entry here. */
  private _bundled: BundledTier = { tier: new Map(), broken: [] };
  private readonly _inherited: BundledTier | null;
  private readonly _trust: TrustStore;
  private _trustStamp = "none";
  private _claudeStamp = "none";
  private _globalWatcher: fs.FSWatcher | null = null;
  private _projectWatcher: fs.FSWatcher | null = null;

  /** `trust`: what gates the project tier's exec/fetch states (approvals, Claude Code's folder trust); none given, nothing is approved. */
  constructor(
    bundledDir: string | null,
    globalDir: string,
    projectDir: string | null,
    trust: TrustStore = new TrustStore(null),
    inherited: BundledTier | null = null,
  ) {
    this._inherited = inherited;
    this._bundledDir = bundledDir;
    this._globalDir = globalDir;
    this._projectDir = projectDir;
    this._trust = trust;
    fs.mkdirSync(this._globalDir, { recursive: true });
    if (this._projectDir) fs.mkdirSync(this._projectDir, { recursive: true });
    this._loadAll();
  }

  public get(name: string): WorkflowDefinition | undefined {
    this._syncTrust();
    return this._workflows.get(canonicalWorkflowName(name, "a lookup by name"));
  }

  public getAll(): Map<string, WorkflowDefinition> {
    this._syncTrust();
    return new Map(this._workflows);
  }

  /** Does this action retain the bundled batch-task write that consumes a fresh brief? */
  public usesBundledBatchParentFix(state: StateDefinition | undefined): boolean {
    return (
      state?.type === "exec" &&
      state.context_set !== undefined &&
      Loader._batchParentFixInputs.has(state.context_set)
    );
  }

  public names(): string[] {
    this._syncTrust();
    return Array.from(this._workflows.keys());
  }

  /** The project files the last load left out for want of the user's approval of their exec/fetch states. */
  public untrusted(): readonly UntrustedFile[] {
    this._syncTrust();
    return this._untrusted;
  }

  /** The files the last load could not read (or refused to reload), each with the loader's reason. */
  public broken(): readonly BrokenFile[] {
    this._syncTrust();
    return this._broken;
  }

  /** The names two files of one global or project directory define. */
  public clashes(): readonly NameClash[] {
    this._syncTrust();
    return this._clashes;
  }

  /** Why a start of `name` must be refused (two files define it); empty when it is unambiguous. */
  public clashNote(name: string): string {
    // the project's own file of a name wins over an ambiguous global one
    const project =
      this._projectDir && this._projectDir !== this._globalDir ? this._tiers.at(-1) : undefined;
    return this.clashes()
      .filter(c => c.name === name && !(c.dir === this._globalDir && project?.has(name)))
      .map(c => c.reason)
      .join("\n");
  }

  /** The global and project files that still use the entry workflow's old name. */
  public legacyUses(): readonly LegacyEntryUse[] {
    this._syncTrust();
    return this._legacy;
  }

  /** What to tell the agent about the files that failed to load (empty when none, or none named by `only`). */
  public brokenNote(requested?: string): string {
    const only =
      requested === undefined ? undefined : canonicalWorkflowName(requested, "a lookup by name");
    return this.broken()
      .filter(b => only === undefined || b.name === only)
      .map(b => `${b.file}: ${b.reason}${b.stale ? " (the last good copy keeps serving)" : ""}`)
      .join("\n");
  }

  /** What to tell the agent about the project files left out (empty when none, or none named by `only`). */
  public untrustedNote(requested?: string): string {
    const only =
      requested === undefined ? undefined : canonicalWorkflowName(requested, "a lookup by name");
    const left = this.untrusted().filter(u => only === undefined || u.name === only);
    if (left.length === 0 || !this._projectDir) return "";
    return (
      `Not loaded: ${left.map(u => `"${u.name}" (${path.basename(u.file)})`).join(", ")} declare${left.length === 1 ? "s" : ""} exec/fetch states, and ` +
      untrustedReason(projectOfWorkflowsDir(this._projectDir), this._trust)
    );
  }

  /** An approval written by `wf-trust` (or a revoked one) takes effect on the next read, without a restart; so does a trust answer given in Claude Code. */
  private _syncTrust(): void {
    if (this._trust.stamp() !== this._trustStamp) {
      this._loadAll();
      return;
    }
    // Claude Code rewrites its config constantly: reload only when it now trusts what was left out.
    const claude = this._trust.claudeStamp();
    if (this._untrusted.length === 0 || claude === this._claudeStamp || !this._projectDir) return;
    this._claudeStamp = claude;
    const root = projectOfWorkflowsDir(this._projectDir);
    if (this._untrusted.some(u => this._trust.allows(root, u.hash))) this._loadAll();
  }

  /** The project tier's directory (`<project>/.claude/workflows`), null when there is none. */
  public get projectDir(): string | null {
    return this._projectDir;
  }

  public get globalDir(): string {
    return this._globalDir;
  }

  /** The project files that passed the schema, including any refused after resolving extends. */
  public projectFiles(): readonly { name: string; file: string }[] {
    this._syncTrust();
    const project = this._projectDir && this._tiers.at(-1);
    return project ? [...project.values()].map(({ file, def }) => ({ name: def.name, file })) : [];
  }

  /** Resolve and validate the specific file, even if a higher tier defines the same name. */
  public getFile(file: string): WorkflowDefinition | undefined {
    this._syncTrust();
    for (const [tier, entries] of this._tiers.entries()) {
      const entry = [...entries.values()].find(e => e.file === file);
      if (!entry) continue;
      const wf = Loader._resolveWorkflow(this._tiers, entry.def.name, tier, this._bundled.tier);
      const errors = this._validate(wf);
      if (errors.length > 0) throw new Error(errors.join("; "));
      return wf;
    }
    return undefined;
  }

  /**
   * The stages `name`'s `model_table` would have after a restart: its chain over the templates the
   * plugin has on disk now, which may be newer than the loaded ones. Read raw, so a key this process
   * does not know hides nothing; a file or chain that does not read adds no stage.
   */
  public diskStages(name: string): ReadonlySet<string> {
    const stages = new Set<string>();
    if (!this._bundledDir) return stages;
    for (const dir of templateDirsOnDisk(this._bundledDir)) {
      try {
        const tiers = [Loader._rawTier(dir), ...this._tiers.slice(1)];
        const table = Loader._resolve(tiers, name, tiers.length - 1, []).model_table;
        for (const stage of Object.keys(table?.stages ?? {})) stages.add(stage);
      } catch {
        // this directory answers nothing about `name`
      }
    }
    return stages;
  }

  /** The workflow files of `dir`, parsed but not validated. */
  private static _rawTier(dir: string): Tier {
    const tier: Tier = new Map();
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith(".yaml") || f.endsWith(".yml"))) {
      try {
        const fp = path.join(dir, file);
        const written = parseWorkflowSource(fs.readFileSync(fp, "utf-8")) as WorkflowFile;
        const name = canonicalWorkflowName(written.name, `workflow file ${fp}`);
        const base =
          written.extends === undefined
            ? undefined
            : canonicalWorkflowName(written.extends, `extends in ${fp}`);
        tier.set(name, {
          def: { ...written, name, ...(base === undefined ? {} : { extends: base }) },
          file: fp,
        });
      } catch {
        // an unreadable file is not part of the answer
      }
    }
    return tier;
  }

  /** The workflows the project tier defines itself (not those it only inherits from below). */
  public projectWorkflows(): Map<string, WorkflowDefinition> {
    const own = new Map<string, WorkflowDefinition>();
    for (const name of this._projectNames) {
      const wf = this._workflows.get(name);
      if (wf) own.set(name, wf);
    }
    return own;
  }

  /**
   * The same bundled and global tiers under another project's existing workflow directory: what a
   * session started in that project sees. Loaded once, not watched; the bundled tier is this
   * loader's own, not a second read of a checkout that may have moved under a running server.
   */
  public forProject(projectDir: string): Loader {
    return new Loader(this._bundledDir, this._globalDir, projectDir, this._trust, this._bundled);
  }

  /** Directory where create saves new YAML files */
  public getWriteDir(scope?: "project" | "global"): string {
    if (scope === "global") return this._globalDir;
    if (scope === "project") {
      if (!this._projectDir) throw new Error("No project directory available");
      return this._projectDir;
    }
    // Default: project if available, else global
    return this._projectDir ?? this._globalDir;
  }

  /** @deprecated Use getWriteDir() */
  public get writeDir(): string {
    return this.getWriteDir();
  }

  public startWatching(): void {
    this._globalWatcher = this._watchDir(this._globalDir);
    if (this._projectDir) this._projectWatcher = this._watchDir(this._projectDir);
  }

  public stopWatching(): void {
    this._globalWatcher?.close();
    this._globalWatcher = null;
    this._projectWatcher?.close();
    this._projectWatcher = null;
  }

  public reload(): void {
    this._loadAll();
  }

  /** Delete a workflow YAML file. */
  public delete(name: string, scope?: "project" | "global"): string {
    const dirs: string[] = [];
    if (scope !== "global" && this._projectDir) dirs.push(this._projectDir);
    if (scope !== "project") dirs.push(this._globalDir);

    for (const dir of dirs) {
      const fp = this._findFile(dir, name);
      if (fp) {
        fs.unlinkSync(fp);
        return fp;
      }
    }

    const where = scope ?? "project or global";
    throw new Error(`Workflow "${name}" not found in ${where} dir`);
  }

  private _findFile(dir: string, name: string): string | null {
    // the entry workflow's file may still carry its old name: look for both, the asked one first
    const stems = ENTRY_FILE_STEMS.has(name)
      ? [name, ...[...ENTRY_FILE_STEMS].filter(s => s !== name)]
      : [name];
    for (const stem of stems)
      for (const ext of [".yaml", ".yml"]) {
        const fp = path.join(dir, stem + ext);
        const parent = path.dirname(fp);
        if (
          dir === this._projectDir &&
          projectOfWorkflowsDir(parent) !== parent &&
          isProjectSettingsFile(path.basename(fp))
        )
          continue;
        if (!fs.existsSync(fp)) continue;
        // a file found under the OTHER entry name must define the entry workflow, not another one
        if (stem === name || Loader._declaresEntry(fp)) return fp;
      }
    return null;
  }

  private static _declaresEntry(fp: string): boolean {
    try {
      const declared = (
        parseWorkflowSource(fs.readFileSync(fp, "utf-8")) as { name?: unknown } | null
      )?.name;
      return typeof declared === "string" && ENTRY_FILE_STEMS.has(declared);
    } catch {
      return false;
    }
  }

  private _watchDir(dir: string): fs.FSWatcher | null {
    try {
      return fs.watch(dir, (_event, filename) => {
        if (filename && (filename.endsWith(".yaml") || filename.endsWith(".yml"))) this._loadAll();
      });
    } catch {
      return null;
    }
  }

  private _loadAll(): void {
    // Template text may have changed — digest_on_repeat states must deliver
    // their (possibly new) full prompt once more before digesting again.
    resetDeliveredPrompts();
    this._trustStamp = this._trust.stamp();
    this._claudeStamp = this._trust.claudeStamp();
    const untrusted: UntrustedFile[] = [];
    const failures: BrokenFile[] = [];

    // Bundled (read-only defaults) → global → project: a later tier overrides by name.
    // The bundled files ship with the engine's checkout, so a failing one is the checkout moving
    // under this server: its last good copy stays and a session never loses its template.
    const tiers: Tier[] = [];
    if (this._inherited) {
      this._bundled = this._inherited;
      tiers.push(this._inherited.tier);
      failures.push(...this._inherited.broken);
    } else if (this._bundledDir) {
      this._bundled = this._loadBundled(this._bundledDir, this._bundled);
      tiers.push(this._bundled.tier);
      failures.push(...this._bundled.broken);
    }
    const report: TierReport = { clashes: [], legacy: [] };
    tiers.push(this._loadDir(this._globalDir, failures, report));
    if (this._projectDir) tiers.push(this._loadDir(this._projectDir, failures, report, untrusted));

    const next = new Map<string, WorkflowDefinition>();
    const own = new Set<string>();
    const projectTier = this._projectDir ? tiers.length - 1 : -1;
    const names = new Set(tiers.flatMap(t => [...t.keys()]));
    for (const name of names) {
      // A file that fails falls back to the same name one tier down, like a
      // file that fails the schema: a half-saved project `testing` must not
      // take `sub_workflow: testing` away from every new session.
      for (
        let found = Loader._find(tiers, name, tiers.length - 1);
        found;
        found = Loader._find(tiers, name, found.tier - 1)
      ) {
        try {
          const merged = Loader._resolveWorkflow(tiers, name, found.tier, this._bundled.tier);
          const errors = this._validate(merged);
          if (errors.length === 0) {
            for (const w of stationWarnings(merged)) console.error(w);
            next.set(name, merged);
            if (found.tier === projectTier) own.add(name);
            break;
          }
          console.error(`Validation errors in ${found.entry.file}: ${errors.join("; ")}`);
          if (!failures.some(f => f.file === found.entry.file))
            failures.push({
              name,
              file: found.entry.file,
              reason: errors.join("; "),
              stale: false,
            });
        } catch (err) {
          const message = (err as Error).message;
          console.error(`Failed to load workflow ${found.entry.file}: ${message}`);
          // an heir whose parent failed to load says so, not only that the parent is missing
          const base = /^extends "([^"]+)"/.exec(message)?.[1];
          const baseFailure = failures.find(f => f.name === base && !f.stale);
          if (!failures.some(f => f.file === found.entry.file))
            failures.push({
              name,
              file: found.entry.file,
              reason: baseFailure
                ? `${message}; "${base}" failed to load: ${baseFailure.file}: ${baseFailure.reason}`
                : message,
              stale: false,
            });
        }
      }
    }
    this._workflows = next;
    this._projectNames = own;
    this._tiers = tiers;
    this._untrusted = untrusted;
    this._broken = failures;
    this._clashes = report.clashes;
    this._legacy = report.legacy;
  }

  private static _resolveWorkflow(
    tiers: readonly Tier[],
    name: string,
    tier: number,
    bundled?: Tier,
  ) {
    const merged = Loader._resolve(tiers, name, tier, []);
    const resolved = ResolvedWorkflowSchema.parse(Loader._expandRules(merged));
    // The merged definition shares the original action until an heir replaces it.
    // Keep that provenance on the parsed action's context writes.
    const bundledAction = bundled?.get("batch-task")?.def.states?.parent_fix;
    const fixInput = resolved.states.parent_fix?.context_set;
    if (bundledAction && merged.states?.parent_fix === bundledAction && fixInput)
      Loader._batchParentFixInputs.add(fixInput);
    return resolved;
  }

  /** The highest tier at or below `maxTier` that defines `name`. */
  private static _find(
    tiers: readonly Tier[],
    name: string,
    maxTier: number,
  ): { entry: TierEntry; tier: number } | undefined {
    for (let tier = maxTier; tier >= 0; tier--) {
      const entry = tiers[tier].get(name);
      if (entry) return { entry, tier };
    }
    return undefined;
  }

  /**
   * `name` as seen from `maxTier` down, its `extends` chain merged in. A heir
   * extending its own name inherits that name from the tiers below it (a
   * project `coding` over the global/bundled one); another name resolves from
   * the top tier. `chain` holds the `name@tier` links walked so far: a repeat is a cycle.
   */
  private static _resolve(
    tiers: readonly Tier[],
    name: string,
    maxTier: number,
    chain: readonly string[],
  ): Omit<WorkflowFile, "extends"> {
    const found = Loader._find(tiers, name, maxTier);
    if (!found) {
      const from =
        chain.length > 0 ? ` (extended by ${chain[chain.length - 1].split("@")[0]})` : "";
      throw new Error(
        `extends "${name}": no such workflow${maxTier < tiers.length - 1 ? " below this tier" : ""}${from}`,
      );
    }
    const link = `${name}@${found.tier}`;
    if (chain.includes(link))
      throw new Error(`extends cycle: ${[...chain, link].map(l => l.split("@")[0]).join(" → ")}`);
    const { extends: baseName, ...own } = found.entry.def;
    if (baseName === undefined) return own;
    const base = Loader._resolve(
      tiers,
      baseName,
      baseName === name ? found.tier - 1 : tiers.length - 1,
      [...chain, link],
    );
    return {
      name: own.name,
      description: own.description ?? base.description,
      initial: own.initial ?? base.initial,
      max_transitions: own.max_transitions ?? base.max_transitions,
      model_table: own.model_table ?? base.model_table,
      resume: own.resume ?? base.resume,
      driver: own.driver ?? base.driver,
      dispatcher: own.dispatcher ?? base.dispatcher,
      map: own.map ?? base.map,
      states: Loader._carryRules(base.states, own.states),
    };
  }

  /**
   * The base's states with the heir's laid over by name; a replaced state keeps the engine's brief
   * rules (`{{rules.NAME}}`) its base prompt names, unless it names or drops them itself.
   */
  private static _carryRules(
    base: WorkflowFile["states"],
    own: WorkflowFile["states"],
  ): WorkflowFile["states"] {
    const states = { ...base, ...own };
    for (const [name, state] of Object.entries(own ?? {})) {
      const prompt = carryRules(base?.[name]?.prompt, state.prompt);
      if (prompt !== undefined && prompt !== state.prompt) states[name] = { ...state, prompt };
    }
    return states;
  }

  /** A resolved definition with the `{{rules.NAME}}` markers of its state prompts expanded. */
  private static _expandRules(def: object): object {
    const states = (def as { states?: WorkflowFile["states"] }).states;
    if (!states) return def;
    const expanded = Object.fromEntries(
      Object.entries(states).map(([name, state]) => {
        if (state.prompt === undefined) return [name, state];
        try {
          return [name, { ...state, prompt: expandRules(state.prompt) }];
        } catch (err) {
          throw new Error(`state "${name}": ${(err as Error).message}`);
        }
      }),
    );
    return { ...def, states: expanded };
  }

  /**
   * The bundled files are read as one set: they ship together with the checkout, so a file that
   * fails to load or to merge (its own schema, an `extends` chain, validation) means the checkout
   * moved under this server. The whole previous set then keeps serving, marked stale, and a heir
   * re-read from the moved checkout is never paired with a parent of the other version.
   */
  private _loadBundled(dir: string, last: BundledTier): BundledTier {
    const broken: BrokenFile[] = [];
    const tier = this._loadDir(dir, broken, undefined, undefined, true);
    for (const [name, entry] of tier) {
      try {
        const errors = this._validate(Loader._resolveWorkflow([tier], name, 0));
        if (errors.length > 0)
          broken.push({ name, file: entry.file, reason: errors.join("; "), stale: false });
      } catch (err) {
        broken.push({ name, file: entry.file, reason: (err as Error).message, stale: false });
      }
    }
    if (broken.length === 0 || last.tier.size === 0) return { tier, broken };
    return { tier: last.tier, broken: broken.map(b => ({ ...b, stale: true })) };
  }

  /**
   * `failures` collects the files that did not load. `report` (a user's directory) collects the
   * names defined twice and the uses of the old entry name. `untrusted` given: the project tier,
   * whose files may run exec/fetch states only once approved. `bundled`: the bundled tier, whose
   * unknown key means the server is older than the template.
   */
  private _loadDir(
    dir: string,
    failures: BrokenFile[],
    report?: TierReport,
    untrusted?: UntrustedFile[],
    bundled = false,
  ): Tier {
    const tier: Tier = new Map();
    if (!fs.existsSync(dir)) return tier;
    const fail = (fp: string, name: string, reason: string): void => {
      failures.push({ name, file: fp, reason, stale: false });
    };

    // The pool gate shares the workflow directory. Project settings share only the project tier.
    const hasSettings = untrusted !== undefined && projectOfWorkflowsDir(dir) !== dir;
    const files = fs
      .readdirSync(dir)
      .filter(
        f =>
          (f.endsWith(".yaml") || f.endsWith(".yml")) &&
          f !== POOL_GATE_FILE &&
          !(hasSettings && isProjectSettingsFile(f)),
      );

    // `entry` and its deprecated name `master` are one workflow: two files of one directory that
    // both claim it are refused together, since neither is the one the user meant.
    const definers = new Map<string, string[]>();
    const clash = (name: string, paths: readonly string[]): string => {
      const reason = clashReason(name, dir, paths);
      report?.clashes.push({ name, dir, reason });
      console.error(reason);
      return reason;
    };
    // The files NAMED entry and master clash whatever they declare inside.
    const namedEntry = files.filter(f => ENTRY_FILE_STEMS.has(f.replace(/\.ya?ml$/, "")));
    const namedClash =
      new Set(namedEntry.map(f => f.replace(/\.ya?ml$/, ""))).size === ENTRY_FILE_STEMS.size;
    if (namedClash) {
      const paths = namedEntry.map(f => path.join(dir, f));
      fail(paths[0], ENTRY_WORKFLOW, clash(ENTRY_WORKFLOW, paths));
    }
    for (const file of files) {
      if (namedClash && namedEntry.includes(file)) continue;
      const fp = path.join(dir, file);
      try {
        const raw = fs.readFileSync(fp, "utf-8");
        const parsed = parseWorkflowSource(raw);
        const declared = (parsed as { name?: unknown } | null)?.name;
        const fallbackName = typeof declared === "string" ? declared : file.replace(/\.ya?ml$/, "");
        const checked = WorkflowFileSchema.safeParse(parsed);
        if (!checked.success) {
          const described = describeSchemaError(fp, checked.error);
          console.error(`Failed to load workflow:\n${described}`);
          const newer = bundled && checked.error.issues.some(i => i.code === "unrecognized_keys");
          fail(
            fp,
            fallbackName,
            described.replaceAll(`${fp}: `, "") + (newer ? `; ${OLDER_SERVER}` : ""),
          );
          continue;
        }
        const written = checked.data;
        const name = canonicalWorkflowName(written.name, `workflow file ${fp}`);
        const base =
          written.extends === undefined
            ? undefined
            : canonicalWorkflowName(written.extends, `extends in ${fp}`);
        const def: WorkflowFile =
          name === written.name && base === written.extends
            ? written
            : { ...written, name, ...(base === undefined ? {} : { extends: base }) };
        const use = legacyEntryUse(fp, written);
        if (use) report?.legacy.push(use);
        const same = definers.get(name);
        if (same) same.push(fp);
        else definers.set(name, [fp]);
        // another name's later file still serves a lookup; only a start of it is refused
        if (same && name === ENTRY_WORKFLOW) continue;
        if (untrusted && actionStateNames(def.states).length > 0) {
          const hash = hashContent(raw);
          const root = projectOfWorkflowsDir(dir);
          if (!this._trust.allows(root, hash)) {
            untrusted.push({ name: def.name, file: fp, hash });
            console.error(
              `Not loaded: ${fp} declares exec/fetch states, and ${untrustedReason(root, this._trust)}`,
            );
            continue;
          }
        }
        tier.set(def.name, { def, file: fp });
      } catch (err) {
        console.error(`Failed to load workflow ${fp}:`, err);
        fail(fp, file.replace(/\.ya?ml$/, ""), (err as Error).message);
      }
    }
    for (const [name, paths] of definers) {
      if (paths.length < 2) continue;
      const reason = clash(name, paths);
      if (name !== ENTRY_WORKFLOW) continue;
      tier.delete(name);
      fail(paths[0], name, reason);
    }
    return tier;
  }

  private _validate(wf: WorkflowDefinition): string[] {
    const errors: string[] = [];
    const stateNames = new Set(Object.keys(wf.states));

    if (!stateNames.has(wf.initial)) errors.push(`initial state "${wf.initial}" does not exist`);

    const hasTerminal = Object.values(wf.states).some(s => s.terminal);
    if (!hasTerminal) errors.push("no terminal state defined");
    if (wf.model_table)
      errors.push(
        ...modelTableErrors(wf.model_table, stateNames, wf.states),
        ...codexPathErrors(wf, wf.model_table.stages, wf.model_table.review),
      );
    errors.push(...resumeErrors(wf));
    if (wf.driver) {
      const refError = driverRefError(wf.driver);
      if (refError) errors.push(refError);
      const first = wf.states[wf.initial];
      if (
        first &&
        (first.type === "exec" || first.type === "fetch" || first.sub_workflow || first.skills)
      )
        errors.push(
          `driver: the initial state "${wf.initial}" must be a prompt state (start answers with the driver's call there)`,
        );
    }

    if (wf.dispatcher) {
      const refError = driverRefError(wf.dispatcher);
      if (refError) errors.push(refError.replace(/^driver\./, "dispatcher."));
      if (wf.driver)
        errors.push("dispatcher: a workflow declares `driver:` or `dispatcher:`, not both");
      const after = wf.dispatcher.after;
      if (after !== undefined && !stateNames.has(after))
        errors.push(`dispatcher.after: state "${after}" does not exist`);
    }

    for (const [name, state] of Object.entries(wf.states)) {
      const isAction = state.type === "exec" || state.type === "fetch";
      if (state.recheck_on_resume && (state.type !== "exec" || state.background || state.fanout))
        errors.push(`state "${name}" recheck_on_resume requires a single foreground exec`);

      if (state.transitions) {
        for (const [tName, tgt] of Object.entries(state.transitions)) {
          if (!stateNames.has(tgt))
            errors.push(`state "${name}" transition "${tName}" → unknown state "${tgt}"`);
        }
      }

      for (const target of state.resets_visits ?? []) {
        if (!stateNames.has(target) || target === name)
          errors.push(
            `state "${name}" resets_visits must name another existing state: "${target}"`,
          );
      }

      if (state.on_skip !== undefined && !stateNames.has(state.on_skip))
        errors.push(`state "${name}" on_skip → unknown state "${state.on_skip}"`);

      if (state.on_exhausted !== undefined) {
        if (!stateNames.has(state.on_exhausted))
          errors.push(`state "${name}" on_exhausted → unknown state "${state.on_exhausted}"`);
        if (!state.max_visits) errors.push(`state "${name}" on_exhausted needs max_visits`);
      }

      if (isAction) {
        // Action state validation
        if (state.type === "exec" && !state.command)
          errors.push(`state "${name}" type exec requires command`);
        if (state.type === "fetch" && !state.url)
          errors.push(`state "${name}" type fetch requires url`);

        if (state.cases) {
          if (!state.default) errors.push(`state "${name}" has cases but no default`);
          for (const [key, tgt] of Object.entries(state.cases)) {
            if (!stateNames.has(tgt))
              errors.push(`state "${name}" cases "${key}" → unknown state "${tgt}"`);
          }
          if (state.default && !stateNames.has(state.default))
            errors.push(`state "${name}" default → unknown state "${state.default}"`);
        } else {
          if (!state.on_success || !state.on_error)
            errors.push(`state "${name}" action requires on_success + on_error or cases + default`);
          if (state.on_success && !stateNames.has(state.on_success))
            errors.push(`state "${name}" on_success → unknown state "${state.on_success}"`);
          if (state.on_error && !stateNames.has(state.on_error))
            errors.push(`state "${name}" on_error → unknown state "${state.on_error}"`);
        }

        if (state.resource && state.type !== "exec")
          errors.push(`state "${name}" resource is for exec states`);
        if (state.resource && state.background)
          errors.push(`state "${name}" resource cannot hold a lease for a background exec`);
        if (state.fanout && state.type !== "exec")
          errors.push(`state "${name}" fanout is for exec states`);
        if (state.fanout && state.background)
          errors.push(`state "${name}" fanout cannot run as a background exec`);
        if (state.fanout && state.resource)
          errors.push(`state "${name}" fanout leases threads_each per shard; drop resource`);
        if (state.detach) {
          if (state.type !== "exec" || state.background || state.fanout || state.resource)
            errors.push(
              `state "${name}" detach is for a single foreground exec without resource or fanout`,
            );
          if (state.on_timeout !== undefined || state.recheck_on_resume)
            errors.push(
              `state "${name}" detach routes before the command ends: drop on_timeout / recheck_on_resume`,
            );
          const key = state.detach.result_key;
          const own = Object.keys(state.context_set ?? {}).filter(
            k => k === key || k === detachExitKey(key),
          );
          if (own.length > 0)
            errors.push(
              `state "${name}" context_set cannot name "${own.join('", "')}": the detached result is written there`,
            );
        }
        if (state.on_timeout !== undefined) {
          if (state.type !== "exec" || state.background)
            errors.push(`state "${name}" on_timeout is for foreground exec states`);
          if (!stateNames.has(state.on_timeout))
            errors.push(`state "${name}" on_timeout → unknown state "${state.on_timeout}"`);
          if (state.cases?.["124"] !== undefined)
            errors.push(`state "${name}" on_timeout and cases "124" both route a timeout`);
        }
        if (state.sub_workflow)
          errors.push(`state "${name}" action state cannot have sub_workflow`);
        if (state.transitions && Object.keys(state.transitions).length > 0)
          errors.push(`state "${name}" action state cannot have transitions`);
      } else {
        // Non-action state validation
        if (
          !state.prompt &&
          !state.sub_workflow &&
          !state.terminal &&
          !state.skills?.length &&
          !state.human
        )
          errors.push(`state "${name}" has no prompt, sub_workflow, terminal, skills or human`);

        if (state.sub_workflow && !state.on_complete)
          errors.push(`state "${name}" has sub_workflow but no on_complete`);

        if (state.resource || state.fanout || state.on_timeout !== undefined)
          errors.push(`state "${name}" resource, fanout and on_timeout are for exec states`);
        if (state.detach) errors.push(`state "${name}" detach is for exec states`);
      }

      for (const key of ["stale_after", "ping_after", "parent_after"] as const)
        if (state[key] !== undefined && (state.terminal || state.sub_workflow))
          errors.push(
            `state "${name}" ${key} is never read on a ${state.terminal ? "terminal" : "sub_workflow"} state`,
          );

      if (state.delivers !== undefined && (state.terminal || state.sub_workflow || isAction))
        errors.push(
          `state "${name}" delivers is read only on a prompt state (the one an agent's deliverable is awaited at)`,
        );

      if (
        state.queue_mark !== undefined &&
        (!state.terminal || Object.keys(state.transitions ?? {}).length > 0)
      )
        errors.push(
          `state "${name}" queue_mark is read only on a terminal state with no transitions (the one that ends the session)`,
        );

      if (state.human !== undefined) {
        const routes = Object.keys(state.transitions ?? {});
        if (isAction || state.terminal || state.sub_workflow || state.skills?.length)
          errors.push(
            `state "${name}" human is a prompt state's: not on an exec, fetch, terminal, sub_workflow or skill gate`,
          );
        if (routes.length === 0)
          errors.push(
            `state "${name}" human needs transitions: each is an answer the owner may give`,
          );
        for (const p of state.human.passes ?? [])
          if (!routes.includes(p))
            errors.push(`state "${name}" human.passes "${p}" is not one of its transitions`);
        if (state.human.moved !== undefined && !stateNames.has(state.human.moved))
          errors.push(`state "${name}" human.moved → unknown state "${state.human.moved}"`);
        if (state.delivers !== undefined)
          errors.push(
            `state "${name}" human and delivers exclude each other: a human answers, no agent delivers`,
          );
      }

      // terminal + transitions is allowed: "soft terminal" — considered complete
      // but can be re-entered via transitions (useful for top-level confirmation loops)
    }

    return errors;
  }

  public validateReferences(
    workflows: ReadonlyMap<string, WorkflowDefinition> = this._workflows,
  ): string[] {
    const errors: string[] = [];
    for (const [wfName, wf] of workflows) {
      for (const [stateName, state] of Object.entries(wf.states)) {
        if (
          state.sub_workflow &&
          !this._workflows.has(
            canonicalWorkflowName(state.sub_workflow, `sub_workflow in ${wfName}`),
          )
        )
          errors.push(`${wfName}/${stateName}: sub_workflow "${state.sub_workflow}" not found`);
      }
    }
    return errors;
  }

  /**
   * Validate that every required skill referenced in a state's `skills:` list exists
   * in at least one skill directory (plugin bundle, user, or project). Optional skills
   * (`?<name>` prefix) are skipped — they're allowed to be missing.
   *
   * Skill directories: the plugin's own (templates/skills and templates/skills-stack, both served by the
   * plugin), user (~/.claude/skills/), project (<cwd>/.claude/skills/). Existence is checked by SKILL.md presence.
   *
   * Returns a flat list of error strings; non-empty result means the workflow set
   * references a non-existent required skill (typo or removed skill).
   */
  public validateSkillReferences(
    workflows: ReadonlyMap<string, WorkflowDefinition> = this._workflows,
  ): string[] {
    const errors: string[] = [];

    const skillDirs: string[] = [];
    if (this._bundledDir)
      skillDirs.push(
        path.join(this._bundledDir, "skills"),
        path.join(this._bundledDir, "skills-stack"),
      );
    skillDirs.push(path.join(os.homedir(), ".claude", "skills"));
    if (this._projectDir) skillDirs.push(path.resolve(this._projectDir, "..", "skills"));

    const exists = (name: string): boolean =>
      skillDirs.some(d => fs.existsSync(path.join(d, name, "SKILL.md")));

    for (const [wfName, wf] of workflows) {
      for (const [stateName, state] of Object.entries(wf.states)) {
        if (!state.skills) continue;
        for (const ref of state.skills) {
          if (ref.startsWith("?")) continue;
          if (!exists(ref))
            errors.push(`${wfName}/${stateName}: required skill "${ref}" not found`);
        }
      }
    }
    return errors;
  }
}
