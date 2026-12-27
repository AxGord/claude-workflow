import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  editQueueLine,
  formatPickSummary,
  pickQueue,
  probeGit,
  probeLimits,
  readQueue,
} from "./queue.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "ignore" },
  );
};

const write = (dir: string, file: string, text: string): void =>
  fs.writeFileSync(path.join(dir, file), text);

/**
 * A repo, a running line A (`touches: a.ts`) with its worktree on a branch, and two pending lines B (b.ts)
 * and C (c.ts). The worktree sits where the engine puts a line's worktree, and A's session names it in `wt`.
 */
function fixture(): { file: string; wt: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-overlap-branch-")));
  dirs.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "master");
  for (const f of ["a.ts", "b.ts", "c.ts"]) write(repo, f, "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const wt = path.join(root, ".wt", "repo", "A");
  git(repo, "worktree", "add", "-q", wt, "-b", "eng/A", "master");

  const state = path.join(root, "state");
  fs.mkdirSync(state);
  write(
    state,
    "sess-a.json",
    JSON.stringify({ session_id: "sess-a", context: { wt }, stack: [], history: [] }),
  );
  vi.stubEnv("STATE_DIR", state);

  const line = (id: string, status: string, touch: string, extra = ""): string =>
    `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    repo: ${repo}\n    touches: [ ${touch} ]\n${extra}    text: Do ${id}.\n`;
  const file = path.join(root, "q.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 3\noverlap: files\ntasks:\n${line("A", "running", "a.ts", "    claim_session: sess-a\n")}${line("B", "pending", "b.ts")}${line("C", "pending", "c.ts")}`,
  );
  return { file, wt };
}

const driftNotes = (file: string): string[] =>
  (readQueue(file).lines.find(l => l.id === "A")?.notes ?? [])
    .map(n => n.text)
    .filter(t => t.includes("edits outside touches:"));

describe("overlap check and files a running line's branch changed outside its touches", () => {
  it("holds the pending lines that touch them, names them in the pick, and notes each file once", async () => {
    const { file, wt } = fixture();
    write(wt, "b.ts", "changed\n");
    git(wt, "commit", "-qam", "edit outside touches");
    write(wt, "c.ts", "uncommitted\n");

    const first = await pickQueue(file);
    expect(first.admitted.map(t => t.id)).toEqual([]);
    expect(formatPickSummary(first, false)).toContain("edits outside touches:");

    await pickQueue(file);
    const notes = driftNotes(file).join("\n");
    expect(notes.match(/\bb\.ts\b/g)).toHaveLength(1);
    expect(notes.match(/\bc\.ts\b/g)).toHaveLength(1);
    expect(notes).not.toMatch(/\ba\.ts\b/);
  });

  it("holds by the declared touches alone when the branch changed nothing", async () => {
    const { file } = fixture();
    const r = await pickQueue(file);
    expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
    expect(driftNotes(file)).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).not.toContain("outside_touches");
  });

  it("finds the engine's own worktree without a session, and writes nothing on a dry run", async () => {
    const { file, wt } = fixture();
    fs.rmSync(path.join(path.dirname(file), "state", "sess-a.json"));
    write(wt, "b.ts", "changed\n");
    const before = fs.readFileSync(file, "utf8");
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted.map(t => t.id)).toEqual(["C"]);
    expect(r.outsideTouches).toEqual([{ id: "A", files: ["b.ts"] }]);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps declared touches as they are and lets a reverted file go, noting it once", async () => {
    const { file, wt } = fixture();
    write(wt, "b.ts", "changed\n");
    write(wt, "c.ts", "changed\n");
    expect((await pickQueue(file)).admitted).toEqual([]);
    const held = readQueue(file).lines.find(l => l.id === "A");
    expect(held?.meta.touches).toBe("a.ts");
    expect(held?.outside).toEqual(["b.ts", "c.ts"]);

    write(wt, "b.ts", "x\n");
    expect((await pickQueue(file)).admitted.map(t => t.id)).toEqual(["B"]);
    write(wt, "b.ts", "changed\n");
    await pickQueue(file);
    expect(driftNotes(file)).toEqual(["edits outside touches: b.ts, c.ts"]);
  });

  it("leaves out a merge=union file and one a declared directory covers", async () => {
    const { file, wt } = fixture();
    write(wt, ".gitattributes", "log.md merge=union\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "attrs");
    const repo = path.join(path.dirname(file), "repo");
    git(repo, "merge", "-q", "--ff-only", "eng/A");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace("touches: [ a.ts ]", "touches: [ a.ts, src/ ]"),
    );
    fs.mkdirSync(path.join(wt, "src"));
    write(wt, "src/new.ts", "n\n");
    write(wt, "log.md", "entry\n");
    const r = await pickQueue(file);
    expect(r.outsideTouches).toBeUndefined();
    expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
  });

  it("keeps what was recorded when git does not answer", async () => {
    const { file, wt } = fixture();
    write(wt, "b.ts", "changed\n");
    await pickQueue(file);
    const { command, prefix } = probeGit;
    const { timeoutMs } = probeLimits;
    try {
      probeGit.command = process.execPath;
      probeGit.prefix = ["-e", "setTimeout(() => {}, 60_000)", "--"];
      probeLimits.timeoutMs = 200;
      const r = await pickQueue(file);
      expect(formatPickSummary(r, false)).toContain("A's branch changes timed out");
      expect(readQueue(file).lines.find(l => l.id === "A")?.outside).toEqual(["b.ts"]);
    } finally {
      Object.assign(probeGit, { command, prefix });
      probeLimits.timeoutMs = timeoutMs;
    }
  });

  it("refuses `outside_touches` as input", async () => {
    const { file } = fixture();
    await expect(editQueueLine(file, "B", { outside_touches: ["a.ts"] })).rejects.toThrow(
      "outside_touches is written by the engine",
    );
  });
});

/** Waits for `release`, after creating `reached`; gives up on its own after 30s. */
const HOLD = `: > "$1"; i=0; while [ ! -e "$2" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done\n`;

/**
 * Runs `git args` in `cwd` until the command `hook(sh)` installs is reached, calls `during` with git still at
 * work, then lets git finish.
 */
async function whileGitWorks(
  cwd: string,
  args: readonly string[],
  hook: (sh: string) => void,
  during: () => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-overlap-hold-"));
  dirs.push(dir);
  const [script, reached, release] = ["hold.sh", "reached", "release"].map(f => path.join(dir, f));
  write(dir, "hold.sh", HOLD);
  hook(`sh '${script}' '${reached}' '${release}'`);
  const child = spawn("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "ignore",
  });
  const ended = new Promise<void>(resolve => child.on("close", () => resolve()));
  try {
    await vi.waitFor(() => expect(fs.existsSync(reached)).toBe(true), { timeout: 10_000 });
    await during();
  } finally {
    write(dir, "release", "");
    await ended;
  }
}

const repoOf = (file: string): string => path.join(path.dirname(file), "repo");

const recorded = (file: string): readonly string[] =>
  readQueue(file).lines.find(l => l.id === "A")?.outside ?? [];

/** Commits `text` as each of `files` in `dir`. */
function commit(dir: string, files: readonly string[], text: string): void {
  for (const f of files) write(dir, f, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", text.trim());
}

/** A smudge filter on `file`, committed on master: a checkout of it runs `hook`'s command. */
function smudge(repo: string, file: string): (sh: string) => void {
  commit(repo, [".gitattributes"], `${file} filter=wait\n`);
  return sh => {
    git(repo, "config", "filter.wait.clean", "cat");
    git(repo, "config", "filter.wait.smudge", `${sh}; cat`);
  };
}

describe("overlap check of a worktree git is at work in", () => {
  it("records nothing of a merge driver's temporary files", async () => {
    const { file, wt } = fixture();
    const repo = repoOf(file);
    commit(repo, [".gitattributes"], "a.ts merge=wait\n");
    git(wt, "merge", "-q", "--ff-only", "master");
    commit(repo, ["a.ts"], "main\n");
    commit(wt, ["a.ts"], "branch\n");
    const driver = (sh: string): void =>
      git(repo, "config", "merge.wait.driver", `${sh}; : %O %A %B`);
    await whileGitWorks(wt, ["merge", "-q", "--no-edit", "master"], driver, async () => {
      expect(fs.readdirSync(wt).some(f => f.startsWith(".merge_file_"))).toBe(true);
      const r = await pickQueue(file);
      expect(recorded(file)).toEqual([]);
      expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
    });
  });

  it("records nothing of main's files a running merge has written", async () => {
    const { file, wt } = fixture();
    const repo = repoOf(file);
    const hook = smudge(repo, "c.ts");
    git(wt, "merge", "-q", "--ff-only", "master");
    commit(repo, ["b.ts", "c.ts"], "main\n");
    commit(wt, ["a.ts"], "branch\n");
    await whileGitWorks(wt, ["merge", "-q", "--no-edit", "master"], hook, async () => {
      expect(fs.readFileSync(path.join(wt, "b.ts"), "utf8")).toBe("main\n");
      const r = await pickQueue(file);
      expect(recorded(file)).toEqual([]);
      expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
    });
  });

  it("records nothing of a worktree not yet checked out", async () => {
    const { file, wt } = fixture();
    const repo = repoOf(file);
    git(repo, "worktree", "remove", "--force", wt);
    git(repo, "branch", "-q", "-D", "eng/A");
    const hook = smudge(repo, "a.ts");
    await whileGitWorks(repo, ["worktree", "add", "-q", wt, "-b", "eng/A"], hook, async () => {
      expect(fs.existsSync(path.join(wt, "b.ts"))).toBe(false);
      const r = await pickQueue(file);
      expect(recorded(file)).toEqual([]);
      expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
    });
  });

  it("records nothing of main's files in a merge stopped on a conflict, and names it", async () => {
    const { file, wt } = fixture();
    commit(repoOf(file), ["a.ts", "b.ts", "c.ts"], "main\n");
    commit(wt, ["a.ts"], "branch\n");
    expect(() => git(wt, "merge", "-q", "--no-edit", "master")).toThrow();
    const r = await pickQueue(file);
    expect(recorded(file)).toEqual([]);
    expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
    const summary = formatPickSummary(r, false);
    expect(summary).toContain(`A's branch changes are not measured, git is at work in ${wt}`);
    expect(summary).toContain("(MERGE_HEAD)");
  });

  it("measures again once a stopped merge is finished", async () => {
    const { file, wt } = fixture();
    commit(repoOf(file), ["a.ts", "b.ts"], "main\n");
    commit(wt, ["a.ts"], "branch\n");
    expect(() => git(wt, "merge", "-q", "--no-edit", "master")).toThrow();
    await pickQueue(file);
    commit(wt, ["c.ts"], "outside\n");
    const r = await pickQueue(file);
    expect(recorded(file)).toEqual(["c.ts"]);
    expect(r.outsideBusy).toBeUndefined();
  });

  it("records nothing of main's files while a merge's pre-merge-commit hook runs", async () => {
    const { file, wt } = fixture();
    const repo = repoOf(file);
    commit(repo, ["b.ts"], "main\n");
    commit(wt, ["a.ts"], "branch\n");
    // no lock and no MERGE_HEAD yet, the files written and HEAD still old
    const hook = (sh: string): void =>
      fs.writeFileSync(path.join(repo, ".git", "hooks", "pre-merge-commit"), `#!/bin/sh\n${sh}\n`, {
        mode: 0o755,
      });
    await whileGitWorks(wt, ["merge", "-q", "--no-edit", "master"], hook, async () => {
      expect(fs.readFileSync(path.join(wt, "b.ts"), "utf8")).toBe("main\n");
      const r = await pickQueue(file);
      expect(recorded(file)).toEqual([]);
      expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
    });
  });

  it.each([
    ["starts", "index.lock", ["rev-parse", "--git-path", "index.lock"]],
    ["runs to its end", "HEAD moved during the read", ["commit", "-qm", "c", "--allow-empty"]],
  ])("drops what it read when a git operation %s between the reads", async (_, why, op) => {
    const { file, wt } = fixture();
    write(wt, "b.ts", "changed\n");
    await pickQueue(file);
    write(wt, "c.ts", "seen mid-operation\n");
    // git as the pick runs it, with `op` done in the worktree before its `ls-files`
    const script = `
      const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
      const args = process.argv.slice(1), wt = ${JSON.stringify(wt)}, op = ${JSON.stringify(op)};
      if (args.includes("ls-files")) {
        const run = cp.execFileSync("git", ["-C", wt, "-c", "user.name=t", "-c", "user.email=t@t",
          "-c", "commit.gpgsign=false", ...op], { encoding: "utf8" });
        if (op[0] === "rev-parse") fs.writeFileSync(path.resolve(wt, run.trim()), "");
      }
      const r = cp.spawnSync("git", args, { stdio: "inherit" });
      process.exit(r.status ?? 1);`;
    const { command, prefix } = probeGit;
    try {
      probeGit.command = process.execPath;
      probeGit.prefix = ["-e", script, "--"];
      const r = await pickQueue(file);
      expect(recorded(file)).toEqual(["b.ts"]);
      expect(r.outsideBusy).toEqual([{ id: "A", tree: wt, why }]);
    } finally {
      Object.assign(probeGit, { command, prefix });
    }
  });

  it("keeps what was recorded while a rebase is stopped", async () => {
    const { file, wt } = fixture();
    commit(wt, ["a.ts"], "branch\n");
    commit(wt, ["c.ts"], "outside\n");
    commit(repoOf(file), ["a.ts"], "main\n");
    await pickQueue(file);
    expect(recorded(file)).toEqual(["c.ts"]);
    expect(() => git(wt, "rebase", "-q", "master")).toThrow();
    await pickQueue(file);
    expect(recorded(file)).toEqual(["c.ts"]);
  });
});
