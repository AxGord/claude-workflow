import type { SessionState, WorkflowDefinition } from "./types.js";
import type { LedgerEntry } from "./ledger.js";
import type { SessionHead, Storage } from "./storage.js";
import { prunePolicy, sessionHead } from "./storage.js";
import type { WatchClock } from "./stale.js";
import { EventLog } from "./event-log.js";
import { Loader } from "./loader.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { TrustStore, hashContent } from "./trust.js";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { vi } from "vitest";

export class InMemoryStorage implements Storage {
  private _data = new Map<string, SessionState>();

  read(sessionId: string): SessionState | null {
    return this._data.get(sessionId) ?? null;
  }

  /** Memory-only event log, fed like Storage feeds its own. */
  readonly events = new EventLog();

  #parent(s: SessionState): SessionState | null {
    return s.parent_session_id ? this.read(s.parent_session_id) : null;
  }

  async write(sessionId: string, state: SessionState): Promise<void> {
    this.events.observe(this.read(sessionId), state, this.#parent(state));
    this._data.set(sessionId, state);
  }

  async withParentLock<T>(
    sessionId: string,
    reserve: (parent: SessionState | null) => Promise<T>,
  ): Promise<T> {
    // In-memory reads and writes publish synchronously, including inside reserve.
    return reserve(this.read(sessionId));
  }

  async update(
    sessionId: string,
    change: (current: SessionState | null) => SessionState | null,
  ): Promise<SessionState | null> {
    const next = change(this.read(sessionId));
    if (next) {
      this.events.observe(this.read(sessionId), next, this.#parent(next));
      this._data.set(sessionId, next);
    }
    return next;
  }

  list(): string[] {
    return Array.from(this._data.keys());
  }

  delete(sessionId: string): boolean {
    return this._data.delete(sessionId);
  }

  readAll(): SessionState[] {
    return Array.from(this._data.values());
  }

  readWhere(wanted: (head: SessionHead) => boolean): SessionState[] {
    return this.readAll().filter(s => wanted(sessionHead(s)));
  }

  pickupSnapshot(resumedConversation: string) {
    return Promise.resolve({
      sessions: this.readAll(),
      conversations: new Set([resumedConversation]),
    });
  }

  pruneTerminal(keep: number): void {
    prunePolicy(this.readAll(), keep, id => this.delete(id));
  }

  /** Ledger lines appended so far, in order. */
  readonly ledger: object[] = [];

  async appendLedger(entry: object): Promise<void> {
    this.ledger.push(entry);
  }

  private _watchClock: WatchClock | undefined;

  readWatchClock(): WatchClock | undefined {
    return this._watchClock;
  }

  writeWatchClock(clock: WatchClock): void {
    this._watchClock = clock;
  }

  readLedger(): LedgerEntry[] {
    return this.ledger as LedgerEntry[];
  }
}

export function createFixtureDir(workflows: Record<string, object>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-test-"));
  for (const [name, def] of Object.entries(workflows)) {
    const full = { name, ...def };
    fs.writeFileSync(path.join(dir, `${name}.yaml`), YAML.stringify(full));
  }
  return dir;
}

/** Empty files at `names` under `dir`, so that a fixture's one-word `touches:` entries name files of its repo. */
export function stubFiles(dir: string, ...names: string[]): void {
  for (const n of names) fs.writeFileSync(path.join(dir, n), "");
}

export function createTestLoader(workflows: Record<string, object>): {
  loader: Loader;
  dir: string;
} {
  const dir = createFixtureDir(workflows);
  const loader = new Loader(null, dir, null);
  return { loader, dir };
}

export function createTestEngine(workflows: Record<string, object>): {
  engine: Engine;
  storage: InMemoryStorage;
  loader: Loader;
  executor: Executor;
  dir: string;
} {
  const storage = new InMemoryStorage();
  const { loader, dir } = createTestLoader(workflows);
  const executor = new Executor();
  const engine = new Engine(storage, loader, executor);
  return { engine, storage, loader, executor, dir };
}

/** A trust store in its own temp file that approves each of `files` as it is now (a project file with exec states loads only then). */
export function trustStoreFor(...files: string[]): TrustStore {
  const store = new TrustStore(
    path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-trust-")), "trusted-workflows.json"),
  );
  for (const f of files) store.add(hashContent(fs.readFileSync(f)), f);
  return store;
}

export function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Minimal valid workflow for tests. */
export const SIMPLE_WORKFLOW = {
  initial: "start",
  states: {
    start: {
      prompt: "Start state",
      transitions: { next: "end" },
    },
    end: {
      prompt: "Done",
      terminal: true,
      outcome: "complete",
    },
  },
} as const;

/** Workflow with multiple states for transition tests. */
export const MULTI_STATE_WORKFLOW = {
  initial: "a",
  states: {
    a: {
      prompt: "State A",
      transitions: { go_b: "b", go_c: "c" },
    },
    b: {
      prompt: "State B",
      transitions: { go_c: "c", back: "a" },
    },
    c: {
      prompt: "State C",
      terminal: true,
      outcome: "complete",
    },
  },
} as const;

/**
 * The dashboard's /graph.js (the workflow graph and its panel, shared with the documentation site) as an
 * expression for a `vm` context that runs the page's script: the module's `export`s are dropped and its
 * names become the value, which the test assigns to the page's `Graph`.
 */
export function graphModuleExpression(): string {
  const file = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "dashboard",
    "graph.js",
  );
  const source = fs.readFileSync(file, "utf8");
  const names = [...source.matchAll(/^export (?:function|const) (\w+)/gm)].map(m => m[1]);
  return `(() => { ${source.replace(/^export /gm, "")}\n return { ${names.join(", ")} }; })()`;
}

/**
 * A test that writes into a worktree the engine under test prepared must write into its own temp
 * dir: when the setup failed (timed out under load) the path is empty and a write lands in the
 * repo cwd. Returns the path, or throws.
 */
export function assertUnderTmp(dir: string): string {
  const tmp = fs.realpathSync(os.tmpdir());
  const resolved = dir === "" ? "" : path.resolve(dir);
  if (resolved === "" || !resolved.startsWith(tmp + path.sep))
    throw new Error(`not under the temp dir ${tmp}: ${JSON.stringify(dir)}`);
  return dir;
}

/** The env var that fixes the timeout factor (a positive number); a nested run inherits it. */
export const TIMEOUT_FACTOR_ENV = "WF_TEST_TIMEOUT_FACTOR";
const MAX_TIMEOUT_FACTOR = 8;

/**
 * How many times slower than a quiet host this one runs, for the guards of tests that start a nested
 * vitest: the run's own time grows with the host's load (and on the emulated Windows VM), and a fixed
 * budget turned the gate red outside the slice. `WF_TEST_TIMEOUT_FACTOR` fixes it; else the one-minute
 * load average per cpu, rounded up, at least 1 and at most 8 (Windows reports no load average).
 * Pure: a test reads the process's one sample through `hostFactor()`.
 */
export function timeoutFactor(
  env: NodeJS.ProcessEnv = process.env,
  load: number = os.loadavg()[0] ?? 0,
  cpus: number = os.cpus().length,
): number {
  const fixed = Number(env[TIMEOUT_FACTOR_ENV]);
  const factor = Number.isFinite(fixed) && fixed > 0 ? fixed : Math.ceil(load / Math.max(1, cpus));
  return Number.isFinite(factor) ? Math.min(MAX_TIMEOUT_FACTOR, Math.max(1, factor)) : 1;
}

let sampled: number | undefined;

/**
 * This process's factor, sampled once: a test's guard (read when its file loads), the child's timeout
 * and the factor put in the child's env must be one number, and the load average moves between those
 * reads (a guard of 3x beside a child allowed 4x would let the child outlive its own test).
 */
export const hostFactor = (): number => {
  sampled ??= timeoutFactor();
  return sampled;
};

/** A timeout or test guard of `baseMs` on a quiet host, scaled by `hostFactor()`. */
export const scaledMs = (baseMs: number): number => Math.round(baseMs * hostFactor());

/**
 * `spawnSync` of a child process with a `timeout`: a child that hangs or cannot start fails the test
 * at once, with the child's own output in the message, instead of hanging the suite until the test's
 * guard fires with no word on which child it was. The timeout must be below the test's own. The child
 * gets this process's timeout factor in its env, so a nested run scales its own budgets by the same
 * number as the run around it, whatever the load is when it starts.
 */
export function spawnChild(
  cmd: string,
  args: string[],
  options: Omit<SpawnSyncOptionsWithStringEncoding, "encoding"> & {
    timeout: number;
  },
): { status: number | null; stdout: string; stderr: string } {
  // VITEST_MAX_WORKERS (the pool gate's lease share, set for the suite that runs this test) overrides
  // a child's own --maxWorkers flag: a child that names its worker count keeps it.
  const env = { ...(options.env ?? process.env) };
  if (args.some(a => a.startsWith("--maxWorkers"))) delete env.VITEST_MAX_WORKERS;
  env[TIMEOUT_FACTOR_ENV] ??= String(hostFactor());
  const r = spawnSync(cmd, args, { ...options, env, encoding: "utf8" });
  if (r.error)
    throw new Error(
      `${cmd} ${args.join(" ")}: ${r.error.message} (timeout ${options.timeout} ms)\n${r.stdout}${r.stderr}`,
    );
  return r;
}

/** Words of a text, split on whitespace. */
export const docWords = (text: string): number => text.trim().split(/\s+/).filter(Boolean).length;

export interface DocScan {
  /** Each block of consecutive prose lines, joined by a space. */
  blocks: string[];
  /** Each table cell. */
  cells: string[];
}

/**
 * The one scanner of a docs page's prose shape. A blank line, a list item, a heading, a table
 * row, a code fence, an inline svg or the front matter ends a block; fences, svg and front
 * matter hold no block; each table row's cells go to `cells`.
 */
export function scanDoc(md: string): DocScan {
  const lines = md.split("\n");
  const out: DocScan = { blocks: [], cells: [] };
  let fence = false;
  let svg = false;
  let cur: string[] = [];
  const flush = (): void => {
    if (cur.length > 0) out.blocks.push(cur.join(" "));
    cur = [];
  };
  const front = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
  for (const line of lines.slice(front)) {
    if (line.trimStart().startsWith("```")) {
      flush();
      fence = !fence;
    } else if (fence) flush();
    else if (line.startsWith("<svg") || svg) {
      flush();
      svg = !line.includes("</svg>");
    } else if (line.trimStart().startsWith("|")) {
      flush();
      out.cells.push(...line.split(/(?<!\\)\|/).slice(1, -1));
    } else if (line.startsWith("#") || line.trim() === "") flush();
    else {
      if (/^\s*([-*]|\d+\.) /.test(line)) flush();
      cur.push(line.trim());
    }
  }
  flush();
  return out;
}

/** A pid a test may signal: an integer above 1. Check it before a `finally` kill of a pid read from a file (an empty read is 0, the whole process group). */
export function isSignalablePid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 1;
}

let tempPluginDir = "";

/**
 * A copy of the plugin a test can run built files from: `build/` compiled into a temp dir (never the
 * repo's own `build/`, which a spawned `wf-*` of a parallel test reads while a compile rewrites it),
 * the repo's `scripts/` and `package.json`, and `node_modules` linked. Compiled once per test file; the
 * file removes it in `afterAll` with `removeTempPlugin()` (a vitest worker never runs an exit handler).
 */
export function tempPlugin(): string {
  if (tempPluginDir !== "") return tempPluginDir;
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-temp-plugin-")));
  const r = spawnSync(
    process.execPath,
    [
      path.join(repo, "node_modules/typescript7/bin/tsc"),
      "-p",
      repo,
      "--outDir",
      path.join(dir, "build"),
    ],
    { cwd: repo, encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`tsc: ${r.stdout}${r.stderr}`);
  fs.cpSync(path.join(repo, "scripts"), path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(repo, "package.json"), path.join(dir, "package.json"));
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"));
  tempPluginDir = dir;
  return dir;
}

/** Removes what `tempPlugin()` made; call it in `afterAll`. */
export function removeTempPlugin(): void {
  if (tempPluginDir !== "") fs.rmSync(tempPluginDir, { recursive: true, force: true });
  tempPluginDir = "";
}

/**
 * Point `WF_POOL_DIR` at an isolated test directory with a restore function for `afterEach`.
 */
export function isolatePoolDir(): { dir: string; restore: () => void } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-pool-iso-")));
  const was = process.env.WF_POOL_DIR;
  process.env.WF_POOL_DIR = dir;
  return {
    dir,
    restore: () => {
      if (was === undefined) delete process.env.WF_POOL_DIR;
      else process.env.WF_POOL_DIR = was;
      cleanupDir(dir);
    },
  };
}

/**
 * Copy the hook script `hooks/<name>.mjs` and the library it imports into `hooksDir` (a plugin root's `hooks/`, made
 * when absent); returns the copied script's path, run as `node <path>`.
 */
export function copyHook(hooksDir: string, name: string): string {
  const repoHooks = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const file of [`${name}.mjs`, "hook-lib.mjs"])
    fs.copyFileSync(path.join(repoHooks, file), path.join(hooksDir, file));
  return path.join(hooksDir, `${name}.mjs`);
}

/**
 * A Codex path per stage (an exec naming it as `codex_stage`, leading to `to`), for a fixture whose table gives a
 * stage a `codex:` row: the load refuses such a row on a stage with no path.
 */
export function withCodexRoutes(
  workflow: { initial: string; states: Readonly<Record<string, object>> },
  ...stages: string[]
) {
  const { initial } = workflow;
  const names = [...stages.map(stage => `codex_route_${stage}`), "codex_route_run"];
  const routes = names.map((name, i) => {
    const next = names[i + 1] ?? initial;
    const exec = { type: "exec" as const, on_success: next, on_error: next };
    const stage = stages[i];
    return [
      name,
      stage === undefined
        ? { ...exec, command: "wf-codex" }
        : { ...exec, command: "true", context_set: { codex_stage: stage } },
    ] as const;
  });
  const start = workflow.states[initial] as {
    type?: string;
    transitions?: Record<string, string>;
  };
  // A move no test takes (an answer nobody gives; for an exec, a timeout): it only makes the routes reachable.
  const edge =
    start.type === "exec"
      ? { on_timeout: names[0] }
      : { transitions: { ...start.transitions, codex_route: names[0] } };
  return {
    ...workflow.states,
    [initial]: { ...start, ...edge },
    ...Object.fromEntries(routes),
  };
}

/**
 * Wait for `cond`. The ceiling is a hang guard under the test timeout, never a speed bound: a test
 * asserts the event, at whatever time a loaded host delivers it.
 */
export async function until(cond: () => boolean): Promise<void> {
  // process.uptime, not the clocks a test may hold still (manualClock)
  const end = process.uptime() + 50;
  while (!cond()) {
    if (process.uptime() > end) throw new Error(`never happened: ${String(cond)}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

/**
 * `Date.now` and `performance.now` that only the test moves, timers left real: a deadline then
 * counts what the test advanced and nothing of the host's speed.
 */
export function manualClock() {
  let now = Date.now();
  const spies = [
    vi.spyOn(Date, "now").mockImplementation(() => now),
    vi.spyOn(performance, "now").mockImplementation(() => now),
  ];
  return {
    advance: (ms: number): void => {
      now += ms;
    },
    set: (at: number): void => {
      now = at;
    },
    restore: (): void => {
      for (const s of spies) s.mockRestore();
    },
  };
}

/** Whether a hooks.json command runs the hook script `name` (`node -e "<loader>" <name> [args]`). */
export function runsHook(command: string, name: string): boolean {
  return new RegExp(`" ${name}(?: |$)`).test(command);
}
