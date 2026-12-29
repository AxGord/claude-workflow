// The guard of uncommitted work, a PreToolUse decision on a Bash call that runs git.
//
// 1. Loss (`discard`): a call that would throw away content standing nowhere else (`restore`, `checkout` of
//    paths, `reset --hard`, `checkout -f`, `switch -f`, `clean -f`, `stash drop|clear`) is refused with what
//    would go and how to save it. Content stands elsewhere when the index or HEAD or the tree it is restored
//    from holds it, a stash entry holds it, or the patch file the refusal names holds the whole diff.
// 2. Sweep (`foreign`): `add -A` / `add .`, `commit -a` and a commit of the index are refused when they would
//    take changes that were in the tree before the session; changes of unknown origin only get a warning. A
//    file added by its own path is the session's choice.
//
// The tree decides, not the words: a clean tree, a path with no change and a tree made after the session
// started pass in silence. A speed bump for a confused agent, not a sandbox: not caught are a git alias, a
// command built at run time, git started by a script, and a change made by an earlier call of the same command.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitCalls, type GitCall } from "./git-tree-command.js";
import { planOf, type Plan } from "./git-tree-options.js";
import {
  changes,
  fileKey,
  git,
  headOf,
  madeSince,
  modifiedAt,
  readRecord,
  recordAccepted,
  treeAt,
  type Change,
  type SessionRecord,
  type Tree,
} from "./git-tree-session.js";
import { canon, fold, resolveIn } from "./path-canon.js";
import { shellQuote } from "./pool-gate.js";
import { projectGitTreeGate, type GitTreeGateModes } from "./project-settings.js";

export interface GitTreePayload {
  readonly tool_name?: unknown;
  readonly tool_input?: Record<string, unknown>;
  readonly cwd?: string;
  readonly session_id?: unknown;
}

export interface GitTreeDecision {
  readonly permissionDecision?: "deny";
  readonly permissionDecisionReason?: string;
  readonly additionalContext?: string;
}

type Category = keyof GitTreeGateModes;

interface Finding {
  readonly category: Category;
  /** `deny` = what the gate would refuse; a mode of `warn` turns it into a warning. */
  readonly level: "deny" | "warn";
  readonly text: string;
}

const LIST_MAX = 15;
const DIFF_PATHS_MAX = 20;
const HASH_MAX = 2000;
const STASH_MAX = 50;
const JUNK = new Set([".DS_Store", "Thumbs.db"]);

/** One call being judged. */
interface Case {
  readonly call: GitCall;
  readonly tree: Tree;
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly record: SessionRecord;
  /** Files this command takes into the index by its own choice, if it passes. */
  readonly accepted: string[];
}

function run(c: Case, args: readonly string[], input?: string): string {
  return git(c.tree.root, [...c.call.globals, ...args], c.env, input) ?? "";
}

/** `git` in the directory the judged call starts in: its pathspecs are relative to it. */
function runThere(c: Case, args: readonly string[]): string {
  return git(c.dir, [...c.call.globals, ...args], c.env) ?? "";
}

const nul = (out: string): string[] => out.split("\0").filter(Boolean);

/** `root`, quoted for a command the reader can paste (`/` on every host: Git Bash takes it). */
const at = (tree: Tree): string => `git -C ${shellQuote(tree.root.replace(/\\/g, "/"))}`;

function listed(paths: readonly string[]): string {
  const shown = paths.slice(0, LIST_MAX).map(p => `  ${p}`);
  if (paths.length > LIST_MAX) shown.push(`  … and ${paths.length - LIST_MAX} more`);
  return shown.join("\n");
}

const quoted = (paths: readonly string[]): string => paths.map(shellQuote).join(" ");

/** The blob each `<rev>:<path>` names, in the order asked; undefined where there is none. */
function blobs(c: Case, specs: readonly string[]): (string | undefined)[] {
  if (specs.length === 0) return [];
  const out = run(c, ["cat-file", "--batch-check"], specs.join("\n") + "\n").split("\n");
  return specs.map((_, i) => /^([0-9a-f]{40,}) blob \d+$/.exec(out[i] ?? "")?.[1]);
}

/** The blob each file of the working tree would be stored as; undefined for a removed one or a directory. */
function worktreeBlobs(c: Case, paths: readonly string[]): (string | undefined)[] {
  const found = new Array<string | undefined>(paths.length);
  const plain: number[] = [];
  paths.forEach((p, i) => {
    const file = path.join(c.tree.root, p);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) plain.push(i);
    else if (stat?.isSymbolicLink())
      found[i] = run(c, ["hash-object", "--stdin"], fs.readlinkSync(file)).trim();
  });
  if (plain.length > 0) {
    const input = plain.map(i => paths[i]).join("\n") + "\n";
    const out = run(c, ["hash-object", "--stdin-paths"], input).split("\n");
    plain.forEach((i, k) => (found[i] = out[k]?.trim()));
  }
  return found;
}

/** Every revision a stash entry keeps files in: its working tree, its index and its untracked files. */
function revisionsOf(entry: string): string[] {
  return [entry, `${entry}^2`, `${entry}^3`];
}

function stashEntries(c: Case): string[] {
  return run(c, ["stash", "list", "--format=%H"]).split("\n").filter(Boolean);
}

/** For each path, every blob the revisions hold at it. */
function held(c: Case, revisions: readonly string[], paths: readonly string[]): Set<string>[] {
  const found = blobs(
    c,
    paths.flatMap(p => revisions.map(r => `${r}:${p}`)),
  );
  return paths.map((_, i) => {
    const part = found.slice(i * revisions.length, (i + 1) * revisions.length);
    return new Set(part.filter(b => b !== undefined));
  });
}

interface Loss {
  readonly path: string;
  /** The index holds a content of its own that would go: a patch of the working tree does not keep it. */
  readonly indexOnly: boolean;
}

/** Where a refusal asks a patch to be written: the name is the content's, so an old patch never passes for it. */
function patchFile(diff: string): string {
  const hash = createHash("sha256").update(diff).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `wf-git-save-${hash}.patch`);
}

function saved(diff: string): boolean {
  try {
    return fs.readFileSync(patchFile(diff), "utf8") === diff;
  } catch {
    return false;
  }
}

const SAVE_NOTE = "Run the save as its own call, then repeat the command.";

function judgeDiscard(c: Case, plan: Plan & { kind: "discard" }): string | undefined {
  if (c.call.stashed !== undefined) return undefined;
  const spec = plan.paths.length > 0 ? ["--", ...plan.paths] : [];
  const diffNames = (...args: string[]) =>
    nul(runThere(c, ["diff", "--name-only", "-z", "--no-renames", ...args, ...spec]));
  const tracked = new Set(diffNames());
  if (plan.index) for (const p of diffNames("--cached")) tracked.add(p);
  // A tree taken from another commit also writes over an untracked file of the same name.
  if (plan.source !== undefined) {
    const others = nul(
      runThere(c, ["ls-files", "-z", "--others", "--exclude-standard", "--full-name", ...spec]),
    );
    const there = blobs(
      c,
      others.map(p => `${plan.source}:${p}`),
    );
    others.forEach((p, i) => there[i] !== undefined && tracked.add(p));
  }
  const paths = [...tracked].sort();
  if (paths.length === 0) return undefined;

  const work = worktreeBlobs(c, paths);
  const index = blobs(
    c,
    paths.map(p => `:0:${p}`),
  );
  const revisions = [
    "HEAD",
    ...(plan.source === undefined ? [] : [plan.source]),
    ...stashEntries(c).slice(0, STASH_MAX).flatMap(revisionsOf),
  ];
  const safe = held(c, revisions, paths);
  const lost: Loss[] = [];
  paths.forEach((p, i) => {
    const staged = index[i];
    if (!plan.index && staged !== undefined) safe[i].add(staged);
    const w = work[i];
    const workLost = w !== undefined && !safe[i].has(w);
    const indexLost = plan.index && staged !== undefined && !safe[i].has(staged);
    if (workLost || indexLost) lost.push({ path: p, indexOnly: indexLost && staged !== w });
  });
  if (lost.length === 0) return undefined;

  const names = lost.map(l => l.path);
  const some = names.length <= DIFF_PATHS_MAX ? ["--", ...names] : [];
  const against = plan.index ? ["HEAD"] : [];
  const flags = ["--binary", "--no-ext-diff", "--no-textconv", "--no-color"];
  const diff = run(c, ["diff", ...flags, ...against, ...some]);
  const patchable = diff !== "" && !lost.some(l => l.indexOnly);
  if (patchable && saved(diff)) return undefined;

  const stat = run(c, ["diff", "--stat", ...against, ...some]).trimEnd();
  const tail = some.length > 0 ? ` -- ${quoted(names)}` : "";
  const git_ = at(c.tree);
  const patch = patchable
    ? `\nor as a patch: ${git_} diff ${[...flags, ...against].join(" ")} --output=${shellQuote(
        patchFile(diff).replace(/\\/g, "/"),
      )}${tail}`
    : "";
  return (
    `\`git ${c.call.sub}\` here would discard changes that stand nowhere else, in ${c.tree.root}:\n` +
    `${stat || listed(names)}\n` +
    `Look at them: ${[git_, "diff", ...against].join(" ")}${tail}\n` +
    `Save them: ${git_} stash store -m wf-save $(${git_} stash create)${patch}\n${SAVE_NOTE}`
  );
}

/** git's C quoting of a path with control characters, quotes or backslashes. */
function unquote(p: string): string {
  if (!p.startsWith('"')) return p;
  try {
    return JSON.parse(p) as string;
  } catch {
    return p.slice(1, -1);
  }
}

function judgeClean(c: Case, plan: Plan & { kind: "clean" }): string | undefined {
  if (c.call.stashed === "all") return undefined;
  const spec = plan.paths.length > 0 ? ["--", ...plan.paths] : [];
  const out = runThere(c, ["clean", "-n", ...plan.flags, ...spec]);
  const onlyIgnored = plan.flags.includes("-X");
  const ignored = onlyIgnored || plan.flags.includes("-x");
  const files = new Set<string>();
  for (const line of out.split("\n")) {
    const m = /^Would remove (.+?)\r?$/.exec(line);
    if (!m) continue;
    const entry = unquote(m[1]);
    if (!entry.endsWith("/")) {
      files.add(path.posix.join(c.tree.prefix, entry));
      continue;
    }
    const kind = onlyIgnored
      ? ["--ignored", "--exclude-standard"]
      : ignored
        ? []
        : ["--exclude-standard"];
    for (const f of nul(
      runThere(c, ["ls-files", "-z", "--others", "--full-name", ...kind, "--", entry]),
    ))
      files.add(f);
  }
  const candidates = [...files].filter(p => {
    const size = fs.lstatSync(path.join(c.tree.root, p), { throwIfNoEntry: false })?.size;
    return size !== undefined && size > 0 && !JUNK.has(path.posix.basename(p));
  });
  if (candidates.length === 0) return undefined;
  const probed = candidates.slice(0, HASH_MAX);
  const work = worktreeBlobs(c, probed);
  const revisions = ["HEAD", ":0", ...stashEntries(c).slice(0, STASH_MAX).flatMap(revisionsOf)];
  const safe = held(c, revisions, probed);
  const lost = [
    ...probed.filter((_, i) => work[i] !== undefined && !safe[i].has(work[i])),
    ...candidates.slice(HASH_MAX),
  ].sort();
  if (lost.length === 0) return undefined;
  const which = ignored ? "--all" : "--include-untracked";
  const tail = lost.length <= DIFF_PATHS_MAX ? ` -- ${quoted(lost)}` : "";
  const git_ = at(c.tree);
  return (
    `\`git clean\` here would delete ${lost.length} file(s) that stand nowhere else, in ${c.tree.root}:\n` +
    `${listed(lost)}\n` +
    `Look at them, then save and put them back: ${git_} stash push ${which} -m wf-save${tail} && ${git_} stash apply\n` +
    `(or move them out of the tree). ${SAVE_NOTE}`
  );
}

/** The files of a stash entry whose content would be nowhere once it is gone. */
function lostWith(c: Case, entry: string, kept: readonly string[]): string[] {
  const refs = run(c, ["for-each-ref", `--points-at=${entry}`, "--format=%(refname)"]);
  if (refs.split("\n").some(r => r !== "" && r !== "refs/stash")) return [];
  const paths = new Set<string>();
  const names = (...args: string[]) => nul(run(c, args));
  for (const side of [entry, `${entry}^2`])
    for (const p of names("diff", "--name-only", "-z", "--no-renames", `${entry}^1`, side))
      paths.add(p);
  if (run(c, ["rev-parse", "--verify", "--quiet", `${entry}^3`]) !== "")
    for (const p of names("ls-tree", "-r", "-z", "--name-only", "--full-tree", `${entry}^3`))
      paths.add(p);
  const list = [...paths].sort();
  const base = blobs(
    c,
    list.map(p => `${entry}^1:${p}`),
  );
  const own = held(c, revisionsOf(entry), list);
  const safe = held(c, ["HEAD", ":0", ...kept.flatMap(revisionsOf)], list);
  const work = worktreeBlobs(c, list);
  return list.filter((_, i) =>
    [...own[i]].some(b => b !== base[i] && !safe[i].has(b) && b !== work[i]),
  );
}

function judgeStash(c: Case, plan: Plan & { kind: "stash" }): string | undefined {
  const entries = stashEntries(c);
  const dropped = plan.entry === undefined ? entries : entries.slice(plan.entry, plan.entry + 1);
  const kept = entries.filter(e => !dropped.includes(e));
  const lost: { entry: string; name: string; files: string[] }[] = [];
  for (const entry of dropped.slice(0, STASH_MAX)) {
    const files = lostWith(c, entry, kept.slice(0, STASH_MAX));
    if (files.length > 0) lost.push({ entry, name: `stash@{${entries.indexOf(entry)}}`, files });
  }
  if (lost.length === 0) return undefined;
  const git_ = at(c.tree);
  const shown = lost.slice(0, 5).map(l => {
    const keep = `${git_} branch wf-saved/${l.entry.slice(0, 10)} ${l.entry.slice(0, 10)}`;
    return `${l.name}:\n${listed(l.files)}\n  look: ${git_} stash show -p --include-untracked ${l.entry.slice(0, 10)}\n  keep: ${keep}`;
  });
  if (lost.length > 5) shown.push(`… and ${lost.length - 5} more entries`);
  return (
    `\`git stash ${c.call.args[0]?.text}\` here would discard changes that stand nowhere else, in ${c.tree.root}:\n` +
    `${shown.join("\n")}\n${SAVE_NOTE}`
  );
}

/** The root-relative path a pathspec names when it names one file of `dirty`, else undefined. */
function named(c: Case, spec: string, dirty: readonly Change[]): string | undefined {
  const absolute = canon(resolveIn(c.dir, spec));
  const relative = path.relative(c.tree.root, absolute).replace(/\\/g, "/");
  return dirty.find(d => d.path === relative)?.path;
}

/** The changed files under `paths`, as git reads those pathspecs from the call's directory. */
function under(c: Case, paths: readonly string[], dirty: readonly Change[]): Change[] {
  const out = runThere(c, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--",
    ...paths,
  ]);
  const matched = new Set(nul(out).map(r => r.slice(3)));
  return dirty.filter(d => matched.has(d.path));
}

/** The files a call takes without naming them: what is swept, and the ones it names itself. */
function taken(
  c: Case,
  plan: Plan & { kind: "add" | "commit" },
  dirty: readonly Change[],
): { swept: string[]; chosen: string[] } {
  const chosen = plan.paths
    .map(p => named(c, p, dirty))
    .filter((p): p is string => p !== undefined);
  const sweeping = plan.paths.filter(p => named(c, p, dirty) === undefined);
  const matched = sweeping.length > 0 ? under(c, sweeping, dirty) : [];
  let swept: Change[];
  if (plan.kind === "add") {
    swept = plan.paths.length > 0 ? matched : [...dirty];
    // after a `git reset` of this command a staged change is an unstaged one
    const reset = c.call.unstagedBefore;
    swept = swept.filter(d => (d.untracked ? !plan.tracked : d.unstaged || (reset && d.staged)));
  } else {
    const index = c.call.unstagedBefore ? [] : dirty.filter(d => d.staged);
    if (plan.paths.length > 0)
      swept = [...matched.filter(d => !d.untracked), ...(plan.include ? index : [])];
    else swept = [...index, ...(plan.all ? dirty.filter(d => d.unstaged && !d.untracked) : [])];
  }
  const out = new Set(swept.map(d => d.path));
  for (const p of chosen) out.delete(p);
  return { swept: [...out].sort(), chosen };
}

/** Which of `paths` predate the session, and which nothing says the session changed. */
function origin(c: Case, paths: readonly string[]): { foreign: string[]; unknown: string[] } {
  const { record, tree } = c;
  const snapshot = record.snapshots.get(fold(tree.root));
  // What was committed since the snapshot is not the change it saw.
  const committed = new Set(
    snapshot && snapshot.head !== "" && snapshot.head !== headOf(tree, c.env)
      ? nul(run(c, ["diff", "--name-only", "-z", "--no-renames", snapshot.head, "HEAD"]))
      : [],
  );
  const foreign: string[] = [];
  const unknown: string[] = [];
  for (const p of paths) {
    const key = fileKey(tree.root, p);
    // Taken by the session before, or by an earlier call of this command.
    if (record.accepted.has(key) || c.accepted.includes(key)) continue;
    const file = path.join(tree.root, p);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    // A rename keeps the modification time and moves the change time: old only when both are.
    const old =
      record.start !== undefined &&
      stat !== undefined &&
      Math.max(modifiedAt(file)!, stat.ctimeMs) < record.start;
    if (old || (snapshot?.paths.has(p) && !committed.has(p))) foreign.push(p);
    else if (!record.edited.has(key)) unknown.push(p);
  }
  return { foreign, unknown };
}

function judgeSweep(c: Case, plan: Plan & { kind: "add" | "commit" }): Finding[] {
  const dirty = changes(c.tree, c.env);
  if (dirty.length === 0) return [];
  const { swept, chosen } = taken(c, plan, dirty);
  const { foreign, unknown } = origin(c, swept);
  c.accepted.push(...[...chosen, ...swept].map(p => fileKey(c.tree.root, p)));
  const git_ = at(c.tree);
  const words = `git ${c.call.sub}${plan.kind === "commit" && plan.all ? " -a" : ""}`;
  if (foreign.length > 0) {
    const out =
      plan.kind === "commit"
        ? `Unstage what is not yours (\`${git_} restore --staged -- <paths>\` keeps the files as they are), or add by name a file you mean to commit (\`${git_} add <path>\`), then commit.`
        : `Add your files by name: \`${git_} add <path> …\` (a listed file you mean to take, by name too).`;
    return [
      {
        category: "foreign",
        level: "deny",
        text: `\`${words}\` here would take changes this session did not make (they were there before it), in ${c.tree.root}:\n${listed(foreign)}\n${out}`,
      },
    ];
  }
  if (unknown.length === 0) return [];
  const why =
    c.record.start === undefined
      ? "the session's start was not recorded"
      : "no Edit or Write of this session touched them: a command of it or someone else changed them";
  return [
    {
      category: "foreign",
      level: "warn",
      text: `cannot tell whether these changes taken by \`${words}\` are this session's (${why}), in ${c.tree.root}:\n${listed(unknown)}\nCheck them; add by name what is yours.`,
    },
  ];
}

/**
 * A target only the run can tell, in a known tree: a warning at most, and only when the tree holds something the
 * call could sweep up or throw away.
 */
function judgeUnknown(c: Case, category: Category): Finding[] {
  const warning = unreadable(c.call, category, "the target");
  if (category === "foreign") {
    const dirty = changes(c.tree, c.env).map(d => d.path);
    const { foreign, unknown } = origin(c, dirty);
    const paths = [...foreign, ...unknown].sort();
    if (paths.length === 0) return [];
    const text = `${warning.text}\nNot this session's as far as can be told, in ${c.tree.root}:\n${listed(paths)}`;
    return [{ ...warning, text }];
  }
  const possible =
    c.call.sub === "stash"
      ? stashEntries(c).length > 0
      : // a lone word that names no commit is a path, restored from the index
        judgeDiscard(c, { kind: "discard", paths: [], index: false }) !== undefined;
  return possible ? [warning] : [];
}

function judge(c: Case, plan: Plan): Finding[] {
  const lose = (text: string | undefined): Finding[] =>
    text === undefined ? [] : [{ category: "discard", level: "deny", text }];
  switch (plan.kind) {
    case "discard":
      return lose(judgeDiscard(c, plan));
    case "clean":
      return lose(judgeClean(c, plan));
    case "stash":
      return lose(judgeStash(c, plan));
    case "add":
    case "commit":
      return judgeSweep(c, plan);
    case "unknown":
      return judgeUnknown(c, plan.category);
  }
}

function unreadable(call: GitCall, category: Category, what: string): Finding {
  return {
    category,
    level: "warn",
    text: `cannot tell ${what} of \`git ${call.sub}\`: check that it loses no uncommitted work and takes no change of someone else's.`,
  };
}

/** A settings file that cannot be read keeps the defaults. */
function modes(root: string): GitTreeGateModes {
  try {
    return projectGitTreeGate(root);
  } catch {
    return { discard: "deny", foreign: "deny" };
  }
}

const LEAD = "git-tree-gate: ";

/**
 * `deny` for a Bash call that would lose uncommitted work or take changes the session did not make, a warning
 * in `additionalContext` where that cannot be told, undefined for every other call. `git_tree_gate` in the
 * project settings turns either half to `warn` or `off`.
 */
export function decideGitTree(
  payload: GitTreePayload,
  env: NodeJS.ProcessEnv = process.env,
): GitTreeDecision | undefined {
  const command = payload.tool_name === "Bash" ? payload.tool_input?.command : undefined;
  if (typeof command !== "string") return undefined;
  const cwd = path.resolve(payload.cwd ?? process.cwd());
  const session = typeof payload.session_id === "string" ? payload.session_id : undefined;
  let record: SessionRecord | undefined;
  const findings: Finding[] = [];
  const accepted: string[] = [];
  for (const call of gitCalls(command, cwd, env)) {
    const isCommit = (word: string): boolean =>
      call.dir !== undefined &&
      git(
        call.dir,
        [...call.globals, "rev-parse", "--verify", "--quiet", `${word}^{commit}`],
        env,
      ) !== undefined;
    const plan = planOf(call, isCommit);
    if (!plan) continue;
    const category: Category =
      plan.kind === "unknown"
        ? plan.category
        : plan.kind === "add" || plan.kind === "commit"
          ? "foreign"
          : "discard";
    // An index of the command's own holds nothing of the person's.
    if (category === "foreign" && call.privateIndex) continue;
    if (call.dir === undefined) {
      // most likely the repository the command has just made
      if (!call.madeRepository && modes(cwd)[category] !== "off")
        findings.push(unreadable(call, category, "which tree is the target"));
      continue;
    }
    const tree = treeAt(call.dir, env, call.globals);
    if (!tree) continue;
    record ??= readRecord(env, session);
    if (record.start !== undefined && madeSince(tree, record.start)) continue;
    const mode = modes(tree.root)[category];
    if (mode === "off") continue;
    const found = judge({ call, tree, dir: call.dir, env, record, accepted }, plan);
    findings.push(...found.map(f => (mode === "warn" ? { ...f, level: "warn" as const } : f)));
  }
  const denied = findings.filter(f => f.level === "deny");
  if (denied.length > 0)
    return {
      permissionDecision: "deny",
      permissionDecisionReason: LEAD + denied.map(f => f.text).join("\n\n"),
    };
  if (session) recordAccepted(env, session, accepted);
  if (findings.length === 0) return undefined;
  return { additionalContext: LEAD + findings.map(f => f.text).join("\n\n") };
}
