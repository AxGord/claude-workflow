// The hxq read gate: in a project whose language menu marks `hx` as `hxq OK` (`scripts/scan-project.sh`:
// the project holds .hx files and `hxq probe` runs), a parseable .hx is read through hxq, never through
// grep or a text viewer. PreToolUse(Bash|Grep) decides, SubagentStart adds one context line, and the
// gate reaches the main session and every sub-agent alike (a hook does not look at the caller).
//
// Gated shapes, per statement of the command line (pipes are NOT cut: a piped reader still reads the
// upstream file, but each stage owns its operands):
//   - grep family (grep egrep fgrep rg ack ag, `git grep`, the Grep tool) that reaches a project .hx: a
//     named file, a glob, or a recursive search into a directory holding one that its --include /
//     --exclude / -g / -t filters let through;
//   - viewers (sed cat awk nl tac bat less more head tail, `rtk read`) with a project .hx operand,
//     `find ... -exec <reader>` and `find ... | xargs <reader>` over .hx, and a `for`/`while` loop that
//     feeds one a .hx;
//   - a grep family search that reaches a project JSON document (`hxq get <file> <path>` reads those).
// `git diff|show|log|blame` is review of a change, not text extraction, and is never gated. A reader
// after an hxq stage (`hxq refs ... | head`) is only nudged toward `--limit N`.
//
// Escapes, in the command line: `# HXQ_OK:prose` excuses a grep family STRING search and nothing else
// (a viewer of a parseable .hx stays denied); `# HXQ_OK` is verified: it passes only when every named
// .hx is a concrete file that `hxq ast <file> --depth 0` cannot parse, never for a glob or a directory.
//
// Scope. A .hx is "project" unless it lies in scratch: `/tmp`, `$TMPDIR` (unless the project itself
// lives there), a `-logs` directory, `node_modules`, `.git`. A JSON document is "project" inside the
// project's git root (and its main checkout, for a worktree). Not covered: a write (the hxq write ops
// own it), a program that reads the file for itself (`python -c`, `node -e`), a whole-file Read.
// A guard against a reflex, not an adversary; any error passes the call.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseShell, type Statement } from "./hxq-shell.js";

export interface HxqGatePayload {
  readonly hook_event_name?: unknown;
  readonly tool_name?: unknown;
  readonly tool_input?: Record<string, unknown>;
  readonly cwd?: unknown;
}

export type HxqGateDecision =
  | { readonly kind: "deny" | "warn"; readonly reason: string }
  | { readonly kind: "context"; readonly text: string };

/** What the gate needs from the machine: injectable, so a test needs no hxq. */
export interface HxqTools {
  /** The project's menu marks hx `hxq OK`: it holds .hx files, and hxq runs. */
  enabled(root: string): boolean;
  /** `hxq ast <file> --depth 0` cannot parse the file (a genuine skip-parse). */
  skipParse(file: string): boolean;
}

export interface HxqGateOptions {
  readonly tools?: HxqTools;
  /** Scratch roots; default `/tmp`, `/private/tmp`, the OS temp dir and `$TMPDIR`. */
  readonly scratch?: readonly string[];
}

export const SUBAGENT_LINE =
  "hxq: .hx is read through hxq, never grep/sed/cat/head/tail — load Skill hxq first (`hxq show <file> --select '<sel>'`, `hxq refs`, `hxq search`; project JSON: `hxq get <file> <path>`).";

const R_GREP =
  "hxq gate: structural query on a parseable .hx — use hxq, grep/rg forbidden. Where a name is declared, read or written: `hxq refs <Name> <dir> [--decls --source]`; who uses a type: `hxq uses`; a pattern: `hxq search '<pattern>'`; a string or comment: `hxq lit '<text>' <dir> [--include-comments]`; the code of one node: `hxq show <file> --select '<sel>'`. A text search of something that is not code structure: add `# HXQ_OK:prose`. To search other files, name them (`--include='*.md'`, `-g '*.md'`, a path with no .hx).";
const R_READ =
  "hxq gate: viewing a parseable .hx via sed/cat/head/tail/awk — use `hxq show <file> [--range L:L2 | --select <sel>]` (`--outline` maps the file first), not shell text extraction.";
const R_READ_FIND_EXEC =
  "hxq gate: `find … -exec <reader>` (or `find … | xargs <reader>`) over .hx is locate-then-view in one shell call. Locate by declaration and read in one call: `hxq refs <Name> <dir> --decls --source` (`--doc` adds the leading doc comment); or locate by file name with `find <dir> -name X.hx` (no -exec), then `hxq show <path> --select '<sel>'`.";
const R_TRUNCATE_LIST =
  "hxq gate: hxq output is already structured — drop `| head/tail/sed/awk`; use `hxq … --limit N` (refs, uses, meta, search, blast, lit, mentions) or read the whole output.";
const R_TRUNCATE_BOUNDED =
  "hxq gate: hxq output is already structured — drop `| head/tail/sed/awk`; `ast`, `diff`, `strip` and `writer-equals` are bounded: narrow with `--depth N` or `--select`.";
const R_READ_PROSE =
  "hxq gate: `# HXQ_OK:prose` excuses a grep/rg STRING search only — it does not excuse viewing a parseable .hx via sed/cat/head/tail/awk. Use `hxq show <file> [--range L:L2 | --select <sel>]`.";
const R_JSON =
  "hxq gate: grep over a project JSON document — read it structurally: `hxq get <file> <path>` (a dotted path, `.` the whole document, `--select '<sel>'` to start from a node). Not for scratch output in /tmp or a `-logs` directory; to search other files, name them (`--include='*.md'`, `-g '*.md'`).";
const R_NOVERIFY =
  "hxq gate: `# HXQ_OK` is verified. Either a named .hx parses (probed with `hxq ast <file> --depth 0`), or no concrete .hx file was named (a glob, a directory, a recursive search). It passes only when every named .hx genuinely fails to parse. Use hxq, or `# HXQ_OK:prose` for a real string or comment search.";

type Escape = "grep" | "read" | "json";
interface Finding {
  readonly escape: Escape;
  readonly reason: string;
  /** Concrete project .hx files the stage reads (what `# HXQ_OK` verifies). */
  readonly files: readonly string[];
  /** A glob or a directory is read: a verified escape cannot cover it. */
  readonly broad: boolean;
}
interface Warning {
  readonly warn: string;
}

const GREP_HEADS = new Set(["grep", "egrep", "fgrep", "rg", "ack", "ag"]);
const VIEW_HEADS = new Set(["sed", "cat", "awk", "nl", "tac", "bat", "less", "more"]);
const TRUNC_HEADS = new Set(["head", "tail"]);
const SHELL_HEADS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set([
  "sudo",
  "command",
  "env",
  "rtk",
  "time",
  "nohup",
  "exec",
  "builtin",
  "nice",
  "stdbuf",
  "export",
  "local",
  "declare",
  "readonly",
  "do",
  "then",
  "else",
  "elif",
  "if",
  "while",
  "until",
  "!",
  "{",
  "}",
]);
const BOUNDED_HXQ = new Set(["ast", "diff", "strip", "writer-equals"]);
const GIT_VCS = new Set(["diff", "show", "log", "blame"]);
const GIT_OPTION_VALUE = new Set(["-C", "-c"]);
const WALK_BUDGET = 20000;
const GLOB_CHAR = /[*?[{]/;

const GREP_SHORT_VALUE = new Set(["e", "f", "m", "A", "B", "C", "d", "D"]);
const RG_SHORT_VALUE = new Set(["e", "f", "g", "t", "T", "m", "A", "B", "C", "j", "M", "E", "r"]);
const GREP_LONG_VALUE = new Set([
  "include",
  "exclude",
  "exclude-dir",
  "include-dir",
  "exclude-from",
  "file",
  "regexp",
  "max-count",
  "after-context",
  "before-context",
  "context",
  "label",
  "directories",
  "devices",
  "binary-files",
  "group-separator",
  "glob",
  "iglob",
  "type",
  "type-not",
  "type-add",
  "replace",
  "threads",
  "max-filesize",
  "encoding",
  "max-depth",
  "sort",
  "sortr",
  "ignore-file",
  "pre",
  "pre-glob",
  "engine",
  "colors",
  "color",
  "ignore",
  "depth",
]);
const TYPE_EXT: Readonly<Record<string, readonly string[]>> = {
  hx: [".hx"],
  haxe: [".hx"],
  json: [".json"],
  md: [".md", ".markdown"],
  markdown: [".md", ".markdown"],
  js: [".js", ".mjs", ".cjs"],
  ts: [".ts", ".tsx"],
  py: [".py"],
  yaml: [".yaml", ".yml"],
  txt: [".txt"],
  sh: [".sh"],
};

// ---------------------------------------------------------------------------------------------
// globs and the file system

function globRegExp(glob: string): RegExp {
  let out = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const e = glob.indexOf("]", i + 2);
      if (e < 0) out += "\\[";
      else {
        out +=
          "[" +
          glob
            .slice(i + 1, e)
            .replace(/^!/, "^")
            .replace(/\\/g, "\\\\") +
          "]";
        i = e;
      }
    } else if (c === "{") {
      depth++;
      out += "(?:";
    } else if (c === "}" && depth > 0) {
      depth--;
      out += ")";
    } else if (c === "," && depth > 0) out += "|";
    else out += c.replace(/[.+^$()|\\]/g, "\\$&");
  }
  return new RegExp(`^${out}${"(?:)".repeat(depth)}$`);
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

const statOf = (p: string): fs.Stats | undefined => {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
};

/** The paths a glob names (every wildcard segment read off the disk), bounded. */
function expandGlob(abs: string): string[] {
  let level = ["/"];
  let budget = WALK_BUDGET;
  for (const seg of abs.split("/")) {
    if (seg === "") continue;
    const next: string[] = [];
    for (const base of level) {
      if (seg === "**") {
        const stack = [base];
        while (stack.length && budget > 0) {
          const d = stack.pop() as string;
          next.push(d);
          let entries: fs.Dirent[] = [];
          try {
            entries = fs.readdirSync(d, { withFileTypes: true });
          } catch {
            /* unreadable */
          }
          for (const e of entries) {
            budget--;
            if (e.isDirectory() && !/^(node_modules|\.git)$/.test(e.name))
              stack.push(path.join(d, e.name));
          }
        }
      } else if (GLOB_CHAR.test(seg)) {
        const re = globRegExp(seg);
        let entries: string[] = [];
        try {
          entries = fs.readdirSync(base);
        } catch {
          /* unreadable */
        }
        for (const name of entries) {
          budget--;
          if (re.test(name) && (!name.startsWith(".") || seg.startsWith(".")))
            next.push(path.join(base, name));
        }
      } else {
        const p = path.join(base, seg);
        if (fs.existsSync(p)) next.push(p);
      }
    }
    level = next.slice(0, 2000);
  }
  return level;
}

/** The nearest git root of `dir` and, for a linked worktree, its main checkout. */
function projectRoots(dir: string): string[] {
  let d = real(path.resolve(dir));
  for (;;) {
    const git = path.join(d, ".git");
    const st = statOf(git);
    if (st?.isDirectory()) return [d];
    if (st?.isFile()) {
      try {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(git, "utf8"));
        const gitDir = m ? path.resolve(d, m[1].trim()) : "";
        const main = /^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.exec(gitDir)?.[1];
        return main ? [d, real(main)] : [d];
      } catch {
        return [d];
      }
    }
    const up = path.dirname(d);
    if (up === d) return [];
    d = up;
  }
}

const under = (p: string, root: string): boolean =>
  p === root || p.startsWith(root.endsWith("/") ? root : root + "/");

// ---------------------------------------------------------------------------------------------
// the command

interface Cmd {
  readonly head: string;
  readonly args: string[];
  /** `rtk read`, which views a file like `cat`. */
  readonly rtkRead: boolean;
  /** `git diff|show|log|blame`. */
  readonly vcs: boolean;
  /** `git grep`, which searches the tree without `-r`. */
  readonly gitGrep: boolean;
}

/** The command word of a stage and its arguments: assignments, wrappers and git's global options skipped. */
function commandOf(words: readonly string[]): Cmd | undefined {
  let i = 0;
  let rtk = false;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) i++;
    else if (WRAPPERS.has(w)) {
      if (w === "rtk") rtk = true;
      i++;
      // `sudo -u x`, `env -i`, `nice -n 5`: the wrapper's own options
      while (i < words.length && words[i].startsWith("-") && w !== "rtk") i++;
    } else break;
  }
  if (i >= words.length) return undefined;
  let head = words[i].split("/").pop() ?? "";
  let args = words.slice(i + 1);
  let vcs = false;
  let gitGrep = false;
  if (head === "git") {
    let k = 0;
    while (k < args.length && args[k].startsWith("-")) k += GIT_OPTION_VALUE.has(args[k]) ? 2 : 1;
    const sub = args[k];
    if (sub === "grep") {
      head = "grep";
      gitGrep = true;
      args = args.slice(k + 1);
    } else if (sub !== undefined && GIT_VCS.has(sub)) vcs = true;
  }
  const rtkRead = rtk && head === "read";
  return { head, args, rtkRead, vcs, gitGrep };
}

/** The script of `bash -c '…'` / `eval …`, which is a command line of its own. */
function shellBody(cmd: Cmd): string | undefined {
  if (cmd.head === "eval") return cmd.args.join(" ");
  if (!SHELL_HEADS.has(cmd.head)) return undefined;
  const k = cmd.args.findIndex(a => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
  return k >= 0 ? cmd.args[k + 1] : undefined;
}

/** Every statement of a command line, the bodies of `$( )` and of `bash -c` included. */
function flatten(src: string, depth = 0): Statement[] {
  const statements = parseShell(src);
  const out = [...statements];
  if (depth > 4) return out;
  for (const stmt of statements)
    for (const stage of stmt) {
      for (const sub of stage.subs) out.push(...flatten(sub, depth + 1));
      const c = commandOf(stage.words);
      const body = c ? shellBody(c) : undefined;
      if (body !== undefined) out.push(...flatten(body, depth + 1));
    }
  return out;
}

class Ctx {
  readonly cdDirs: string[] = [];
  readonly vars = new Map<string, string[]>();
  roots: string[] = [];
  readonly scratch: string[];

  constructor(
    readonly cwd: string,
    scratch: readonly string[],
  ) {
    this.scratch = [...new Set(scratch.flatMap(s => [s, real(s)]))].filter(s => s !== "");
  }

  /** Write the values of `$NAME` / `${NAME}` back; a loop variable gives one word per value. */
  subst(word: string, depth = 0): string[] {
    let w = word.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, this.cwd);
    if (!w.includes("$") || depth > 3) return [w];
    for (const [name, values] of this.vars) {
      const re = new RegExp(`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`, "g");
      if (!re.test(w)) continue;
      return values.flatMap(v =>
        this.subst(
          w.replace(re, () => v),
          depth + 1,
        ),
      );
    }
    w = w.replace(/^~\//, os.homedir() + "/");
    return [w];
  }

  /** The path as it exists: a relative one is looked for under every `cd` target, last first, then the cwd. */
  resolve(p: string): string {
    const q = p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
    if (path.isAbsolute(q)) return GLOB_CHAR.test(q) ? path.normalize(q) : real(path.normalize(q));
    const glob = GLOB_CHAR.test(q);
    for (let i = this.cdDirs.length - 1; i >= 0; i--) {
      const c = path.join(path.resolve(this.cwd, this.cdDirs[i]), q);
      if (fs.existsSync(glob ? path.dirname(c) : c)) return glob ? c : real(c);
    }
    const c = path.join(this.cwd, q);
    return glob ? c : real(c);
  }

  inRoots(abs: string): boolean {
    return this.roots.some(r => under(abs, r));
  }

  isScratch(abs: string): boolean {
    if (/(^|\/)(node_modules|\.git)(\/|$)/.test(abs) || /-logs(\/|$)/.test(abs)) return true;
    if (this.inRoots(abs)) return false;
    return this.scratch.some(r => under(abs, r));
  }

  /** A .hx that is not scratch, whatever tree it lies in. */
  projectHx(abs: string): boolean {
    return abs.endsWith(".hx") && !this.isScratch(abs);
  }

  /** A JSON document inside the project (its git root, a worktree's main checkout included). */
  projectJson(abs: string): boolean {
    return abs.endsWith(".json") && this.inRoots(abs) && !this.isScratch(abs);
  }
}

// ---------------------------------------------------------------------------------------------
// grep family

interface GrepSpec {
  readonly operands: string[];
  readonly recursive: boolean;
  readonly includes: string[];
  readonly excludes: string[];
  readonly excludeDirs: string[];
  readonly types: string[];
  readonly typesNot: string[];
  readonly hidden: boolean;
  /** `rg --files`: names files, reads none. */
  readonly listOnly: boolean;
}

function parseGrep(head: string, args: readonly string[], gitGrep: boolean): GrepSpec {
  const rg = head === "rg";
  const ignoring = head === "rg" || head === "ack" || head === "ag";
  const shortValue = rg
    ? RG_SHORT_VALUE
    : ignoring
      ? new Set([...GREP_SHORT_VALUE, "G"])
      : GREP_SHORT_VALUE;
  const spec = {
    operands: [] as string[],
    recursive: ignoring || gitGrep,
    includes: [] as string[],
    excludes: [] as string[],
    excludeDirs: [] as string[],
    types: [] as string[],
    typesNot: [] as string[],
    hidden: !ignoring,
    listOnly: false,
  };
  const positional: string[] = [];
  let patternGiven = false;
  const glob = (g: string): void => {
    (g.startsWith("!") ? spec.excludes : spec.includes).push(g.replace(/^!/, ""));
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = a.slice(2, eq < 0 ? undefined : eq);
      let value = eq < 0 ? undefined : a.slice(eq + 1);
      if (value === undefined && GREP_LONG_VALUE.has(name) && name !== "color") value = args[++i];
      if (name === "recursive" || name === "dereference-recursive") spec.recursive = true;
      else if (name === "include" || name === "glob" || name === "iglob") glob(value ?? "");
      else if (name === "exclude") spec.excludes.push(value ?? "");
      else if (name === "exclude-dir") spec.excludeDirs.push(value ?? "");
      else if (name === "type") spec.types.push(value ?? "");
      else if (name === "type-not") spec.typesNot.push(value ?? "");
      else if (name === "hidden") spec.hidden = true;
      else if (name === "files") {
        spec.listOnly = true;
        patternGiven = true;
      } else if (name === "regexp" || name === "file") patternGiven = true;
    } else if (a.length > 1 && a.startsWith("-")) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k];
        if (shortValue.has(ch)) {
          const value = a.slice(k + 1) || args[++i];
          if (ch === "e" || ch === "f") patternGiven = true;
          else if (rg && ch === "g") glob(value ?? "");
          else if (rg && ch === "t") spec.types.push(value ?? "");
          else if (rg && ch === "T") spec.typesNot.push(value ?? "");
          break;
        }
        if (!rg && (ch === "r" || ch === "R")) spec.recursive = true;
        if (rg && ch === "u") spec.hidden = true;
      }
    } else positional.push(a);
  }
  for (const operand of patternGiven ? positional : positional.slice(1)) {
    // git pathspec magic: `:!*.json` and `:(exclude)x` name what the search SKIPS
    const magic = /^:(?:!|\^|\(exclude\))(.*)$/.exec(operand);
    if (magic) spec.excludes.push(magic[1]);
    else if (!operand.startsWith(":")) spec.operands.push(operand);
  }
  return spec;
}

const lastSegment = (g: string): string => g.split("/").pop() ?? g;

/** Does the search let a file of this name through its --include / --exclude / -g / -t filters? */
function allows(spec: GrepSpec, name: string): boolean {
  if (spec.includes.length && !spec.includes.some(g => globRegExp(lastSegment(g)).test(name)))
    return false;
  if (spec.excludes.some(g => globRegExp(lastSegment(g)).test(name))) return false;
  const known = (types: readonly string[]): string[] =>
    types.flatMap(t => TYPE_EXT[t] ?? []).filter(Boolean);
  const want = known(spec.types);
  if (spec.types.length && want.length && !want.some(e => name.endsWith(e))) return false;
  return !known(spec.typesNot).some(e => name.endsWith(e));
}

function dirHolds(spec: GrepSpec, dir: string, ext: string): boolean {
  let budget = WALK_BUDGET;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop() as string;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (--budget < 0) return false;
      if (e.isDirectory()) {
        if (/^(node_modules|\.git)$|-logs$/.test(e.name)) continue;
        if (!spec.hidden && e.name.startsWith(".")) continue;
        if (spec.excludeDirs.some(g => globRegExp(g).test(e.name))) continue;
        stack.push(path.join(d, e.name));
      } else if (e.name.endsWith(ext) && allows(spec, e.name)) return true;
    }
  }
  return false;
}

interface Reach {
  files: string[];
  broad: boolean;
}

/** The files with extension `ext` a search reads: named ones, and directories it walks that hold one. */
function grepReach(spec: GrepSpec, ext: ".hx" | ".json", ctx: Ctx, stdinFed: boolean): Reach {
  const reach: Reach = { files: [], broad: false };
  if (spec.listOnly) return reach;
  const operands = spec.operands.length
    ? spec.operands.flatMap(o => ctx.subst(o))
    : stdinFed || !spec.recursive
      ? []
      : ["."];
  const ok = (abs: string): boolean => (ext === ".hx" ? ctx.projectHx(abs) : ctx.projectJson(abs));
  for (const operand of operands) {
    if (operand === "-") continue;
    const abs = ctx.resolve(operand);
    for (const c of GLOB_CHAR.test(abs) ? expandGlob(abs) : [abs]) {
      const st = statOf(c);
      if (!st) continue;
      if (st.isFile()) {
        if (ok(c) && allows(spec, path.basename(c))) reach.files.push(c);
      } else if (st.isDirectory() && spec.recursive && !ctx.isScratch(c + "/")) {
        if ((ext === ".hx" || ctx.inRoots(c)) && dirHolds(spec, c, ext)) reach.broad = true;
      }
    }
  }
  return reach;
}

// ---------------------------------------------------------------------------------------------
// the analysis of one command line

const hxPathOf = (word: string): string | undefined => {
  const m = /^(.*\.hx)(?::\d+(?::\d+)?)?$/.exec(word);
  return m?.[1];
};

function viewerFiles(operands: readonly string[], ctx: Ctx): Reach {
  const reach: Reach = { files: [], broad: false };
  for (const operand of operands.flatMap(o => ctx.subst(o))) {
    const p = hxPathOf(operand);
    if (p === undefined) continue;
    const abs = ctx.resolve(p);
    for (const c of GLOB_CHAR.test(abs) ? expandGlob(abs) : [abs])
      if (ctx.projectHx(c) && statOf(c)?.isFile()) reach.files.push(c);
  }
  return reach;
}

/** The `find` of a pipeline names .hx files under a project directory (a -name glob, a path). */
function findNamesHx(args: readonly string[], ctx: Ctx): boolean {
  if (!args.some(a => a.endsWith(".hx"))) return false;
  const stop = args.findIndex(a => a.startsWith("-") || a === "(" || a === "!");
  const roots = stop < 0 ? args : args.slice(0, stop);
  const dirs = roots.length ? roots.flatMap(r => ctx.subst(r)) : ["."];
  return dirs.some(r => !ctx.isScratch(ctx.resolve(r) + "/"));
}

const XARGS_VALUE = new Set(["-I", "-n", "-P", "-d", "-L", "-E", "-s", "-a"]);

function xargsInner(args: readonly string[]): Cmd | undefined {
  let k = 0;
  while (k < args.length && args[k].startsWith("-")) k += XARGS_VALUE.has(args[k]) ? 2 : 1;
  return commandOf(args.slice(k));
}

interface Analysis {
  readonly findings: Finding[];
  readonly warnings: Warning[];
}

function analyze(command: string, ctx: Ctx): Analysis {
  const findings: Finding[] = [];
  const warnings: Warning[] = [];
  const statements = flatten(command);

  // the shell state a path or a variable may come from
  for (const stmt of statements)
    for (const stage of stmt) {
      const w = stage.words;
      if (w[0] === "for" && w[2] === "in") {
        const values = w.slice(3).flatMap(v => ctx.subst(v));
        ctx.vars.set(w[1], values);
        continue;
      }
      let i = 0;
      while (i < w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i])) {
        const eq = w[i].indexOf("=");
        const value = w[i].slice(eq + 1);
        if (value !== "") ctx.vars.set(w[i].slice(0, eq), ctx.subst(value));
        i++;
      }
      const c = commandOf(w);
      const target = c?.head === "cd" ? c.args[0] : undefined;
      if (target !== undefined && !target.includes("$") && !target.startsWith("-"))
        ctx.cdDirs.push(target);
    }
  ctx.roots = [
    ...new Set([ctx.cwd, ...ctx.cdDirs.map(d => path.resolve(ctx.cwd, d))].flatMap(projectRoots)),
  ];

  let loop = false;
  let loopViewerVar = false;
  let hxqSeen = false;
  const allHx: string[] = [];

  for (const stmt of statements) {
    const upstream: string[] = [];
    let findHx = false;
    let hxq: { bounded: boolean; namesHx: boolean } | undefined;
    for (const [idx, stage] of stmt.entries()) {
      const words = stage.words;
      if (["for", "while", "until"].includes(words[0])) loop = true;
      for (const x of [...words, ...stage.inputs]) {
        const p = hxPathOf(x);
        if (p !== undefined) allHx.push(p);
      }
      let c = commandOf(words);
      let args = c?.args ?? [];
      let fromXargs = false;
      const piped = upstream.filter(u => hxPathOf(u) !== undefined || GLOB_CHAR.test(u));
      if (c?.head === "xargs") {
        const inner = xargsInner(args);
        if (inner) {
          c = inner;
          args = [...inner.args, ...piped];
          fromXargs = true;
        }
      }
      upstream.push(...words.slice(1));
      if (!c) continue;
      const stdinFed = idx > 0 && !fromXargs;

      const apq = c.head === "node" ? words.findIndex(x => /(^|\/)apq\.js$/.test(x)) : -1;
      if (c.head === "hxq" || c.head === "apq" || apq >= 0) {
        hxqSeen = true;
        const sub = apq >= 0 ? words[apq + 1] : args[0];
        hxq = {
          bounded: BOUNDED_HXQ.has(sub ?? ""),
          namesHx: words.some(x => hxPathOf(x) !== undefined),
        };
        continue;
      }
      if (c.vcs) {
        hxqSeen = true; // a review of a change: the loop rule below must not read it as a view
        continue;
      }
      if (c.head === "find") {
        const named = findNamesHx(args, ctx);
        if (named) findHx = true;
        const k = args.findIndex(a => a === "-exec" || a === "-execdir");
        const inner = k >= 0 ? commandOf(args.slice(k + 1)) : undefined;
        if (named && inner && (GREP_HEADS.has(inner.head) || isViewer(inner)))
          findings.push({
            escape: GREP_HEADS.has(inner.head) ? "grep" : "read",
            reason: GREP_HEADS.has(inner.head) ? R_GREP : R_READ_FIND_EXEC,
            files: [],
            broad: true,
          });
        continue;
      }
      if (GREP_HEADS.has(c.head)) {
        if (fromXargs && findHx) {
          findings.push({ escape: "grep", reason: R_GREP, files: [], broad: true });
          continue;
        }
        const spec = parseGrep(c.head, args, c.gitGrep);
        const hx = grepReach(spec, ".hx", ctx, stdinFed);
        if (hx.files.length || hx.broad) {
          findings.push({ escape: "grep", reason: R_GREP, files: hx.files, broad: hx.broad });
          continue;
        }
        const json = grepReach(spec, ".json", ctx, stdinFed);
        if (json.files.length || json.broad)
          findings.push({ escape: "json", reason: R_JSON, files: [], broad: true });
        continue;
      }
      if (isViewer(c)) {
        if (fromXargs && findHx) {
          findings.push({ escape: "read", reason: R_READ_FIND_EXEC, files: [], broad: true });
          continue;
        }
        const operands = [...args, ...stage.inputs];
        const reach = viewerFiles(operands, ctx);
        if (reach.files.length) {
          findings.push({ escape: "read", reason: R_READ, files: reach.files, broad: reach.broad });
          continue;
        }
        if (operands.some(o => o.includes("$") && !o.startsWith("-"))) loopViewerVar = true;
        if (hxq?.namesHx)
          warnings.push({ warn: hxq.bounded ? R_TRUNCATE_BOUNDED : R_TRUNCATE_LIST });
      }
    }
  }

  // `ls X.hx | while read f; do cat "$f"; done`: the loop feeds a viewer a path no one word names
  if (loop && loopViewerVar && !hxqSeen) {
    const reach = viewerFiles(allHx, ctx);
    if (reach.files.length)
      findings.push({ escape: "read", reason: R_READ, files: reach.files, broad: reach.broad });
  }
  return { findings, warnings };
}

function isViewer(c: Cmd): boolean {
  return VIEW_HEADS.has(c.head) || TRUNC_HEADS.has(c.head) || c.rtkRead;
}

// ---------------------------------------------------------------------------------------------
// the machine

const SKIP_PARSE_OUTPUT = /expected|parse error|Unexpected|skip-parse/;

export function realHxqTools(): HxqTools {
  const onPath = (): boolean =>
    (process.env.PATH ?? "").split(path.delimiter).some(d => {
      try {
        fs.accessSync(path.join(d, "hxq"), fs.constants.X_OK);
        return !fs.statSync(path.join(d, "hxq")).isDirectory();
      } catch {
        return false;
      }
    });
  return {
    enabled(root: string): boolean {
      if (!onPath() || !projectHasHx(root)) return false;
      const probe = spawnSync("hxq", ["probe", "class C{}"], {
        env: { ...process.env, HXQ_QUIET: "1" },
        stdio: "ignore",
        timeout: 15000,
      });
      return probe.status === 0;
    },
    skipParse(file: string): boolean {
      const r = spawnSync("hxq", ["ast", file, "--depth", "0"], {
        encoding: "utf8",
        input: "",
        timeout: 15000,
      });
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      if (/^\(/.test(out) || out.includes("(module")) return false;
      return SKIP_PARSE_OUTPUT.test(out);
    },
  };
}

/** The project holds a .hx file (tracked or not ignored); outside git, one within four directories. */
export function projectHasHx(root: string): boolean {
  const git = spawnSync(
    "git",
    ["-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "--", "*.hx"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 15000 },
  );
  if (git.status === 0) return git.stdout.trim() !== "";
  const stack: [string, number][] = [[root, 0]];
  let budget = 5000;
  while (stack.length) {
    const [d, depth] = stack.pop() as [string, number];
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (--budget < 0) return false;
      if (e.isFile() && e.name.endsWith(".hx")) return true;
      if (e.isDirectory() && depth < 3 && !e.name.startsWith(".") && e.name !== "node_modules")
        stack.push([path.join(d, e.name), depth + 1]);
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// the decision

function defaultScratch(): string[] {
  return ["/tmp", "/private/tmp", os.tmpdir(), process.env.TMPDIR ?? ""].filter(s => s !== "");
}

type Verdict = { kind: "deny"; reason: string } | { kind: "pass" };

/** A finding against the escapes in the command line. */
function settle(f: Finding, prose: boolean, hasOk: boolean, tools: HxqTools): Verdict {
  if (f.escape === "json") return prose ? { kind: "pass" } : { kind: "deny", reason: f.reason };
  if (f.escape === "read" && prose) return { kind: "deny", reason: R_READ_PROSE };
  if (f.escape === "grep" && prose) return { kind: "pass" };
  if (!hasOk) return { kind: "deny", reason: f.reason };
  // verified: every named file must be a genuine skip-parse, and a glob or a directory cannot be named
  const verified = !f.broad && f.files.length > 0 && f.files.every(file => tools.skipParse(file));
  return verified ? { kind: "pass" } : { kind: "deny", reason: R_NOVERIFY };
}

function decideBash(
  command: string,
  cwd: string,
  tools: HxqTools,
  scratch: readonly string[],
): HxqGateDecision | undefined {
  const ctx = new Ctx(cwd, scratch);
  const { findings, warnings } = analyze(command, ctx);
  if (!findings.length && !warnings.length) return undefined;
  const root = ctx.roots[0] ?? cwd;
  if (!tools.enabled(root)) return undefined;
  const prose = command.includes("HXQ_OK:prose");
  const hasOk = command.includes("HXQ_OK");
  for (const f of findings) {
    const v = settle(f, prose, hasOk, tools);
    if (v.kind === "deny") return { kind: "deny", reason: v.reason };
  }
  return warnings.length ? { kind: "warn", reason: warnings[0].warn } : undefined;
}

function decideGrepTool(
  input: Record<string, unknown>,
  cwd: string,
  tools: HxqTools,
  scratch: readonly string[],
): HxqGateDecision | undefined {
  const str = (k: string): string => {
    const v = input[k];
    return typeof v === "string" ? v : "";
  };
  const pattern = str("pattern");
  if (pattern.includes("HXQ_OK:prose")) return undefined;
  const ctx = new Ctx(cwd, scratch);
  ctx.roots = projectRoots(cwd);
  const target = str("path");
  const spec: GrepSpec = {
    operands: [target === "" ? "." : target],
    recursive: true,
    includes: str("glob") === "" ? [] : [str("glob")],
    excludes: [],
    excludeDirs: [],
    types: str("type") === "" ? [] : [str("type")],
    typesNot: [],
    hidden: false,
    listOnly: false,
  };
  const hx = grepReach(spec, ".hx", ctx, false);
  const finding: Finding | undefined =
    hx.files.length || hx.broad
      ? { escape: "grep", reason: R_GREP, files: hx.files, broad: hx.broad }
      : undefined;
  const json = finding ? undefined : grepReach(spec, ".json", ctx, false);
  const jsonFinding: Finding | undefined =
    json && (json.files.length || json.broad)
      ? { escape: "json", reason: R_JSON, files: [], broad: true }
      : undefined;
  const f = finding ?? jsonFinding;
  if (!f || !tools.enabled(ctx.roots[0] ?? cwd)) return undefined;
  const v = settle(f, false, pattern.includes("HXQ_OK"), tools);
  return v.kind === "deny" ? { kind: "deny", reason: v.reason } : undefined;
}

/** One hook payload: a deny or a nudge for a PreToolUse(Bash|Grep) call, the context line for SubagentStart. */
export function decideHxqGate(
  payload: HxqGatePayload,
  opts: HxqGateOptions = {},
): HxqGateDecision | undefined {
  const cwd = typeof payload.cwd === "string" && payload.cwd !== "" ? payload.cwd : process.cwd();
  const tools = opts.tools ?? realHxqTools();
  const scratch = opts.scratch ?? defaultScratch();
  if (payload.hook_event_name === "SubagentStart") {
    const root = projectRoots(cwd)[0] ?? cwd;
    return tools.enabled(root) ? { kind: "context", text: SUBAGENT_LINE } : undefined;
  }
  const input = payload.tool_input ?? {};
  if (payload.tool_name === "Bash" && typeof input.command === "string")
    return decideBash(input.command, cwd, tools, scratch);
  if (payload.tool_name === "Grep") return decideGrepTool(input, cwd, tools, scratch);
  return undefined;
}
