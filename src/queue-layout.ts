// The queue header's `layout_check: <driver>[,<driver>]=<command>`: a project's command that says which changed
// files of a worktree differ from the base in layout only, so the pick claims no file for them. The engine knows no
// language. The command runs by `sh` in the worktree as `<command> <base sha> <file>…` and prints, per file, a line
// `M <path>  <class>`; only the class `layout` releases a file. Every other answer keeps the file claimed.
// The runs of one pick share one time allowance, so the pick answers within its step's limit; what a run printed
// before it was cut is kept.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { shellCommand } from "./posix-shell.js";
import { killProcessGroup } from "./process.js";
import { stateDir } from "./curator.js";

/**
 * `timeoutMs`: the time all runs of the command in one pick may take; a run still going then is killed.
 * `cooldownMs`: how long content a cut run answered nothing about is not asked about again. Seams for tests.
 */
export const layoutLimits = { timeoutMs: 20_000, cooldownMs: 10 * 60_000 };

const RELEASING_CLASS = "layout";
/** A cache value of content a cut run answered nothing about, followed by the epoch ms. A class word has no space. */
const CUT_MARK = "cut ";
/** Files one run takes, so the runs that ended are kept when a later one is cut. */
const FILES_LIMIT = 50;
const CACHE_ENTRIES = 5000;
const OUTPUT_LIMIT = 16 * 1024 * 1024;
/** Characters of file names one run takes: Windows refuses a command line past 32k. */
const ARGS_LIMIT = 20_000;

export const LAYOUT_CHECK_SHAPE = /^[A-Za-z0-9_.-]+(,[A-Za-z0-9_.-]+)*=[^\r\n]*\S[^\r\n]*$/;

export interface LayoutCheck {
  /** The `merge` attribute values of the files the command may release: drivers that merge by structure. */
  readonly drivers: ReadonlySet<string>;
  readonly command: string;
}

/** The header value, or null when it has another shape. */
export function parseLayoutCheck(value: string): LayoutCheck | null {
  if (!LAYOUT_CHECK_SHAPE.test(value)) return null;
  const at = value.indexOf("=");
  return {
    drivers: new Set(value.slice(0, at).split(",")),
    command: value.slice(at + 1).trim(),
  };
}

/** A changed file the command can be asked about: it is a regular file both in the base and in the worktree. */
export interface LayoutSubject {
  readonly file: string;
  /** The blob of the file in the base commit. */
  readonly baseBlob: string;
}

export interface LayoutAnswer {
  /** The files whose change is layout only. */
  readonly released: ReadonlySet<string>;
  /** Why files the command was asked about stay claimed although it gave no class for them. */
  readonly failed: readonly { readonly why: string; readonly files: readonly string[] }[];
}

/** The hash of the worktree file's bytes; null when it is not a regular file. */
function contentHash(file: string): string | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

function cacheFile(queueFile: string): string {
  const dir = stateDir({ STATE_DIR: process.env.STATE_DIR || process.env.WF_STATE_DIR });
  const name = createHash("sha256").update(path.resolve(queueFile)).digest("hex").slice(0, 16);
  return path.join(dir, "layout-cache", `${name}.json`);
}

/** The classes already answered, by content key; empty when there is no readable cache. */
function readCache(file: string): Map<string, string> {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return new Map(
      Object.entries(data).filter((e): e is [string, string] => typeof e[1] === "string"),
    );
  } catch {
    return new Map();
  }
}

/** Adds `fresh` to the cache, the oldest entries dropped past the cap. A cache that cannot be written is only lost. */
function writeCache(file: string, fresh: ReadonlyMap<string, string>): void {
  if (fresh.size === 0) return;
  const all = new Map([...readCache(file), ...fresh]);
  const kept = [...all].slice(-CACHE_ENTRIES);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(kept)));
    fs.renameSync(tmp, file);
  } catch {
    /* asked again at the next pick */
  }
}

interface Run {
  readonly stdout: string;
  /** Set when the run gives no answer at all. */
  readonly why?: string;
  readonly timedOut?: true;
}

/**
 * One asynchronous run of the command in `tree`, killed with its process group after `limitMs`; a cut run keeps
 * the whole lines it printed.
 */
function runCommand(
  command: string,
  tree: string,
  args: readonly string[],
  limitMs: number,
): Promise<Run> {
  return new Promise(resolve => {
    const noAnswer = (why: string): void => resolve({ stdout: "", why });
    let child;
    try {
      child = spawn(
        shellCommand(process.env, undefined, tree),
        ["-c", `${command} "$@"`, "layout_check", ...args],
        { cwd: tree, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (err) {
      noAnswer(`did not start: ${(err as Error).message}`);
      return;
    }
    const out: Buffer[] = [];
    let size = 0;
    let errTail = "";
    let done = false;
    const finish = (run: Run): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(run);
    };
    const stop = (run: Run): void => {
      if (child.pid !== undefined) killProcessGroup(child.pid, "SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      finish(run);
    };
    const timer = setTimeout(() => {
      const said = Buffer.concat(out).toString("utf8");
      stop({
        // a line cut half-way could name another class
        stdout: said.slice(0, said.lastIndexOf("\n") + 1),
        why: `timed out after ${Math.round(limitMs / 1000)} s`,
        timedOut: true,
      });
    }, limitMs);
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > OUTPUT_LIMIT) stop({ stdout: "", why: "printed too much to read" });
      else out.push(b);
    });
    child.stderr.on("data", (b: Buffer) => {
      errTail = `${errTail}${b.toString("utf8")}`.slice(-300);
    });
    child.on("error", err => finish({ stdout: "", why: `did not start: ${err.message}` }));
    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(out).toString("utf8");
      if (code === 0) finish({ stdout });
      else {
        const said = errTail.trim().split("\n").pop();
        finish({
          stdout: "",
          why: `ended with ${signal ?? `exit ${code}`}${said ? `: ${said}` : ""}`,
        });
      }
    });
  });
}

/** The class the output gives each of `files`; a file printed with two classes has none. */
function classesOf(stdout: string, files: readonly string[]): Map<string, string> {
  const asked = new Set(files);
  const found = new Map<string, string>();
  const clashed = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^M (.+?) {2,}(\S+)/.exec(line);
    const [file, word] = [m?.[1], m?.[2]];
    if (file === undefined || word === undefined || !asked.has(file)) continue;
    if (found.has(file) && found.get(file) !== word) clashed.add(file);
    found.set(file, word);
  }
  for (const f of clashed) found.delete(f);
  return found;
}

function chunked<T extends { file: string }>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  let size = 0;
  for (const item of items) {
    if (
      out.length === 0 ||
      size + item.file.length > ARGS_LIMIT ||
      out[out.length - 1]?.length === FILES_LIMIT
    ) {
      out.push([]);
      size = 0;
    }
    out[out.length - 1]?.push(item);
    size += item.file.length + 3;
  }
  return out;
}

/**
 * One pick's questions to the command. The answer of a file is kept by (command, file, base blob, worktree content),
 * so only new content is asked about. Each run's answers are kept as it ends. A command that timed out once is not
 * run again in this pick, and content its cut run answered nothing about waits `cooldownMs`.
 */
export class LayoutAsker {
  private readonly _file: string;
  private readonly _cache: Map<string, string>;
  private _hung: string | undefined;
  private _spentMs = 0;

  constructor(
    queueFile: string,
    readonly check: LayoutCheck,
  ) {
    this._file = cacheFile(queueFile);
    this._cache = readCache(this._file);
  }

  /** How long the runs of the command took so far. */
  get spentMs(): number {
    return this._spentMs;
  }

  /**
   * Which of `subjects`, changed in `tree` since `base`, are changed in layout only; no run goes past `deadline`
   * (epoch ms). Call it with no lock held.
   */
  async ask(
    tree: string,
    base: string,
    subjects: readonly LayoutSubject[],
    deadline: number,
  ): Promise<LayoutAnswer> {
    const released = new Set<string>();
    const failed = new Map<string, string[]>();
    const fail = (why: string, file: string): void => {
      failed.set(why, [...(failed.get(why) ?? []), file]);
    };
    const unasked: { file: string; key: string; hash: string }[] = [];
    for (const { file, baseBlob } of subjects) {
      const hash = contentHash(path.join(tree, file));
      // a name the command would read as an option, or that its output could not spell back, is not asked about
      if (hash === null || file.startsWith("-") || / {2}|[\r\n]/.test(file)) continue;
      const key = createHash("sha256")
        .update(JSON.stringify([this.check.command, file, baseBlob, hash]))
        .digest("hex");
      const known = this._cache.get(key);
      if (known === RELEASING_CLASS) released.add(file);
      else if (known?.startsWith(CUT_MARK) === true) {
        if (Date.now() - Number(known.slice(CUT_MARK.length)) >= layoutLimits.cooldownMs)
          unasked.push({ file, key, hash });
        else
          fail(
            `timed out at an earlier pick (not asked again for ${Math.round(layoutLimits.cooldownMs / 60_000)} min)`,
            file,
          );
      } else if (known === undefined) unasked.push({ file, key, hash });
    }
    for (const chunk of chunked(unasked)) {
      const files = chunk.map(c => c.file);
      const limit = Math.min(layoutLimits.timeoutMs - this._spentMs, deadline - Date.now());
      const run = await this._run(tree, [base, ...files], limit);
      if (run.why !== undefined && !run.timedOut) {
        for (const f of files) fail(run.why, f);
        continue;
      }
      const classes = classesOf(run.stdout, files);
      // a run that had most of the allowance and answered nothing is not repaid by every pick
      const cut =
        run.timedOut === true && classes.size === 0 && limit >= layoutLimits.timeoutMs / 2;
      const learned = new Map<string, string>();
      for (const { file, key, hash } of chunk) {
        const word = classes.get(file);
        if (word === undefined) {
          const silent =
            classes.size === 0 ? "printed nothing it can read" : "did not name the file";
          fail(run.why ?? silent, file);
          if (cut) learned.set(key, `${CUT_MARK}${Date.now()}`);
        }
        // the command read the file after it was hashed: an answer about other content releases nothing
        else if (contentHash(path.join(tree, file)) !== hash)
          fail("the file changed while the command ran", file);
        else {
          learned.set(key, word);
          if (word === RELEASING_CLASS) released.add(file);
        }
      }
      for (const [key, word] of learned) this._cache.set(key, word);
      writeCache(this._file, learned);
    }
    return { released, failed: [...failed].map(([why, files]) => ({ why, files })) };
  }

  /** One run of the command in what is left of the allowance; none once a run of this pick timed out. */
  private async _run(tree: string, args: readonly string[], limitMs: number): Promise<Run> {
    if (this._hung !== undefined) return { stdout: "", why: this._hung };
    if (limitMs <= 0) return { stdout: "", why: "was not run, the pick has no time left for it" };
    const started = Date.now();
    const run = await runCommand(this.check.command, tree, args, limitMs);
    this._spentMs += Date.now() - started;
    if (run.timedOut) this._hung = run.why;
    return run;
  }
}
