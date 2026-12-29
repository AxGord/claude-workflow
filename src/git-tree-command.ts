// The git calls of a Bash command: which directory each runs in, its subcommand and its arguments. The command
// is read by the splitter of the other gates (`splitSegments`, `stripHeredocs`) and the variable and redirect
// reading of the sed gate; nothing here parses a shell text of its own.
import { resolveIn } from "./path-canon.js";
import { basename, commandOf, splitSegments, type Word } from "./pool-gate.js";
import { assign, read, redirectsOf, type Variables } from "./sed-gate.js";
import { cdDestination, programAt } from "./shell-walk.js";
import { stripHeredocs } from "./trust-write-gate.js";

export interface GitArg {
  readonly text: string;
  /** False when an expansion only the run can tell is part of it. */
  readonly known: boolean;
}

export interface GitCall {
  /** The directory git starts in (`cd`, `-C` followed); undefined when only the run can tell. */
  readonly dir: string | undefined;
  /** Global options that choose the repository (`--git-dir`, `--work-tree`). */
  readonly globals: readonly string[];
  readonly sub: string;
  readonly args: readonly GitArg[];
  /** An earlier call of the same command saved the tracked changes (`git stash`), and the untracked ones too. */
  readonly stashed: "tracked" | "all" | undefined;
  /** An earlier call of the same command empties the index (`git reset` with no paths). */
  readonly unstagedBefore: boolean;
  /** The command makes a repository first (`git init`, `git clone`). */
  readonly madeRepository: boolean;
  /** The command names an index of its own (`GIT_INDEX_FILE`): the tree's index is not the one written. */
  readonly privateIndex: boolean;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Global options of git that take the next word. */
const GLOBAL_VALUE = new Set([
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
]);

interface Walk {
  readonly command: string;
  readonly vars: Variables;
  readonly calls: GitCall[];
  dir: string | undefined;
  stashed: GitCall["stashed"];
  unstaged: boolean;
  made: boolean;
  privateIndex: boolean;
}

const INDEX = "GIT_INDEX_FILE";

/** The `git` call of `words` (the first word is git), or nothing when it names no subcommand. */
function gitCall(
  words: readonly Word[],
  fed: boolean,
  ownIndex: boolean,
  walk: Walk,
): GitCall | undefined {
  const word = (w: Word): GitArg => {
    const r = read(w, walk.command, walk.vars);
    return { text: r.text, known: r.known };
  };
  let dir = walk.dir;
  const globals: string[] = [];
  let k = 1;
  for (; k < words.length && words[k].value.startsWith("-"); k++) {
    const option = words[k].value;
    if (option === "-C") {
      const to = k + 1 < words.length ? word(words[++k]) : undefined;
      dir = to?.known && dir !== undefined ? resolveIn(dir, to.text) : undefined;
    } else if (GLOBAL_VALUE.has(option)) {
      const value = k + 1 < words.length ? word(words[++k]).text : "";
      if (option === "--git-dir" || option === "--work-tree") globals.push(`${option}=${value}`);
    } else if (/^--(git-dir|work-tree)=/.test(option)) globals.push(word(words[k]).text);
  }
  if (k >= words.length) return undefined;
  const args = words.slice(k + 1).map(word);
  if (fed) args.push({ text: ".", known: false });
  return {
    dir,
    globals,
    sub: words[k].value,
    args,
    stashed: walk.stashed,
    unstagedBefore: walk.unstaged,
    madeRepository: walk.made,
    privateIndex: ownIndex || walk.privateIndex,
  };
}

/** What a call leaves behind for the later calls of the same command. */
function follow(call: GitCall, walk: Walk): void {
  const flags = call.args.map(a => a.text);
  if (call.sub === "stash") {
    const words = flags.filter(
      (f, i) => !f.startsWith("-") && !["-m", "--message"].includes(flags[i - 1]),
    );
    // `save` takes a message; a path named to `push` saves that path alone.
    const saves =
      words.length === 0 || words[0] === "save" || (words[0] === "push" && words.length === 1);
    if (saves && !flags.includes("--staged")) {
      const all = flags.some(f => ["-u", "--include-untracked", "-a", "--all"].includes(f));
      walk.stashed = all ? "all" : (walk.stashed ?? "tracked");
    }
  }
  if (call.sub === "reset" && flags.every(f => f === "-q" || f === "HEAD")) walk.unstaged = true;
  if (call.sub === "init" || call.sub === "clone") walk.made = true;
}

/** `export GIT_INDEX_FILE=…` or a bare assignment sets it for what follows; `unset` takes it back. */
function followIndex(words: readonly Word[], walk: Walk): void {
  const first = words[0]?.value;
  if (first === "unset") {
    if (words.some(w => w.value === INDEX)) walk.privateIndex = false;
  } else if (first === undefined || first === "export" || first.includes("=")) {
    if (words.some(w => w.value.startsWith(`${INDEX}=`))) walk.privateIndex = true;
  }
}

function directory(words: readonly Word[], walk: Walk): void {
  const name = words[0].value;
  if (name === "popd") {
    walk.dir = undefined;
    return;
  }
  walk.dir = cdDestination(words, walk.command, walk.vars, walk.dir);
}

function walkCommand(command: string, walk: Walk, depth: number): void {
  const { plain, bodies } = stripHeredocs(command);
  const inner: Walk = { ...walk, command: plain };
  let shellFed = false;
  for (const seg of splitSegments(plain) ?? []) {
    const { args } = redirectsOf(seg, plain);
    const { words, env } = commandOf({ words: args, op: seg.op });
    const { at, fed } = programAt(words);
    const rest = words.slice(at);
    const name = rest.length > 0 ? basename(rest[0].value).replace(/\.exe$/i, "") : "";
    if (name === "cd" || name === "pushd" || name === "popd") directory(rest, inner);
    else if (name === "git") {
      const own = env.has(INDEX) || words.slice(0, at).some(w => w.value.startsWith(`${INDEX}=`));
      const call = gitCall(rest, fed, own, inner);
      if (call) {
        inner.calls.push(call);
        follow(call, inner);
      }
    } else if (SHELLS.has(name) && depth < 3) {
      const c = rest.findIndex(w => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value));
      if (c < 0) shellFed = true;
      else if (rest[c + 1]) walkCommand(rest[c + 1].value, { ...inner }, depth + 1);
    } else {
      // the segment as written: a bare assignment has no command words left
      followIndex(words.length === 0 ? args : words, inner);
      assign(seg, plain, inner.vars);
    }
  }
  if (shellFed && depth < 3) for (const body of bodies) walkCommand(body, { ...inner }, depth + 1);
}

/** Every git call of `command`, run from `cwd`, in the order the shell meets them. */
export function gitCalls(command: string, cwd: string, env: NodeJS.ProcessEnv): GitCall[] {
  const vars: Variables = new Map();
  const home = env.HOME ?? env.USERPROFILE;
  if (home) vars.set("HOME", home);
  const calls: GitCall[] = [];
  const walk: Walk = {
    command,
    vars,
    calls,
    dir: cwd,
    stashed: undefined,
    unstaged: false,
    made: false,
    privateIndex: false,
  };
  walkCommand(command, walk, 0);
  return calls;
}
