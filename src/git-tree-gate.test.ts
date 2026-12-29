// ENG-GIT-FOREIGN-CHANGES-GATE: a git call that would lose uncommitted work, or take changes the session did not
// make, is refused; the tree decides, so the same words on a clean tree pass in silence.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitCalls } from "./git-tree-command.js";
import { decideGitTree } from "./git-tree-gate.js";
import { recordEdit, recordStart } from "./git-tree-session.js";
import { copyHook } from "./test-helpers.js";

/** A path as a shell command of any OS spells it. */
const shellPath = (p: string): string => p.replace(/\\/g, "/");

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-git-tree-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const env: NodeJS.ProcessEnv = { ...process.env, STATE_DIR: path.join(scratch, "state") };
const identity = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const gitEnv = { ...env, ...identity };

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

function put(root: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

let serial = 0;
/** A repository with `a.txt` and `dir/b.txt` committed. */
function repo(): string {
  const root = path.join(scratch, `repo${++serial}`);
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  put(root, "a.txt", "a\n");
  put(root, "dir/b.txt", "b\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
}

/** File times are coarser than a fast test: what is written before and after this stands apart. */
const tick = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);

/** A session that starts now, in `cwd`: what is dirty in it predates the session. */
function start(cwd: string): string {
  const session = `s${++serial}`;
  tick();
  recordStart(env, session, cwd);
  tick();
  return session;
}

const bash = (command: string, cwd: string, session?: string) =>
  decideGitTree(
    {
      tool_name: "Bash",
      tool_input: { command },
      cwd,
      ...(session ? { session_id: session } : {}),
    },
    env,
  );
const verdict = (command: string, cwd: string, session?: string): string => {
  const d = bash(command, cwd, session);
  return d?.permissionDecision ?? (d?.additionalContext ? "warn" : "pass");
};
const reason = (command: string, cwd: string, session?: string): string =>
  bash(command, cwd, session)?.permissionDecisionReason ?? "";

/** A repository with an unstaged edit, a staged edit and an untracked file. */
function dirty(): string {
  const root = repo();
  put(root, "a.txt", "a changed\n");
  put(root, "dir/b.txt", "b staged\n");
  git(root, "add", "dir/b.txt");
  put(root, "new.txt", "new\n");
  return root;
}

describe("reading the git calls of a command", () => {
  const calls = (command: string) =>
    gitCalls(command, "/base", { HOME: "/home/me" }).map(c => [
      c.dir,
      c.sub,
      ...c.args.map(a => a.text),
    ]);
  const at = (p: string) => path.resolve("/base", p);

  it.each([
    ["git -C sub reset --hard", [[at("sub"), "reset", "--hard"]]],
    // two letters: Git Bash reads a one-letter directory as a drive
    ["git -C /srv -c core.x=1 status", [[path.resolve("/srv"), "status"]]],
    ["cd sub && git restore .", [[at("sub"), "restore", "."]]],
    ["env A=1 git clean -f", [["/base", "clean", "-f"]]],
    ["rtk git stash drop", [["/base", "stash", "drop"]]],
    ["rtk proxy git add -A", [["/base", "add", "-A"]]],
    [
      "git status && git add .",
      [
        ["/base", "status"],
        ["/base", "add", "."],
      ],
    ],
    ["D=sub; cd $D; git add .", [[at("sub"), "add", "."]]],
    ["bash -c 'cd sub && git reset --hard'", [[at("sub"), "reset", "--hard"]]],
    ["timeout 5 git checkout -- a.txt 2>&1 | cat", [["/base", "checkout", "--", "a.txt"]]],
  ])("%s", (command, expected) => {
    expect(calls(command)).toEqual(expected);
  });

  it("does not know the tree after a `cd` only the run can tell", () => {
    expect(calls('cd "$X" && git reset --hard')).toEqual([[undefined, "reset", "--hard"]]);
  });

  it("reads no call from a command that only mentions git", () => {
    expect(calls("echo 'git reset --hard'; grep git x")).toEqual([]);
  });
});

const DESTRUCTIVE = [
  "git restore .",
  "git restore a.txt",
  "git checkout .",
  "git checkout -- a.txt",
  "git checkout HEAD -- a.txt",
  "git checkout HEAD a.txt",
  "git reset --hard",
  "git reset --hard HEAD",
  "git checkout -f",
  "git checkout -f main",
  "git switch -f main",
  "git restore --source=HEAD --staged --worktree .",
];

describe("loss: a clean tree and a path with no change pass in silence", () => {
  it.each([...DESTRUCTIVE, "git clean -fdx", "git stash drop", "git stash clear", "git add -A"])(
    "%s",
    command => {
      expect(bash(command, repo())).toBeUndefined();
    },
  );

  it("passes a restore of a path with no change in a dirty tree", () => {
    const root = dirty();
    expect(bash("git restore dir/b.txt", root)).toBeUndefined();
    expect(bash("git checkout -- dir", root)).toBeUndefined();
  });

  it.each([
    "git checkout main",
    "git checkout -b other",
    "git switch -c other",
    "git restore --staged .",
    "git reset HEAD a.txt",
    "git reset --soft HEAD",
    "git clean -n",
    "git stash",
    "git stash pop",
    "git log --oneline",
  ])("passes what keeps the files: %s", command => {
    expect(verdict(command, dirty())).toBe("pass");
  });
});

describe("loss: content that stands nowhere else is refused", () => {
  it.each(DESTRUCTIVE)("%s", command => {
    expect(verdict(command, dirty())).toBe("deny");
  });

  it("names the files, shows the stat and says how to save them", () => {
    const root = dirty();
    const text = reason("git restore .", root);
    expect(text).toContain("a.txt");
    expect(text).toContain("1 file changed");
    expect(text).not.toContain("dir/b.txt");
    expect(text).toContain("stash store -m wf-save $(git -C ");
    expect(text).toContain("--output=");
  });

  it.each([
    "git -C ROOT restore .",
    "cd ROOT && git restore .",
    "env LC_ALL=C git -C ROOT checkout .",
    "rtk git -C ROOT restore a.txt",
    "rtk proxy git -C ROOT reset --hard",
    "git -C ROOT status && git -C ROOT checkout -- a.txt",
  ])("reads the target of %s", command => {
    const root = dirty();
    expect(verdict(command.replaceAll("ROOT", shellPath(root)), scratch)).toBe("deny");
  });

  it("refuses a staged change under `reset --hard`, which the index alone holds", () => {
    const root = repo();
    put(root, "a.txt", "staged\n");
    git(root, "add", "a.txt");
    expect(verdict("git reset --hard", root)).toBe("deny");
    expect(verdict("git restore a.txt", root)).toBe("pass");
  });

  it("refuses an untracked file a commit would write over", () => {
    const root = repo();
    put(root, "later.txt", "one\n");
    git(root, "add", "later.txt");
    git(root, "commit", "-qm", "later");
    git(root, "rm", "-q", "--cached", "later.txt");
    git(root, "commit", "-qm", "gone");
    put(root, "later.txt", "mine\n");
    expect(verdict("git reset --hard HEAD~1", root)).toBe("deny");
  });

  it("passes once a stash entry holds the changes, and refuses the next edit", () => {
    const root = dirty();
    git(root, "stash", "store", "-m", "wf-save", git(root, "stash", "create").trim());
    expect(bash("git reset --hard", root)).toBeUndefined();
    expect(bash("git checkout .", root)).toBeUndefined();
    put(root, "a.txt", "a changed again\n");
    expect(verdict("git checkout .", root)).toBe("deny");
  });

  it("passes once the patch the refusal names is written, by the command it names", () => {
    const root = repo();
    // content of its own: a patch is named by what it holds, and another test must not find this one
    put(root, "a.txt", "kept in a patch\n");
    const line = /or as a patch: (.*)$/m.exec(reason("git restore a.txt", root))?.[1];
    expect(line).toBeDefined();
    expect(spawnSync("sh", ["-c", line!], { env: gitEnv }).status).toBe(0);
    expect(bash("git restore a.txt", root)).toBeUndefined();
    put(root, "a.txt", "kept in a patch, then edited\n");
    expect(verdict("git restore a.txt", root)).toBe("deny");
  });

  it("takes an earlier `git stash` of the same command as the save", () => {
    expect(verdict("git stash && git checkout .", dirty())).toBe("pass");
    expect(verdict("git stash push -m wip && git checkout .", dirty())).toBe("pass");
    expect(verdict("git stash push dir && git checkout .", dirty())).toBe("deny");
    expect(verdict("git stash && git clean -f", dirty())).toBe("deny");
    expect(verdict("git stash -u && git clean -f", dirty())).toBe("pass");
  });

  it("judges a path only the run can tell by the whole tree", () => {
    expect(verdict('for f in a.txt; do git checkout -- "$f"; done', dirty())).toBe("deny");
    expect(verdict('for f in a.txt; do git checkout -- "$f"; done', repo())).toBe("pass");
  });

  it("warns when the tree itself cannot be told", () => {
    expect(verdict('cd "$SOMEWHERE" && git reset --hard', dirty())).toBe("warn");
  });

  it("says nothing of an unknown tree in a command that makes its repository", () => {
    const made = 'cd "$T" && git init -q && git add -A && git reset --hard';
    expect(verdict(made, dirty())).toBe("pass");
    // a repository made elsewhere does not excuse the tree the command names
    expect(verdict("git init -q /nowhere && git reset --hard", dirty())).toBe("deny");
  });
});

describe("loss: clean", () => {
  it("refuses to delete untracked files, and passes after the save the refusal names", () => {
    const root = dirty();
    put(root, "extra/deep.txt", "deep\n");
    const text = reason("git clean -fd", root);
    expect(text).toContain("new.txt");
    expect(text).toContain("extra/deep.txt");
    const line = /save and put them back: (.*)$/m.exec(text)?.[1];
    expect(line).toContain("--include-untracked");
    expect(spawnSync("sh", ["-c", line!], { env: gitEnv }).status).toBe(0);
    expect(fs.readFileSync(path.join(root, "new.txt"), "utf8")).toContain("new");
    expect(bash("git clean -fd", root)).toBeUndefined();
  });

  it("looks only at what the flags and paths choose", () => {
    const root = repo();
    put(root, ".gitignore", "*.log\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", "ignore");
    put(root, "x.log", "log\n");
    put(root, "extra/deep.txt", "deep\n");
    expect(verdict("git clean -f", root)).toBe("pass");
    expect(verdict("git clean -fd", root)).toBe("deny");
    expect(verdict("git clean -fd -- dir", root)).toBe("pass");
    expect(verdict("git clean -fX", root)).toBe("deny");
    expect(verdict("git clean -f -x", root)).toBe("deny");
    expect(verdict("git clean -fd -e extra", root)).toBe("pass");
    // paths are read from the call's directory and named from the root
    expect(reason("git -C dir clean -fdx ..", root)).toContain("  extra/deep.txt");
  });

  it("passes an empty untracked file", () => {
    const root = repo();
    put(root, "empty", "");
    expect(verdict("git clean -f", root)).toBe("pass");
  });
});

describe("loss: stash drop and clear", () => {
  function stashed(): string {
    const root = repo();
    put(root, "a.txt", "stashed\n");
    git(root, "stash", "push", "-q");
    return root;
  }

  it.each(["git stash drop", "git stash drop stash@{0}", "git stash drop 0", "git stash clear"])(
    "refuses %s of an entry nothing else holds",
    command => {
      expect(reason(command, stashed())).toContain("a.txt");
    },
  );

  it("passes once the changes are in the working tree again", () => {
    const root = stashed();
    git(root, "stash", "apply", "-q");
    expect(bash("git stash drop", root)).toBeUndefined();
  });

  it("passes once a branch keeps the entry, by the command the refusal names", () => {
    const root = stashed();
    const line = /keep: (.*)$/m.exec(reason("git stash drop", root))?.[1];
    expect(spawnSync("sh", ["-c", line!], { env: gitEnv }).status).toBe(0);
    expect(bash("git stash clear", root)).toBeUndefined();
  });

  it("refuses an entry that alone holds an untracked file", () => {
    const root = repo();
    put(root, "u.txt", "untracked\n");
    git(root, "stash", "push", "-q", "-u");
    expect(reason("git stash drop", root)).toContain("u.txt");
  });
});

describe("sweep: changes the session did not make", () => {
  it.each(["git add -A", "git add .", "git add -u", "git commit -a -m x", "git commit -am x"])(
    "refuses %s over changes that were there before the session",
    command => {
      const root = repo();
      put(root, "a.txt", "the person's\n");
      const session = start(root);
      expect(reason(command, root, session)).toContain("a.txt");
    },
  );

  it("refuses a commit of an index staged before the session", () => {
    const root = repo();
    put(root, "a.txt", "the person's\n");
    git(root, "add", "a.txt");
    const session = start(root);
    expect(reason("git commit -m x", root, session)).toContain("restore --staged");
    expect(verdict("git reset && git commit -m x", root, session)).toBe("pass");
  });

  it("takes the staged changes back into account after a `git reset` of the command", () => {
    const root = repo();
    put(root, "a.txt", "staged by the person\n");
    git(root, "add", "a.txt");
    const session = start(root);
    expect(reason("git reset && git add -A && git commit -m x", root, session)).toContain("a.txt");
  });

  it.each([
    "export GIT_INDEX_FILE=.git/review && git read-tree HEAD && git add -A",
    "GIT_INDEX_FILE=.git/review git add -A",
    "env GIT_INDEX_FILE=.git/review git add -A",
  ])("passes an index of the command's own: %s", command => {
    const root = repo();
    put(root, "a.txt", "the person's\n");
    const session = start(root);
    expect(verdict(command, root, session)).toBe("pass");
    expect(verdict(`${command} && unset GIT_INDEX_FILE && git add -A`, root, session)).toBe("deny");
  });

  it("passes a file added by its name, and the commit of it afterwards", () => {
    const root = repo();
    put(root, "a.txt", "resumed\n");
    const session = start(root);
    expect(bash("git add a.txt", root, session)).toBeUndefined();
    git(root, "add", "a.txt");
    expect(bash("git commit -m x", root, session)).toBeUndefined();
    expect(bash("git add -A", root, session)).toBeUndefined();
  });

  it("takes an add by name of the same command as the session's choice", () => {
    const root = repo();
    put(root, "a.txt", "staged by the person\n");
    git(root, "add", "a.txt");
    const session = start(root);
    expect(verdict("git commit -m x", root, session)).toBe("deny");
    expect(verdict("git add a.txt && git commit -m x", root, session)).toBe("pass");
  });

  it("passes a commit that names its paths, and refuses a directory that sweeps", () => {
    const root = repo();
    put(root, "dir/b.txt", "the person's\n");
    const session = start(root);
    expect(verdict("git add dir", root, session)).toBe("deny");
    expect(verdict("git commit dir -m x", root, session)).toBe("deny");
    expect(verdict("git commit dir/b.txt -m x", root, session)).toBe("pass");
  });

  it("passes in silence what the session's Edit and Write touched", () => {
    const root = repo();
    const session = start(root);
    recordEdit(env, session, path.join(root, "a.txt"));
    recordEdit(env, session, path.join(root, "made.txt"));
    put(root, "a.txt", "the session's\n");
    put(root, "made.txt", "the session's\n");
    expect(bash("git add -A && git commit -m x", root, session)).toBeUndefined();
  });

  it("keeps a file that was dirty before the session foreign after the session edits it", () => {
    const root = repo();
    put(root, "a.txt", "the person's\n");
    const session = start(root);
    recordEdit(env, session, path.join(root, "a.txt"));
    put(root, "a.txt", "the person's, then the session's\n");
    expect(verdict("git add -A", root, session)).toBe("deny");
  });

  it("warns, and does not refuse, for a change nothing says whose it is", () => {
    const root = repo();
    const session = start(root);
    put(root, "gen.txt", "by a command\n");
    const d = bash("git add -A", root, session);
    expect(d?.permissionDecision).toBeUndefined();
    expect(d?.additionalContext).toContain("gen.txt");
    // said once: the commit that follows does not repeat it
    git(root, "add", "-A");
    expect(bash("git commit -m x", root, session)).toBeUndefined();
  });

  it("warns when the session's start was never recorded", () => {
    const root = repo();
    put(root, "a.txt", "?\n");
    expect(bash("git add -A", root, "unseen")?.additionalContext).toContain("not recorded");
    expect(verdict("git commit -am x", root)).toBe("warn");
  });

  it("refuses in another repository what was modified before the session", () => {
    const home = repo();
    const other = repo();
    put(other, "a.txt", "the person's\n");
    const session = start(home);
    expect(verdict(`git -C ${shellPath(other)} add -A`, home, session)).toBe("deny");
  });

  it("reads another repository before the session's first Edit there", () => {
    const home = repo();
    const other = repo();
    put(other, "a.txt", "the person's\n");
    const session = start(home);
    recordEdit(env, session, path.join(other, "a.txt"));
    put(other, "a.txt", "the person's, then the session's\n");
    expect(verdict(`git -C ${shellPath(other)} add -A`, home, session)).toBe("deny");
  });

  it("forgets a change that was committed since the session started", () => {
    const root = repo();
    put(root, "a.txt", "the person's\n");
    const session = start(root);
    git(root, "commit", "-qam", "theirs");
    put(root, "a.txt", "next\n");
    expect(verdict("git add -A", root, session)).toBe("warn");
  });

  it("passes everything in a worktree made after the session started", () => {
    const root = repo();
    const session = start(root);
    const tree = `${root}-wt`;
    git(root, "worktree", "add", "-q", "-b", "wt", tree);
    put(tree, "a.txt", "by a command\n");
    put(tree, "new.txt", "new\n");
    for (const command of ["git add -A", "git reset --hard", "git clean -f"])
      expect(bash(command, tree, session)).toBeUndefined();
    // the same worktree is no newer than a session that starts after it
    expect(verdict("git reset --hard", tree, start(root))).toBe("deny");
  });

  it("passes everything in a repository made after the session started", () => {
    const session = start(scratch);
    const root = dirty();
    expect(bash("git reset --hard && git add -A", root, session)).toBeUndefined();
  });
});

describe("a target only the run can tell, in a known tree", () => {
  const UNTOLD = [
    'git checkout "$B"',
    'git add "$F"',
    "git add $(cat list)",
    'git commit -m x "$F"',
    "git ls-files -m | xargs git add",
    'git stash drop "$X"',
    'for f in a.txt; do git add "$f"; done',
  ];

  it.each(UNTOLD)("passes a clean tree in silence: %s", command => {
    const root = repo();
    expect(bash(command, root, start(root))).toBeUndefined();
  });

  it("passes when the only change is the session's own Edit", () => {
    const root = repo();
    const session = start(root);
    recordEdit(env, session, path.join(root, "a.txt"));
    put(root, "a.txt", "the session's\n");
    expect(bash('git add "$F"', root, session)).toBeUndefined();
    expect(bash('for f in a.txt; do git add "$f"; done', root, session)).toBeUndefined();
  });

  it("warns over someone else's change, and names it", () => {
    const root = repo();
    put(root, "a.txt", "the person's\n");
    const session = start(root);
    for (const command of ['git add "$F"', 'git commit -m x "$F"', 'git checkout "$B"']) {
      expect(verdict(command, root, session)).toBe("warn");
    }
    expect(bash('git add "$F"', root, session)?.additionalContext).toContain("a.txt");
  });

  it("asks of a lone checkout only what it could discard", () => {
    const root = repo();
    put(root, "new.txt", "untracked\n");
    expect(bash('git checkout "$B"', root)).toBeUndefined();
    put(root, "a.txt", "changed\n");
    git(root, "stash", "store", "-m", "wf-save", git(root, "stash", "create").trim());
    expect(bash('git checkout "$B"', root)).toBeUndefined();
    put(root, "a.txt", "changed again\n");
    expect(verdict('git checkout "$B"', root)).toBe("warn");
  });

  it("warns of a stash drop only when there is an entry", () => {
    const root = repo();
    put(root, "a.txt", "stashed\n");
    git(root, "stash", "push", "-q");
    expect(verdict('git stash drop "$X"', root)).toBe("warn");
  });
});

describe("the project's switch", () => {
  function project(settings: string): { root: string; session: string } {
    const root = repo();
    put(root, ".claude/workflows/settings.yaml", settings);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "settings");
    put(root, "a.txt", "the person's\n");
    return { root, session: start(root) };
  }

  it.each([
    ["git_tree_gate: off\n", "pass", "pass"],
    ["git_tree_gate:\n  discard: off\n", "pass", "deny"],
    ["git_tree_gate:\n  discard: warn\n  foreign: warn\n", "warn", "warn"],
    ["git_tree_gate:\n  foreign: off\n", "deny", "pass"],
    ["git_tree_gate: nonsense\n", "deny", "deny"],
  ])("%j", (settings, lost, swept) => {
    const { root, session } = project(settings);
    expect(verdict("git restore .", root, session)).toBe(lost);
    expect(verdict("git add -A", root, session)).toBe(swept);
  });
});

describe("the hook", () => {
  /** The hook copied beside `build`: the real one, or a stub that only says it was reached. */
  function hook(build: string | undefined, payload: unknown): string {
    const root = fs.mkdtempSync(path.join(scratch, "plugin-"));
    const script = copyHook(path.join(root, "hooks"), "git-tree-gate");
    fs.mkdirSync(path.join(root, "build"));
    fs.writeFileSync(path.join(root, "build", "git-tree-gate-hook.js"), build ?? "");
    const run = spawnSync(process.execPath, [script], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env,
    });
    expect(run.status).toBe(0);
    return run.stdout;
  }

  const bashPayload = (command: string) => ({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    cwd: "/x",
  });

  it("starts no gate for a command with no git in it", () => {
    const stub = 'process.stdout.write("REACHED");';
    expect(hook(stub, bashPayload("ls digits .github; npm test"))).toBe("");
    expect(hook(stub, bashPayload("cd x &&\ngit status"))).toContain("REACHED");
    expect(hook(stub, { hook_event_name: "SessionStart", cwd: "/x" })).toContain("REACHED");
    expect(hook(stub, { tool_name: "Edit", tool_input: { file_path: "/x" } })).toContain("REACHED");
  });

  it("is registered for the session's start, Bash and the file tools", () => {
    const file = path.join(import.meta.dirname, "..", "hooks", "hooks.json");
    const { hooks } = JSON.parse(fs.readFileSync(file, "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
    };
    const matchers = (event: string) =>
      hooks[event]
        .filter(e => e.hooks.some(h => h.command.endsWith(" git-tree-gate")))
        .map(e => e.matcher ?? "");
    expect(matchers("SessionStart")).toEqual([""]);
    expect(matchers("PreToolUse")).toEqual(["Bash", "Write|Edit|MultiEdit|NotebookEdit"]);
  });

  it("records the start and an edit, then denies through the built gate", () => {
    const root = repo();
    put(root, "a.txt", "the person's\n");
    const gate = path.join(import.meta.dirname, "..", "hooks", "git-tree-gate.mjs");
    const send = (payload: Record<string, unknown>) => {
      const run = spawnSync(process.execPath, [gate], {
        input: JSON.stringify({ session_id: "hooked", cwd: root, ...payload }),
        encoding: "utf8",
        env,
      });
      expect(run.status).toBe(0);
      expect(run.stderr).toBe("");
      return run.stdout;
    };
    tick();
    expect(send({ hook_event_name: "SessionStart", source: "startup" })).toBe("");
    tick();
    const edit = { hook_event_name: "PreToolUse", tool_name: "Write" };
    expect(send({ ...edit, tool_input: { file_path: "made.txt" } })).toBe("");
    put(root, "made.txt", "mine\n");
    const out = JSON.parse(
      send({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git add -A" },
      }),
    ) as { hookSpecificOutput: Record<string, string> };
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("a.txt");
    expect(out.hookSpecificOutput.permissionDecisionReason).not.toContain("made.txt");
  });
});
