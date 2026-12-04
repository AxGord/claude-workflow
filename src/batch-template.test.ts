import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool, systemProbes } from "./pool.js";
import { writeToolReason } from "./read-only-gate.js";
import { assertUnderTmp } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

// The bundled batch-task's default extension points, run as shell against a real repo. The pool is
// left out (resource stripped) and wf-queue is a stub printing a header key from the env ($LAND_TEST,
// $LAND_MODE, $MERGE_DRIVER, $SYNC_BUILD): the queue CLI has its own tests. batch-sync.sh is the real one.
const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-batch-")));
  dirs.push(d);
  return d;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
    },
  ).trim();

function state(
  name: string,
  landTest: string,
  plugin: string,
  header: Record<string, string> = { LAND_MODE: "merge" },
): StateDefinition {
  const empty = tmp();
  const def = new Loader(TEMPLATES, empty, null).get("batch-task")!.states[name];
  return {
    ...def,
    resource: undefined,
    env: { ...def.env, WF_PLUGIN_ROOT: plugin, LAND_TEST: landTest, ...header },
  };
}

function setup(): { repo: string; plugin: string; vars: Record<string, unknown> } {
  const root = tmp();
  const repo = path.join(root, "proj");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  // The template's own `git merge --no-ff` commits too: a CI runner has no global identity.
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const plugin = path.join(root, "plugin");
  fs.mkdirSync(path.join(plugin, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(plugin, "scripts", "wf-queue"),
    '#!/bin/sh\ncase "$3" in land_test) printf %s "$LAND_TEST";; land_mode) printf %s "$LAND_MODE";; merge_driver) printf %s "$MERGE_DRIVER";; sync_build) printf %s "$SYNC_BUILD";; esac\n',
    {
      mode: 0o755,
    },
  );
  fs.copyFileSync(
    path.resolve(TEMPLATES, "..", "scripts", "batch-sync.sh"),
    path.join(plugin, "scripts", "batch-sync.sh"),
  );
  const wt = assertUnderTmp(path.join(root, ".wt", "proj", "T1"));
  const vars = { context: { task: "T1", cwd: repo, wt, queue_file: path.join(root, "q.md") } };
  return { repo, plugin, vars };
}

describe("batch-task default extension points", () => {
  it("prepare makes the worktree beside the repo; land_mode merge merges --no-ff and runs land_test", async () => {
    const { repo, plugin, vars } = setup();
    const ex = new Executor();
    const prep = await ex.execute(state("project_prepare", "", plugin), vars, { cwd: repo });
    expect(prep.exit_code).toBe(0);
    const wt = assertUnderTmp(path.join(path.dirname(repo), ".wt", "proj", "T1"));
    expect(prep.stdout).toBe(wt);
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "work");
    const land = await ex.execute(state("project_land", "test -f b.txt", plugin), vars, {
      cwd: repo,
    });
    expect(land.exit_code).toBe(0);
    expect(land.stdout).toMatch(/landed batch\/T1: [0-9a-f]+/);
    expect(git(repo, "log", "-1", "--format=%P").split(" ")).toHaveLength(2);
    const again = await ex.execute(state("project_prepare", "", plugin), vars, { cwd: repo });
    expect(again.stderr).toContain(`kept ${wt}`);
  });

  it("a failed land_test takes the merge back; a dirty repo is refused before any merge", async () => {
    const { repo, plugin, vars } = setup();
    const ex = new Executor();
    const wt = assertUnderTmp(
      (await ex.execute(state("project_prepare", "", plugin), vars, { cwd: repo })).stdout,
    );
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "work");
    const head = git(repo, "rev-parse", "HEAD");
    const red = await ex.execute(state("project_land", "echo boom; exit 4", plugin), vars, {
      cwd: repo,
    });
    expect(red.exit_code).toBe(1);
    expect(red.stdout).toContain("boom");
    expect(red.stdout).toContain("land_test failed (exit 4)");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    const dirty = await ex.execute(state("project_land", "", plugin), vars, { cwd: repo });
    expect(dirty.exit_code).toBe(3);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
  });
  it("review_scope classes the task's branch by the plugin's review-class.sh: tests/docs only = light, else code", async () => {
    const { repo, plugin, vars } = setup();
    const real = path.resolve(TEMPLATES, "..");
    const ex = new Executor();
    const wt = assertUnderTmp(
      (await ex.execute(state("project_prepare", "", plugin), vars, { cwd: repo })).stdout,
    );
    const scope = () => ex.execute(state("review_scope", "", real), vars, { cwd: repo });
    const empty = await scope();
    expect([empty.exit_code, empty.stdout.trim()]).toEqual([0, "code"]);
    expect(empty.stderr).toContain("changes nothing");
    fs.mkdirSync(path.join(wt, "test"));
    fs.writeFileSync(path.join(wt, "test", "a.test.ts"), "t\n");
    fs.writeFileSync(path.join(wt, "NOTES.md"), "n\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "tests and docs");
    const light = await scope();
    expect([light.exit_code, light.stdout.trim()]).toEqual([0, "light"]);
    fs.writeFileSync(path.join(wt, "main.ts"), "m\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "code");
    // main moved on meanwhile: only the branch's side since the merge base counts
    fs.writeFileSync(path.join(repo, "other.ts"), "o\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "main moved");
    const code = await scope();
    expect([code.exit_code, code.stdout.trim()]).toEqual([0, "code"]);
    expect(code.stderr).toContain("main.ts");
    expect(code.stderr).not.toContain("other.ts");
  });

  it("review-class.sh: a nested docs/ or spec/ package and a .txt build file are code; root docs, tests anywhere, *.md are light", () => {
    const { repo } = setup();
    const script = path.resolve(TEMPLATES, "..", "scripts", "review-class.sh");
    const cases: [string, string][] = [
      ["docs/guide.md", "light"],
      ["docs/api.html", "light"],
      ["src/tests/a.ts", "light"],
      ["src/__tests__/b.ts", "light"],
      ["src/x.test.ts", "light"],
      ["src/FooTest.hx", "light"],
      ["CHANGELOG", "light"],
      ["CMakeLists.txt", "code"],
      ["requirements.txt", "code"],
      ["src/doc/Printer.x", "code"],
      ["src/spec/Typer.x", "code"],
      ["src/check/common/docs/Rule.hx", "code"],
    ];
    for (const [file, want] of cases) {
      const branch = `c${cases.findIndex(c => c[0] === file)}`;
      git(repo, "checkout", "-q", "-b", branch, "main");
      fs.mkdirSync(path.join(repo, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), "x\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", file);
      git(repo, "checkout", "-q", "main");
      const got = execFileSync("sh", [script, "main", branch], {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      expect([file, got]).toEqual([file, want]);
    }
  }, 60_000);

  it("a red land_test keeps an edit made meanwhile; a HEAD moved during the test is never reset (4)", async () => {
    const { repo, plugin, vars } = setup();
    const ex = new Executor();
    const land = (cmd: string) =>
      ex.execute(state("project_land", cmd, plugin), vars, { cwd: repo });
    const wt = assertUnderTmp(
      (await ex.execute(state("project_prepare", "", plugin), vars, { cwd: repo })).stdout,
    );
    fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
    git(wt, "add", ".");
    git(wt, "commit", "-qm", "work");
    const head = git(repo, "rev-parse", "HEAD");
    const edited = await land("echo mine > a.txt; exit 5");
    expect(edited.exit_code).toBe(1);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("mine\n");
    git(repo, "checkout", "-q", "--", "a.txt");
    const moved = await land(
      "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x; exit 1",
    );
    expect(moved.exit_code).toBe(4);
    expect(moved.stdout).toContain("HEAD moved during land_test: nothing taken back");
    expect(moved.stdout).toContain("repo state:");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("x");
    expect(git(repo, "log", "-1", "--format=%s", "HEAD~1")).toMatch(/^Merge branch 'batch\/T1'/);
  });
});

describe("batch-task sync and the linear land (ENG-BATCH-TASK-SYNC-LINEAR-LAND)", () => {
  const LINEAR = { LAND_MODE: "" };
  const commit = (cwd: string, file: string, text: string, msg: string): void => {
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", msg);
  };
  const stopped = (wt: string): boolean =>
    fs.existsSync(git(wt, "rev-parse", "--path-format=absolute", "--git-path", "rebase-merge"));

  async function prepared() {
    const s = setup();
    const ex = new Executor();
    const wt = assertUnderTmp(
      (await ex.execute(state("project_prepare", "", s.plugin), s.vars, { cwd: s.repo })).stdout,
    );
    const run = (name: string, header: Record<string, string> = LINEAR, landTest = "") =>
      ex.execute(state(name, landTest, s.plugin, header), s.vars, { cwd: s.repo });
    // sync_rebuild reads the last green tip from the context; none yet.
    (s.vars.context as Record<string, string>).built_sha = "";
    return { ...s, wt, run };
  }

  it("linear (no land_mode): main moved, two commits → rebased, ONE commit with a Slice trailer fast-forwarded; land_test ran; cleanup drops the branch", async () => {
    const { repo, wt, run } = await prepared();
    commit(wt, "b.txt", "b\n", "first part");
    commit(wt, "c.txt", "c\n", "second part");
    commit(repo, "m.txt", "m\n", "main moved");
    const moved = git(repo, "rev-parse", "HEAD");
    const land = await run(
      "project_land",
      LINEAR,
      "test -f b.txt && test -f c.txt && test -f m.txt",
    );
    expect(land.exit_code).toBe(0);
    expect(land.stdout).toContain("SYNCED batch/T1 onto main");
    expect(land.stdout).toContain("squashed the 2 commits of batch/T1 into one");
    expect(land.stdout).toMatch(/landed batch\/T1: [0-9a-f]+/);
    expect(git(repo, "log", "-1", "--format=%P")).toBe(moved);
    expect(git(repo, "log", "-1", "--format=%(trailers:key=Slice,valueonly)")).toBe("T1");
    expect(git(repo, "log", "-1", "--format=%s")).toBe("first part");
    expect(git(repo, "rev-parse", "batch/T1")).toBe(git(repo, "rev-parse", "HEAD"));
    const clean = await run("cleanup");
    expect([clean.exit_code, clean.stdout.trim().split("\n").at(-1)]).toEqual([
      0,
      `removed ${wt} and batch/T1`,
    ]);
    expect(git(repo, "branch", "--list", "batch/T1")).toBe("");
  });

  it("linear: one commit already carrying its trailer is fast-forwarded as it is; a red land_test takes the fast-forward back", async () => {
    const { repo, wt, run } = await prepared();
    commit(wt, "b.txt", "b\n", "work\n\nSlice: T1");
    const tip = git(wt, "rev-parse", "HEAD");
    const before = git(repo, "rev-parse", "HEAD");
    const red = await run("project_land", LINEAR, "exit 3");
    expect(red.exit_code).toBe(1);
    expect(red.stdout).toContain(
      "land_test failed (exit 3): the fast-forward of batch/T1 is taken back",
    );
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);
    const green = await run("project_land");
    expect(green.exit_code).toBe(0);
    expect(git(repo, "rev-parse", "HEAD")).toBe(tip);
  });

  it("sync: a conflict leaves the rebase STOPPED for the worker (7); work_check refuses it; resolved, the sync records the tip as reviewed_sha", async () => {
    const { repo, wt, run } = await prepared();
    commit(wt, "a.txt", "mine\n", "work");
    commit(repo, "a.txt", "theirs\n", "main moved");
    const conflict = await run("sync");
    expect(conflict.exit_code).toBe(7);
    expect(conflict.stdout).toContain("SYNC CONFLICT rebasing batch/T1 onto main");
    expect(conflict.stdout).toContain("conflict: a.txt");
    expect(conflict.stdout).toContain("main moved");
    expect(stopped(wt)).toBe(true);
    const unready = await run("work_check");
    expect(unready.exit_code).toBe(1);
    expect(unready.stdout).toContain("a rebase is still in progress");
    const again = await run("sync");
    expect(again.exit_code).toBe(7);
    expect(again.stdout).toContain("still in progress");
    fs.writeFileSync(path.join(wt, "a.txt"), "theirs\nmine\n");
    git(wt, "add", "a.txt");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "rebase", "--continue"], {
      cwd: wt,
      env: { ...process.env, GIT_EDITOR: "true" },
      stdio: "ignore",
    });
    expect((await run("work_check")).exit_code).toBe(0);
    const synced = await run("sync");
    expect(synced.exit_code).toBe(0);
    expect(synced.stdout.trim()).toBe(git(repo, "rev-parse", "batch/T1"));
    expect(synced.stderr).toContain("sync: batch/T1 is on main");
  });

  it("sync: the header's merge_driver resolves what git alone stops on; sync_rebuild runs sync_build in the worktree and a red one is 8", async () => {
    const { repo, wt, run } = await prepared();
    commit(repo, ".gitattributes", "a.txt merge=both\n", "attributes");
    git(wt, "rebase", "-q", "main");
    commit(wt, "a.txt", "mine\n", "work");
    commit(repo, "a.txt", "theirs\n", "main moved");
    const marker = path.join(path.dirname(wt), "built.txt");
    const header = {
      LAND_MODE: "",
      MERGE_DRIVER: "both=git merge-file --union %A %O %B",
      SYNC_BUILD: `pwd > ${marker}`,
    };
    const ok = await run("sync", header);
    expect(ok.exit_code).toBe(0);
    expect(ok.stderr).toContain("SYNCED batch/T1 onto main");
    expect(ok.stderr).toContain("files the branch changes that main changed too:\n  a.txt");
    expect(fs.readFileSync(path.join(wt, "a.txt"), "utf8")).toContain("mine");
    expect(fs.readFileSync(path.join(wt, "a.txt"), "utf8")).toContain("theirs");
    expect(fs.existsSync(marker)).toBe(false);
    const built = await run("sync_rebuild", header);
    expect([built.exit_code, built.stdout.trim()]).toEqual([0, git(repo, "rev-parse", "batch/T1")]);
    expect(fs.readFileSync(marker, "utf8").trim()).toBe(wt);
    commit(repo, "m.txt", "m\n", "main moved again");
    expect((await run("sync", header)).exit_code).toBe(0);
    const red = await run("sync_rebuild", { ...header, SYNC_BUILD: "echo broken; exit 5" });
    expect(red.exit_code).toBe(8);
    expect(red.stdout).toContain("broken");
    expect(red.stdout).toMatch(/sync_build failed on batch\/T1 [0-9a-f]+ \(exit 5\)/);
  });

  it("sync_build: after a red build (8) a re-sync with no new main commit builds again; a tip already green is not built twice", async () => {
    const { repo, wt, run, vars } = await prepared();
    commit(wt, "b.txt", "b\n", "work");
    commit(repo, "m.txt", "m\n", "main moved");
    const marker = path.join(path.dirname(wt), "built.txt");
    const red = { LAND_MODE: "", SYNC_BUILD: "exit 5" };
    expect((await run("sync", red)).exit_code).toBe(0);
    expect((await run("sync_rebuild", red)).exit_code).toBe(8);
    // The branch already sits on main: the re-sync rebases nothing, and the build still runs.
    const green = { LAND_MODE: "", SYNC_BUILD: `echo ran >> ${marker}` };
    const again = await run("sync", green);
    expect(again.stderr).toContain("sync: batch/T1 is on main");
    const built = await run("sync_rebuild", green);
    const tip = git(repo, "rev-parse", "batch/T1");
    expect([built.exit_code, built.stdout.trim()]).toEqual([0, tip]);
    expect(fs.readFileSync(marker, "utf8")).toBe("ran\n");
    (vars.context as Record<string, string>).built_sha = tip;
    const kept = await run("sync_rebuild", green);
    expect([kept.exit_code, kept.stdout.trim()]).toEqual([0, tip]);
    expect(kept.stderr).toContain("already green");
    expect(fs.readFileSync(marker, "utf8")).toBe("ran\n");
  });

  it("sync takes the land lock: another task's land taken back while T1 syncs, then T1 lands without that commit", async () => {
    const { repo, plugin, wt, vars } = await prepared();
    const poolDir = tmp();
    fs.writeFileSync(path.join(poolDir, "config.yaml"), "budget: 4\nload_threshold: 1000\n");
    const ex = new Executor(
      new Pool(poolDir, { ...systemProbes, loadavg: () => 0 }),
      path.join(poolDir, "runs"),
    );
    const locked = (name: string, landTest = ""): StateDefinition => {
      const def = new Loader(TEMPLATES, tmp(), null).get("batch-task")!.states[name];
      expect(def.resource?.locks).toEqual(["{{context.cwd}}-land"]);
      return {
        ...def,
        env: { ...def.env, WF_PLUGIN_ROOT: plugin, LAND_TEST: landTest, LAND_MODE: "" },
      };
    };
    const vars2 = {
      context: {
        task: "T2",
        cwd: repo,
        wt: path.join(path.dirname(wt), "T2"),
        queue_file: path.join(path.dirname(repo), "q.md"),
      },
    };
    const wt2 = assertUnderTmp(
      (await new Executor().execute(state("project_prepare", "", plugin), vars2, { cwd: repo }))
        .stdout,
    );
    commit(wt2, "x.txt", "x\n", "other task");
    commit(wt, "b.txt", "b\n", "work");
    commit(repo, "m.txt", "m\n", "main moved");
    const before = git(repo, "rev-parse", "HEAD");
    const go = path.join(poolDir, "go");
    const other = ex.execute(
      locked("project_land", `while [ ! -f ${go} ]; do sleep 0.1; done; exit 1`),
      vars2,
      { cwd: repo, sessionId: "s2", rootSessionId: "s2" },
    );
    for (let i = 0; i < 300 && git(repo, "rev-parse", "HEAD") === before; i++)
      await new Promise(r => setTimeout(r, 50));
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(before);
    const sync = ex.execute(locked("sync"), vars, {
      cwd: repo,
      sessionId: "s1",
      rootSessionId: "s1",
    });
    await new Promise(r => setTimeout(r, 1500));
    fs.writeFileSync(go, "");
    expect((await other).exit_code).toBe(1);
    expect(git(repo, "rev-parse", "HEAD")).toBe(before);
    expect((await sync).exit_code).toBe(0);
    expect(git(repo, "log", "--format=%s", "main..batch/T1")).toBe("work");
    const land = await ex.execute(locked("project_land"), vars, {
      cwd: repo,
      sessionId: "s1",
      rootSessionId: "s1",
    });
    expect(land.exit_code).toBe(0);
    expect(fs.existsSync(path.join(repo, "b.txt"))).toBe(true);
    expect(fs.existsSync(path.join(repo, "x.txt"))).toBe(false);
  }, 60_000);

  it("linear land: a conflict with the moved main is exit 7 with the rebase stopped and main untouched", async () => {
    const { repo, wt, run } = await prepared();
    commit(wt, "a.txt", "mine\n", "work");
    commit(repo, "a.txt", "theirs\n", "main moved");
    const head = git(repo, "rev-parse", "HEAD");
    const land = await run("project_land");
    expect(land.exit_code).toBe(7);
    expect(land.stdout).toContain("conflict: a.txt");
    expect(stopped(wt)).toBe(true);
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    const def = new Loader(TEMPLATES, tmp(), null).get("batch-task")!.states.project_land;
    expect(def.cases).toMatchObject({ "0": "mark_done", "7": "sync_conflict" });
  });

  it("cleanup: a branch landed as another commit is found by its Slice trailer; a branch on neither is kept", async () => {
    const { repo, wt, run } = await prepared();
    commit(wt, "b.txt", "b\n", "work");
    // The worktree is removed first; the branch, on no ancestor and no trailer, is kept.
    const kept = await run("cleanup");
    expect(kept.exit_code).toBe(1);
    expect(kept.stdout).toContain("kept batch/T1");
    expect(git(repo, "branch", "--list", "batch/T1")).not.toBe("");
    git(repo, "cherry-pick", "batch/T1");
    git(repo, "commit", "-q", "--amend", "-m", "work\n\nSlice: T1");
    const picked = await run("cleanup");
    expect(picked.exit_code).toBe(0);
    expect(git(repo, "branch", "--list", "batch/T1")).toBe("");
  });

  it("the review prompt leaves reviewed_sha to the sync; work_check goes to sync, sync to sync_rebuild, sync_rebuild to review_scope", () => {
    const def = new Loader(TEMPLATES, tmp(), null).get("batch-task")!;
    expect(def.states.work_check.on_success).toBe("sync");
    expect(def.states.sync.cases).toMatchObject({ "0": "sync_rebuild", "7": "sync_conflict" });
    expect(def.states.sync_rebuild.cases).toMatchObject({ "0": "review_scope" });
    expect(def.states.sync_rebuild.resource).toBeUndefined();
    expect(def.states.sync_rebuild.context_set).toMatchObject({ built_sha: "{{stdout}}" });
    expect(def.states.sync.context_set).toMatchObject({ reviewed_sha: "{{stdout}}" });
    expect(def.states.review.prompt).not.toMatch(/context_set `reviewed_sha`/);
  });
});

describe("bundled batch: stale tasks", () => {
  it("collect lists the run's stale sessions; paused waits for the user and is never stale", () => {
    const batch = new Loader(TEMPLATES, tmp(), null).get("batch")!;
    expect(batch.states.collect.prompt).toContain("{{stale_sessions}}");
    expect(batch.states.paused.stale_after).toBe(0);
  });
});

describe("bundled batch-task: the reviewer is the read-only type", () => {
  const review = (): string =>
    new Loader(TEMPLATES, tmp(), null).get("batch-task")!.states.review.prompt;

  it("review spawns workflow:reviewer, starts no session for it and names no workflow tool use", () => {
    const p = review().replace(/\s+/g, " ");
    expect(p).toContain('Spawn ONE reviewer: Agent, `subagent_type: "workflow:reviewer"`');
    expect(p).toContain("call no workflow tool");
    expect(p).toContain("the change's working tree is {{context.wt}}: read the sources there");
    expect(p).not.toContain("your batch");
    expect(p).toContain("Your LAST step is ONE SubagentHandback call");
    expect(p).not.toMatch(/file-review|review_session|session_id: "?R/);
  });

  it("the review file the prompt names is a path the read-only Write gate accepts; a log dir beside the worktree is not", () => {
    const m = review().match(/(\/tmp\/wf-batch-logs\/\{\{context\.task\}\}\/review\.md)/);
    expect(m).not.toBeNull();
    const file = m![1].replace("{{context.task}}", "T1");
    expect(writeToolReason(file)).toBeUndefined();
    expect(writeToolReason("/Users/x/dev/.wt/repo/T1.log/review.md")).toMatch(/outside the report/);
    expect(review()).not.toContain("{{context.wt}}.log/review.md");
  });
});
