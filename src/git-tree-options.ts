// What each git call of a command asks of a tree, read from its arguments alone: which files it would throw
// away, delete, or take into the index. Whether that loses anything is the gate's question (`git-tree-gate.ts`).
import type { GitArg, GitCall } from "./git-tree-command.js";

export type Plan =
  /** Overwrites tracked files: `restore`, `checkout`, `switch -f`, `reset --hard`. */
  | {
      readonly kind: "discard";
      /** Empty = the whole tree. */
      readonly paths: readonly string[];
      /** The tree the files are taken from; undefined = the index. */
      readonly source?: string;
      /** The index is overwritten too. */
      readonly index: boolean;
    }
  | {
      readonly kind: "clean";
      /** The flags that choose the files (`-d`, `-x`, `-X`, `-e <pattern>`). */
      readonly flags: readonly string[];
      readonly paths: readonly string[];
    }
  /** `stash drop` / `stash clear`; `entry` undefined = all of them. */
  | { readonly kind: "stash"; readonly entry?: number }
  | {
      readonly kind: "add";
      /** `-u`: tracked files only. */
      readonly tracked: boolean;
      readonly paths: readonly string[];
    }
  | {
      readonly kind: "commit";
      readonly all: boolean;
      /** `--include`: the index is committed beside the paths. */
      readonly include: boolean;
      readonly paths: readonly string[];
    }
  /** The words name something only the run can tell. */
  | { readonly kind: "unknown"; readonly category: "discard" | "foreign" };

interface Spec {
  /** Long options that take the next word. */
  readonly long?: readonly string[];
  /** Short options that take the rest of their word, or the next one. */
  readonly short?: string;
  /** Short options that take only the rest of their word. */
  readonly glued?: string;
}

interface Options {
  readonly flags: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, string>;
  readonly operands: readonly GitArg[];
  /** The words after `--`; undefined when there is no `--`. */
  readonly rest?: readonly GitArg[];
}

function options(args: readonly GitArg[], spec: Spec = {}): Options {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const operands: GitArg[] = [];
  let rest: GitArg[] | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].text;
    if (rest) rest.push(args[i]);
    else if (a === "--") rest = [];
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      flags.add(name);
      if (eq >= 0) values.set(name, a.slice(eq + 1));
      else if (spec.long?.includes(name)) values.set(name, args[++i]?.text ?? "");
    } else if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const flag = `-${a[k]}`;
        flags.add(flag);
        const takes = spec.short?.includes(a[k]);
        if (!takes && !spec.glued?.includes(a[k])) continue;
        if (k < a.length - 1) values.set(flag, a.slice(k + 1));
        else if (takes) values.set(flag, args[++i]?.text ?? "");
        break;
      }
    } else operands.push(args[i]);
  }
  return { flags, values, operands, ...(rest ? { rest } : {}) };
}

const has = (o: Options, ...names: string[]): boolean => names.some(n => o.flags.has(n));
const texts = (list: readonly GitArg[]): string[] => list.map(a => a.text);

/** The pathspecs of a discard: a list only the run can tell stands for the whole tree. */
function pathspecs(list: readonly GitArg[], o: Options): string[] {
  if (o.flags.has("--pathspec-from-file") || list.some(a => !a.known)) return [];
  return texts(list);
}

function discard(paths: readonly string[], index: boolean, source?: string): Plan {
  return { kind: "discard", paths, index, ...(source === undefined ? {} : { source }) };
}

function restore(call: GitCall): Plan | undefined {
  const o = options(call.args, {
    long: ["--source", "--pathspec-from-file", "--unified", "--inter-hunk-context", "--conflict"],
    short: "sU",
  });
  const staged = has(o, "--staged", "-S");
  // The working tree is not written: only the index changes.
  if (staged && !has(o, "--worktree", "-W")) return undefined;
  const list = [...o.operands, ...(o.rest ?? [])];
  if (list.length === 0 && !has(o, "-p", "--patch", "--pathspec-from-file")) return undefined;
  const source = o.values.get("-s") ?? o.values.get("--source") ?? (staged ? "HEAD" : undefined);
  return discard(pathspecs(list, o), staged, source);
}

/** `isCommit` tells a branch or commit from a path, as git itself does for `checkout <word>`. */
function checkout(call: GitCall, isCommit: (word: string) => boolean): Plan | undefined {
  const o = options(call.args, {
    long: ["--orphan", "--pathspec-from-file", "--conflict", "--unified"],
    short: "bBU",
  });
  const force = has(o, "-f", "--force");
  const patch = has(o, "-p", "--patch");
  const first = o.operands[0];
  const whole = (source: string): Plan => discard([], true, source);
  if (has(o, "-b", "-B", "--orphan")) return force ? whole(first?.text ?? "HEAD") : undefined;
  if (o.rest && o.rest.length > 0)
    return discard(pathspecs(o.rest, o), first !== undefined, first?.text);
  if (o.flags.has("--pathspec-from-file")) return discard([], first !== undefined, first?.text);
  if (!first) return force ? whole("HEAD") : patch ? discard([], false) : undefined;
  if (first.text === "-") return force ? whole("@{-1}") : undefined;
  if (first.known && isCommit(first.text)) {
    const paths = o.operands.slice(1);
    if (paths.length > 0) return discard(pathspecs(paths, o), true, first.text);
    return force ? whole(first.text) : patch ? discard([], true, first.text) : undefined;
  }
  // A lone word only the run can tell is a branch as often as a path.
  if (o.operands.length === 1 && !first.known && !o.rest)
    return { kind: "unknown", category: "discard" };
  return discard(pathspecs(o.operands, o), false);
}

function switchBranch(call: GitCall): Plan | undefined {
  const o = options(call.args, { long: ["--orphan", "--conflict"], short: "cC" });
  if (!has(o, "-f", "--force", "--discard-changes")) return undefined;
  return discard([], true, o.operands[0]?.text ?? "HEAD");
}

function reset(call: GitCall): Plan | undefined {
  const o = options(call.args, { long: ["--pathspec-from-file"] });
  if (!o.flags.has("--hard")) return undefined;
  const to = o.operands[0];
  return discard([], true, to?.known ? to.text : "HEAD");
}

function clean(call: GitCall): Plan | undefined {
  const o = options(call.args, { long: ["--exclude"], short: "e" });
  if (has(o, "-n", "--dry-run")) return undefined;
  if (!has(o, "-f", "--force", "-i", "--interactive")) return undefined;
  const flags = ["-d", "-x", "-X"].filter(f => o.flags.has(f));
  const exclude = o.values.get("-e") ?? o.values.get("--exclude");
  if (exclude !== undefined) flags.push("-e", exclude);
  return { kind: "clean", flags, paths: pathspecs([...o.operands, ...(o.rest ?? [])], o) };
}

function stash(call: GitCall): Plan | undefined {
  const verb = call.args[0]?.text;
  if (verb === "clear") return { kind: "stash" };
  if (verb !== "drop") return undefined;
  const entry = call.args.slice(1).find(a => !a.text.startsWith("-"));
  if (!entry) return { kind: "stash", entry: 0 };
  const m = /^(?:(?:refs\/)?stash@\{(\d+)\}|(\d+))$/.exec(entry.text);
  return m && entry.known
    ? { kind: "stash", entry: Number(m[1] ?? m[2]) }
    : { kind: "unknown", category: "discard" };
}

function add(call: GitCall): Plan | undefined {
  const o = options(call.args, { long: ["--pathspec-from-file", "--chmod"] });
  if (has(o, "-n", "--dry-run", "-p", "--patch", "-i", "--interactive", "-e", "--edit"))
    return undefined;
  // `-N` records only the intent: the content is not taken.
  if (has(o, "-N", "--intent-to-add")) return undefined;
  const list = [...o.operands, ...(o.rest ?? [])];
  if (o.flags.has("--pathspec-from-file") || list.some(a => !a.known))
    return { kind: "unknown", category: "foreign" };
  const update = has(o, "-u", "--update");
  const all = has(o, "-A", "--all", "--no-ignore-removal");
  if (list.length === 0 && !update && !all) return undefined;
  return { kind: "add", tracked: update && !all, paths: texts(list) };
}

function commit(call: GitCall): Plan | undefined {
  const o = options(call.args, {
    long: [
      "--message",
      "--file",
      "--author",
      "--date",
      "--reuse-message",
      "--reedit-message",
      "--fixup",
      "--squash",
      "--template",
      "--trailer",
      "--cleanup",
      "--pathspec-from-file",
    ],
    short: "mFCct",
    glued: "Su",
  });
  if (has(o, "--dry-run")) return undefined;
  const list = [...o.operands, ...(o.rest ?? [])];
  if (o.flags.has("--pathspec-from-file") || list.some(a => !a.known))
    return { kind: "unknown", category: "foreign" };
  return {
    kind: "commit",
    all: has(o, "-a", "--all"),
    include: has(o, "-i", "--include"),
    paths: texts(list),
  };
}

/** What `call` asks of the tree, undefined when it can neither lose nor sweep anything. */
export function planOf(call: GitCall, isCommit: (word: string) => boolean): Plan | undefined {
  switch (call.sub) {
    case "restore":
      return restore(call);
    case "checkout":
      return checkout(call, isCommit);
    case "switch":
      return switchBranch(call);
    case "reset":
      return reset(call);
    case "clean":
      return clean(call);
    case "stash":
      return stash(call);
    case "add":
    case "stage":
      return add(call);
    case "commit":
      return commit(call);
    default:
      return undefined;
  }
}
