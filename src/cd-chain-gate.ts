// A `cd` to a directory that does not exist fails and leaves the shell where it was, so whatever the command
// runs next works in the start directory: a relative write lands in the wrong tree and reports success. A
// PreToolUse decision on a Bash call refuses such a call, and only that: the `cd` is followed through the
// operators after it (`&&` skips, `||` and `;` run), and a command that then only reports (`echo`), stops
// (`exit`) or runs in another directory passes.
//
// Not judged: a target only the run can tell (an unknown variable, a glob, `cd -`), one that an earlier part of
// the command may create (names it, in the outer command too for a `sh -c` text or a shell's heredoc; names it
// with a value only the run can tell; or clones or unpacks), a `cd` that is itself a condition or part of a
// pipeline. A speed bump for a confused agent, not a sandbox: not caught is a directory an earlier part of the
// command removes, or a `cd` in a script.
import fs from "node:fs";
import path from "node:path";
import { resolveIn } from "./path-canon.js";
import { basename, commandOf, splitSegments, type Segment, type Word } from "./pool-gate.js";
import { projectCdChainGate } from "./project-settings.js";
import { assign, read, redirectsOf, type Variables } from "./sed-gate.js";
import { cdDestination, cdOperand, programAt } from "./shell-walk.js";
import { stripHeredocs } from "./trust-write-gate.js";

export interface CdChainPayload {
  readonly tool_name?: unknown;
  readonly tool_input?: Record<string, unknown>;
  readonly cwd?: string;
}

export interface CdChainDecision {
  readonly permissionDecision?: "deny";
  readonly permissionDecisionReason?: string;
  readonly additionalContext?: string;
}

/** A `cd` that fails at this call, and the first command that would then run in the start directory. */
export interface CdHarm {
  readonly cd: string;
  readonly target: string;
  readonly next: string;
  readonly start: string;
}

/** One simple command, with the operators written before it. */
interface Step {
  /** Every word as written, keywords and redirects included. */
  readonly raw: readonly string[];
  /** The program and its arguments: keywords, assignments, runners and redirects dropped. */
  readonly words: readonly Word[];
  readonly name: string;
  /** The arguments and redirect targets. */
  readonly named: readonly Word[];
  /** Redirects write a file. */
  readonly writes: boolean;
  /** A `$(…)` or backtick runs a command of its own. */
  readonly substitutes: boolean;
  /** The operator that joins it to what is before: `&&`, `||`, `|`, `;`, a newline; "" for the first. */
  readonly joiner: string;
  /** The subshell parentheses before it, in order. */
  readonly parens: readonly string[];
  /** Subshell depth it runs at, and the least depth reached on the way to it. */
  readonly depth: number;
  readonly low: number;
  /** The segment as written. */
  readonly seg: Segment;
  readonly text: string;
}

/** What one walk of a command reads; a `sh -c` text is a walk of its own. */
interface Script {
  readonly command: string;
  readonly steps: readonly Step[];
  readonly bodies: readonly string[];
  readonly vars: Variables;
  readonly env: NodeJS.ProcessEnv;
  readonly isDir: (dir: string) => boolean;
  /** The directory the command starts in. */
  readonly start: string;
  /** Each step as it was walked: the directory it runs in and what its words name there. */
  readonly seen: Seen[];
  /** Whether what ran before this text, in the command that holds it, may create a directory. */
  readonly outer: Maker;
}

/** Whether something may create `target`; `relative`: the `cd` named it from the directory it is in. */
type Maker = (target: string, relative: boolean) => boolean;

interface Seen {
  readonly dir: string | undefined;
  /** The arguments and redirect targets, with the variables of that moment; `UNKNOWN` for what only the run can tell. */
  readonly named: readonly string[];
}

const UNKNOWN = "\0";

const walked = (script: Script, step: Step, dir: string | undefined): Seen => ({
  dir,
  named: step.named.map(word => read(word, script.command, script.vars, 0, UNKNOWN).text),
});

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const OPERATORS = /\|\||&&|;;|\|&|[;|&()\n]/g;
const OPENERS = new Set(["{", "if", "for", "while", "until", "case"]);
const CLOSERS = new Set(["}", "fi", "done", "esac"]);
/** Keywords a command word can follow; a `cd` behind one of the first set is a condition. */
const CONDITIONS = new Set(["if", "elif", "while", "until", "!"]);
const KEYWORDS = new Set([...CONDITIONS, "then", "do", "else", "{", "time"]);
/** Commands that change nothing and read nothing by a path. */
const HARMLESS = new Set([
  "",
  "echo",
  "printf",
  "true",
  "false",
  ":",
  "set",
  "export",
  "unset",
  "local",
  "sleep",
  "wait",
  "pwd",
  "date",
]);
/** Programs that create directories below their own, under names they are never told. */
const BUILDERS = new Set(
  "npm pnpm yarn bun make cmake ninja cargo go mvn gradle haxe haxelib lime openfl sh bash zsh node python python3 ruby".split(
    " ",
  ),
);
const LEAVES = new Set(["exit", "return", "break", "continue"]);
/** Programs whose naming a directory does not make it. */
const READERS = new Set(["cd", "pushd", "popd", "echo", "printf", "ls", "cat", "stat"]);
/** Programs whose last operand is what they make. */
const COPIERS = new Set(["cp", "mv", "ln", "rsync", "install"]);
/** Programs that create directories they are not told the name of. */
const UNPACKERS = new Set(["tar", "unzip", "7z", "unar", "ditto"]);

export function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The subshell parentheses of a gap between two commands, and the operator that joins them. */
function gapOf(gap: string): { parens: string[]; joiner: string } {
  const found =
    gap
      .replace(/\\\n/g, " ")
      .replace(/#[^\n]*/g, "")
      .match(OPERATORS) ?? [];
  const parens = found.filter(o => o === "(" || o === ")");
  const lists = found.filter(o => o !== "(" && o !== ")");
  // A newline after an operator only continues the line.
  const joiner = [...lists].reverse().find(o => o !== "\n") ?? lists[0] ?? "";
  return { parens, joiner };
}

function stepsOf(command: string): Step[] | undefined {
  const segments = splitSegments(command);
  if (!segments) return undefined;
  const steps: Step[] = [];
  let end = 0;
  let depth = 0;
  for (const seg of segments) {
    if (seg.words.length === 0) continue;
    const first = seg.words[0].start;
    const last = seg.words[seg.words.length - 1].end;
    const { parens, joiner } = gapOf(command.slice(end, first));
    let low = depth;
    for (const p of parens) {
      depth = p === "(" ? depth + 1 : Math.max(0, depth - 1);
      low = Math.min(low, depth);
    }
    const { args, targets } = redirectsOf(seg, command);
    const plain = commandOf({ words: args, op: seg.op }).words;
    const words = plain.slice(programAt(plain).at);
    steps.push({
      raw: seg.words.map(w => w.value),
      words,
      name: words.length > 0 ? basename(words[0].value).replace(/\.exe$/i, "") : "",
      named: [...words.slice(1), ...targets],
      writes: targets.some(t => !t.value.startsWith("/dev/")),
      substitutes: seg.words.some(w =>
        (w.expansions ?? []).some(e => /^(\$\(|`)/.test(w.value.slice(e.start, e.end))),
      ),
      joiner: steps.length === 0 ? "" : joiner,
      parens,
      depth,
      low,
      seg,
      text: command.slice(first, last),
    });
    end = last;
  }
  return steps;
}

/** The keywords in front of a step's command, and the word after them. */
function leading(step: Step): string[] {
  const out: string[] = [];
  for (const v of step.raw) {
    out.push(v);
    if (!KEYWORDS.has(v)) break;
  }
  return out;
}

/** Where a `cd` step goes from `from`; undefined when only the run can tell. */
function destination(script: Script, step: Step, from: string | undefined): string | undefined {
  const operand = cdOperand(step.words);
  if (operand) {
    const { text } = read(operand, script.command, script.vars);
    // A glob; or a `$` left as text, which a script written by the command expands when it runs.
    if (/[*?[{$]/.test(text)) return undefined;
    // A relative name is looked for along CDPATH first.
    if (script.env.CDPATH && !path.isAbsolute(text) && !text.startsWith(".")) return undefined;
  }
  // `cd old new` rewrites the current path (zsh).
  if (step.words.slice(1).filter(w => !w.value.startsWith("-")).length > 1) return undefined;
  return cdDestination(step.words, script.command, script.vars, from);
}

const isInside = (dir: string, root: string): boolean =>
  dir === root || dir.startsWith(root + path.sep);
/** Whether `text` spells the path `dir`, with either separator of Windows. */
const mentions = (text: string, dir: string): boolean =>
  text.replace(/\\/g, "/").includes(dir.replace(/\\/g, "/"));

const slashed = (p: string): string => p.replace(/\\/g, "/");

/** Which of `step.named` may make a directory when part of it is only known to the run. */
function mayMake(step: Step, i: number): boolean {
  const args = step.words.slice(1).map(w => w.value);
  // past the arguments stand the redirect targets
  if (i >= args.length) return false;
  if (step.name === "mkdir") return true;
  if (step.name === "git") return args.includes("worktree") || args[0] === "init";
  // a copy or a move makes its destination, the last operand
  if (!COPIERS.has(step.name)) return false;
  return args.slice(i + 1).every(a => a.startsWith("-"));
}

/** Whether a path with `UNKNOWN` parts, named in `dir`, can lead to `target`; `exact`: by `mkdir`. */
function leadsTo(value: string, dir: string | undefined, target: string, exact: boolean): boolean {
  const parts = value.split(UNKNOWN);
  const [first] = parts;
  // What starts with an unknown part may be any path; a known start is resolved (Windows: given its drive).
  if (first !== "") {
    if (dir === undefined && !path.isAbsolute(first)) return false;
    const known = resolveIn(dir ?? "/", first);
    // resolving drops the separator an unknown part follows
    parts[0] = /[\\/]$/.test(first) && !/[\\/]$/.test(known) ? known + "/" : known;
  }
  const whole = slashed(parts.join(UNKNOWN));
  // `mkdir -p` makes every directory above what it names too; an unknown part alone names none of them.
  const above = exact
    ? [...whole.matchAll(/\//g)].map(m => whole.slice(0, m.index)).filter(p => /[^\0/]/.test(p))
    : [];
  return [...above, whole].some(made => {
    const pattern = made
      .split(UNKNOWN)
      .map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    return new RegExp(exact ? `^${pattern}$` : `^${pattern}(/.*)?$`).test(slashed(target));
  });
}

/**
 * Whether `step`, walked as `at`, may create `target`; `relative` as for a `Maker`. `forBody`: a heredoc body
 * asks, so a shell that reads its stdin may be the one running that body, and makes nothing ahead of it.
 */
function creates(
  script: Script,
  step: Step,
  at: Seen,
  target: string,
  relative: boolean,
  forBody = false,
): boolean {
  if (READERS.has(step.name)) return false;
  // A build or a script makes its own output folder.
  const runsBody =
    forBody && SHELLS.has(step.name) && step.words.slice(1).every(w => w.value.startsWith("-"));
  const builder =
    !runsBody && (BUILDERS.has(step.name) || step.words[0]?.value.startsWith("./") === true);
  if (relative && builder && at.dir !== undefined && isInside(target, at.dir)) return true;
  const [, first = "", second = ""] = step.words.map(w => w.value);
  if (UNPACKERS.has(step.name)) return true;
  if (step.name === "git" && (first === "clone" || second === "clone")) return true;
  if (
    ["cargo", "npm", "pnpm", "yarn"].includes(step.name) &&
    ["new", "init", "create"].includes(first)
  )
    return true;
  return at.named.some((text, i) => {
    if (mentions(text, target)) return true;
    const value = text.replace(/^-[^=]*=/, "");
    if (value.includes(UNKNOWN))
      return mayMake(step, i) && leadsTo(value, at.dir, target, step.name === "mkdir");
    if (value === "" || value.startsWith("-") || at.dir === undefined) return false;
    const named = resolveIn(at.dir, value);
    // `mkdir` makes what it names; a copy or a clone of a missing directory may fill it with more.
    return (
      isInside(named, target) ||
      (step.name !== "mkdir" && isInside(target, named) && !script.isDir(named))
    );
  });
}

/** Whether the `cd` step at `cd` names its directory relative to where it is. */
function isRelative(script: Script, cd: Step): boolean {
  const operand = cdOperand(cd.words);
  return operand !== undefined && !path.isAbsolute(read(operand, script.command, script.vars).text);
}

/** Whether a step before `at`, a heredoc body but `own`, or the outer command may create `target`. */
function madeBefore(
  script: Script,
  at: number,
  target: string,
  relative: boolean,
  own?: string,
): boolean {
  return (
    script.outer(target, relative) ||
    script.bodies.some(body => body !== own && mentions(body, target)) ||
    script.seen
      .slice(0, at)
      .some((seen, i) =>
        creates(script, script.steps[i], seen, target, relative, own !== undefined),
      )
  );
}

/** Whether the directory of the `cd` at `at` may be created before it runs. */
function made(script: Script, at: number, target: string): boolean {
  return madeBefore(script, at, target, isRelative(script, script.steps[at]));
}

/** The step after the unit that starts at `at`: a subshell, a compound command or one command. */
function afterUnit(steps: readonly Step[], at: number): number {
  const head = steps[at];
  let k = at + 1;
  if (head.parens.at(-1) === "(") {
    while (k < steps.length && steps[k].low >= head.depth) k++;
    return k;
  }
  let open = 0;
  for (k = at; k < steps.length; k++) {
    for (const v of leading(steps[k])) {
      if (OPENERS.has(v)) open++;
      else if (CLOSERS.has(v)) open--;
    }
    if (open <= 0) break;
  }
  return k + 1;
}

/** Follows a failed `cd` at `at`: the step that would run in the start directory, or whether the shell ends. */
function follow(
  script: Script,
  at: number,
  target: string,
  errexit: boolean,
): { harm?: Step; exits?: boolean } {
  const { steps } = script;
  const { depth } = steps[at];
  const next = steps[at + 1];
  if (errexit && next && next.joiner !== "&&" && next.joiner !== "||") return { exits: true };
  // A list that runs in the background is a subshell: what follows it starts where the command did anyway.
  for (let k = at; k < steps.length; k++) {
    if (steps[k].seg.op === "&") return {};
    const joiner = steps[k + 1]?.joiner;
    if (joiner !== "&&" && joiner !== "||" && joiner !== "|" && joiner !== "|&") break;
  }
  let failed = true;
  let skipped = false;
  for (let k = at + 1; k < steps.length; ) {
    const step = steps[k];
    // The subshell the `cd` was in has closed: its directory does not matter any more.
    if (step.low < depth) return {};
    script.seen[k] = walked(script, step, script.start);
    const piped = step.joiner === "|" || step.joiner === "|&";
    skipped = piped ? skipped : step.joiner === (failed ? "&&" : "||");
    // A compound command of a skipped pipeline is skipped whole too.
    if (skipped) {
      k = afterUnit(steps, k);
      continue;
    }
    if (LEAVES.has(step.name) && step.depth === depth) return { exits: true };
    if (step.name === "cd" || step.name === "pushd") {
      const to = destination(script, step, script.start);
      // It moves on to a directory of its own.
      if (to === undefined || script.isDir(to) || made(script, k, to)) return {};
      failed = true;
    } else if (CLOSERS.has(step.name)) {
      // the end of a compound command keeps its status
    } else if (
      (HARMLESS.has(step.name) || LEAVES.has(step.name)) &&
      !step.writes &&
      !step.substitutes
    )
      failed = step.name === "false" || LEAVES.has(step.name);
    else if (creates(script, step, script.seen[k], target, false)) return {};
    else return { harm: step };
    k++;
  }
  return {};
}

/** Whether the `cd` at `at` moves the shell for what follows: no condition, pipeline or background job. */
function judged(steps: readonly Step[], at: number): boolean {
  const step = steps[at];
  const next = steps[at + 1];
  return (
    !leading(step).some(v => CONDITIONS.has(v)) &&
    step.joiner !== "|" &&
    step.joiner !== "|&" &&
    !["|", "|&", "&"].includes(step.seg.op) &&
    next !== undefined
  );
}

/** `set -e` / `set +e` of a step, or `errexit` as it was. */
function errexitAfter(step: Step, errexit: boolean): boolean {
  if (step.name !== "set") return errexit;
  let on = errexit;
  const args = step.words.slice(1).map(w => w.value);
  args.forEach((a, i) => {
    if (/^-[A-Za-z]*e/.test(a) || (a.endsWith("o") && args[i + 1] === "errexit")) on = a[0] === "-";
    if (/^\+[A-Za-z]*e/.test(a) || (a === "+o" && args[i + 1] === "errexit")) on = false;
  });
  return on;
}

interface Start {
  readonly dir: string;
  readonly vars: Variables;
  readonly errexit: boolean;
  /** What may create a directory before this text runs; absent for the command itself. */
  readonly outer?: Maker;
}

function walk(
  text: string,
  from: Start,
  env: NodeJS.ProcessEnv,
  isDir: (dir: string) => boolean,
  nested: number,
): CdHarm | undefined {
  const { plain, bodies } = stripHeredocs(text);
  const steps = stepsOf(plain);
  if (!steps) return undefined;
  const script: Script = {
    command: plain,
    steps,
    bodies,
    vars: new Map(from.vars),
    env,
    isDir,
    start: from.dir,
    seen: [],
    outer: from.outer ?? (() => false),
  };
  let dir: string | undefined = from.dir;
  let errexit = from.errexit;
  const outer: { dir: string | undefined; errexit: boolean }[] = [];
  let shellFed = false;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    for (const p of step.parens) {
      if (p === "(") outer.push({ dir, errexit });
      else ({ dir, errexit } = outer.pop() ?? { dir, errexit });
    }
    script.seen[i] = walked(script, step, dir);
    const inner = (command: string, e: boolean): CdHarm | undefined =>
      dir === undefined || nested >= 3
        ? undefined
        : walk(
            command,
            {
              dir,
              vars: script.vars,
              errexit: e,
              outer: (target, relative) => madeBefore(script, i, target, relative),
            },
            env,
            isDir,
            nested + 1,
          );
    if (step.name === "cd" || step.name === "pushd") {
      const to = destination(script, step, dir);
      if (to === undefined) dir = undefined;
      else if (isDir(to) || made(script, i, to)) dir = to;
      else if (judged(steps, i)) {
        const { harm, exits } = follow({ ...script, start: dir ?? from.dir }, i, to, errexit);
        if (harm) return { cd: step.text, target: to, next: harm.text, start: dir ?? from.dir };
        if (exits && step.depth === 0) return undefined;
      }
    } else if (step.name === "popd") dir = undefined;
    else if (SHELLS.has(step.name)) {
      const c = step.words.findIndex(w => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value));
      if (c < 0) shellFed = true;
      else if (step.words[c + 1]) {
        const e = step.words.slice(1, c + 1).some(w => /^-[A-Za-z]*e/.test(w.value));
        const harm = inner(step.words[c + 1].value, e);
        if (harm) return harm;
      }
    } else {
      errexit = errexitAfter(step, errexit);
      assign(step.seg, plain, script.vars);
    }
  }
  if (shellFed && nested < 3)
    for (const body of bodies) {
      // The shell that runs the body may stand anywhere in the command: ask every step.
      const outer: Maker = (target, relative) =>
        madeBefore(script, steps.length, target, relative, body);
      const harm = walk(
        body,
        { dir: from.dir, vars: script.vars, errexit: false, outer },
        env,
        isDir,
        nested + 1,
      );
      if (harm) return harm;
    }
  return undefined;
}

/** The first `cd` of `command`, run from `cwd`, that fails and lets the command go on in the wrong directory. */
export function findCdHarm(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  isDir: (dir: string) => boolean = isDirectory,
): CdHarm | undefined {
  const vars: Variables = new Map();
  const home = env.HOME ?? env.USERPROFILE;
  if (home) vars.set("HOME", home);
  if (env.TMPDIR) vars.set("TMPDIR", env.TMPDIR.replace(/(?<=.)\/$/, ""));
  return walk(command, { dir: cwd, vars, errexit: false }, env, isDir, 0);
}

const NEXT_MAX = 80;

function reason(harm: CdHarm): string {
  const next = harm.next.length > NEXT_MAX ? `${harm.next.slice(0, NEXT_MAX)}…` : harm.next;
  return (
    `cd-chain gate: \`${harm.cd}\` will fail, there is no directory ${harm.target}, and \`${next}\` would ` +
    `then run in ${harm.start}: a relative path there names another tree's file. Use a directory that ` +
    "exists (an absolute path, `git -C <dir>`, or the tool's own directory option), create it first " +
    "(`mkdir -p <dir> && cd <dir> && …`), or stop the command when the `cd` fails (`cd <dir> || exit 1`)."
  );
}

const SWITCH =
  " The project's `cd_chain_gate` (`warn` / `off`) in .claude/workflows/settings.yaml changes this.";

/** `deny` (or a warning) for a Bash call with a failing `cd` it goes on after, undefined for every other call. */
export function decideCdChain(
  payload: CdChainPayload,
  env: NodeJS.ProcessEnv = process.env,
  isDir: (dir: string) => boolean = isDirectory,
): CdChainDecision | undefined {
  const command = payload.tool_name === "Bash" ? payload.tool_input?.command : undefined;
  if (typeof command !== "string") return undefined;
  const cwd = path.resolve(payload.cwd ?? process.cwd());
  const harm = findCdHarm(command, cwd, env, isDir);
  if (!harm) return undefined;
  const mode = projectCdChainGate(cwd);
  if (mode === "off") return undefined;
  if (mode === "warn") return { additionalContext: reason(harm) };
  return { permissionDecision: "deny", permissionDecisionReason: reason(harm) + SWITCH };
}
