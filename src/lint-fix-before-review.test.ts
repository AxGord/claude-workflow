import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { barePath } from "./test-posix-shell.js";
import { InMemoryStorage, cleanupDir, manualClock, trustStoreFor, until } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

// ENG-CODING-LINT-FIX-BEFORE-REVIEW: `coding` and `bug-fix` apply the linter's autofixes to the
// changed .hx files before the review sizes and reads the change.

const TEMPLATES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");

const statesOf = (workflow: string): Record<string, StateDefinition> =>
  (
    parse(fs.readFileSync(path.join(TEMPLATES, `${workflow}.yaml`), "utf8")) as {
      states: Record<string, StateDefinition>;
    }
  ).states;

// Answers `lint --help`, logs each other call's arguments one per line, then runs $STUB_FIX.
const STUB = `#!/bin/sh
if [ "$1 $2" = "lint --help" ]; then
    echo "  --changed-since <rev>  Only findings on changed lines"
    exit 0
fi
printf '%s\\n' "$@" >>"$STUB_LOG"
eval "$STUB_FIX"
`;

const body = (lines: number): string =>
  "class A {\n" + Array.from({ length: lines }, (_, i) => `\tvar f${i}: Int;\n`).join("") + "}\n";

describe("lint autofixes before the review", () => {
  let dir: string;
  let repo: string;
  let log: string;
  let saved: NodeJS.ProcessEnv;

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  const file = (name: string) => path.join(repo, name);
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), content);
  };
  const read = (name: string) => fs.readFileSync(file(name), "utf8");
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);

  beforeEach(() => {
    saved = { ...process.env };
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-lintfix-"));
    repo = path.join(dir, "repo");
    log = path.join(dir, "apq.log");
    fs.mkdirSync(repo);
    fs.mkdirSync(path.join(dir, "bin"));
    fs.writeFileSync(path.join(dir, "bin", "apq"), STUB, { mode: 0o755 });
    process.env.PATH = [path.join(dir, "bin"), process.env.PATH].join(path.delimiter);
    process.env.STUB_LOG = log;
    process.env.STUB_FIX = "";
    delete process.env.APQ_ORACLE_PARALLEL;
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    write("apq.json", "{}\n");
    write("A.hx", body(1));
    git("add", ".");
    git("commit", "-qm", "init");
  });

  afterEach(() => {
    for (const key of ["STUB_LOG", "STUB_FIX"]) delete process.env[key];
    process.env.PATH = saved.PATH;
    if (saved.APQ_ORACLE_PARALLEL !== undefined)
      process.env.APQ_ORACLE_PARALLEL = saved.APQ_ORACLE_PARALLEL;
    cleanupDir(dir);
  });

  const engineOver = (bundled = TEMPLATES, project?: string) => {
    const empty = () => fs.mkdtempSync(path.join(dir, "tier-"));
    const poolDir = empty();
    fs.writeFileSync(path.join(poolDir, "config.yaml"), "budget: 8\nload_threshold: 1000\n");
    const storage = new InMemoryStorage();
    const loader = new Loader(
      bundled,
      empty(),
      project ?? empty(),
      project === undefined ? undefined : trustStoreFor(path.join(project, "coding.yaml")),
    );
    const executor = new Executor(new Pool(poolDir), path.join(dir, "runs"), undefined, 10);
    return { engine: new Engine(storage, loader, executor), storage };
  };

  /** Run `coding` up to the self-written multi-file state: its `done` is the way to the review. */
  const written = async (context: Record<string, string> = {}, over = engineOver()) => {
    const started = await over.engine.start(
      "coding",
      undefined,
      undefined,
      repo,
      undefined,
      context,
    );
    const id = started.sessionId;
    await over.engine.transition(id, "continue");
    await over.engine.transition(id, "multi_self");
    const session = () => over.storage.read(id)!;
    return {
      done: () => over.engine.transition(id, "done"),
      context: () => session().context,
      visited: () => session().history.map(h => h.to),
    };
  };

  it("applies the fixes before the size is measured, and says what it did in one line", async () => {
    write("A.hx", body(80));
    process.env.STUB_FIX = `printf 'class A {\\n\\tvar f0: Int;\\n\\tvar g: Int;\\n}\\n' >A.hx; echo "oracle=$APQ_ORACLE_PARALLEL" >>"$STUB_LOG"`;
    const run = await written();
    const reply = await run.done();
    // 80 added lines size as review_delegate; what is left after the fixes is trivial
    expect(run.visited()).toContain("review_single");
    expect(run.visited()).not.toContain("review_delegate");
    expect(reply.currentStateName).toBe("files");
    expect(calls()).toEqual([
      "lint",
      "./A.hx",
      "--fix",
      "--changed-since",
      git("rev-parse", "HEAD"),
      "oracle=4",
    ]);
    expect(run.context().lint_fix_note).toBe(
      "lint autofix ran before this review: rewrote 1 of 1 changed .hx file(s)",
    );
    // the snapshot is gone with the run
    expect(fs.readdirSync(file(".git/wf-lint-fix"))).toEqual([]);
  });

  describe("nothing to fix: the probe goes on to the review, and no lease is taken", () => {
    const probe = statesOf("coding").lint_fix_probe;
    const route = async (root = "coding") => {
      const result = await new Executor().execute(probe, {
        context: { cwd: repo },
        root_workflow: root,
      });
      return probe.cases![String(result.exit_code)] ?? probe.default;
    };

    beforeEach(() => write("A.hx", body(2)));

    it("leases only the fixing step", () => {
      expect(probe.resource).toBeUndefined();
      expect(statesOf("coding").lint_fix.resource).toEqual({ threads: 4, priority: 1 });
    });

    it("takes a changed .hx with apq and a lint config to the fixes", async () => {
      expect(await route()).toBe("lint_fix");
      fs.rmSync(file("apq.json"));
      write("apqlint.json", "{}\n");
      expect(await route()).toBe("lint_fix");
    });

    it("skips a sub-agent's run", async () => {
      expect(await route("subagent")).toBe("review");
    });

    it("skips a change with no .hx file", async () => {
      git("checkout", "-q", "A.hx");
      write("a.ts", "export {};\n");
      expect(await route()).toBe("review");
    });

    it("skips a project without a lint config", async () => {
      fs.rmSync(file("apq.json"));
      expect(await route()).toBe("review");
    });

    it("skips a host without apq", async () => {
      process.env.PATH = barePath();
      expect(await route()).toBe("review");
    });

    it("skips an apq without --changed-since", async () => {
      fs.writeFileSync(path.join(dir, "bin", "apq"), "#!/bin/sh\necho '  --range <a>:<b>'\n", {
        mode: 0o755,
      });
      expect(await route()).toBe("review");
    });

    it("skips vendored trees", async () => {
      git("checkout", "-q", "A.hx");
      for (const tree of ["vendor", "third_party", "node_modules/x", ".haxelib/x"])
        write(`${tree}/V.hx`, body(1));
      expect(await route()).toBe("review");
    });

    it("skips a cwd outside a repository", async () => {
      fs.rmSync(file(".git"), { recursive: true, force: true });
      expect(await route()).toBe("review");
    });
  });

  it("passes the changed and new .hx files of the repo, not vendored ones", async () => {
    write("A.hx", body(2));
    write("sub dir/New Type.hx", body(1));
    write("-dash.hx", body(1));
    write("vendor/V.hx", body(1));
    write("notes.txt", "x\n");
    const run = await written();
    await run.done();
    const args = calls();
    expect(args.slice(1, args.indexOf("--fix")).sort()).toEqual([
      "./-dash.hx",
      "./A.hx",
      "./sub dir/New Type.hx",
    ]);
    expect(run.context().lint_fix_note).toBe(
      "lint autofix ran before this review: rewrote 0 of 3 changed .hx file(s)",
    );
  });

  it("says what a successful apq run left unfixed", async () => {
    write("A.hx", body(2));
    process.env.STUB_FIX = `echo 'apq lint --fix: compiler oracle b.hxml was excluded — it does not typecheck before any edit (x)'; echo 'apq lint --fix: 0 edit(s) in 0 file(s) over 1 pass(es), 1 file(s) skipped, risky-fix skipped'`;
    const run = await written();
    await run.done();
    expect(run.context().lint_fix_note).toBe(
      "lint autofix ran before this review: rewrote 0 of 1 changed .hx file(s); " +
        "apq skipped 1 file(s), fixing nothing in them; " +
        "a build did not typecheck before the fixes, so its oracle-backed ones did not run",
    );
  });

  it("apq's residue exit keeps the applied fixes and counts what remains", async () => {
    write("A.hx", body(80));
    process.env.STUB_FIX = `printf 'class A {\\n\\tvar f0: Int;\\n\\tvar g: Int;\\n}\\n' >A.hx; echo 'apq lint --fix: 2 finding(s) on lines this run changed' >&2; exit 3`;
    const run = await written();
    await run.done();
    expect(read("A.hx")).toBe("class A {\n\tvar f0: Int;\n\tvar g: Int;\n}\n");
    expect(run.context().lint_fix_note).toBe(
      "lint autofix ran before this review: rewrote 1 of 1 changed .hx file(s); " +
        "2 finding(s) remain on lines the run changed",
    );
    expect(run.visited()).toContain("review_single");
    expect(run.visited()).not.toContain("review_delegate");
  });

  it("a fix round fixes only what changed since its review_base", async () => {
    write("B.hx", body(1));
    git("add", ".");
    git("commit", "-qm", "b");
    write("A.hx", body(2));
    write("old.hx", body(1));
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(file("old.hx"), past, past);
    const base = git("stash", "create");
    write("B.hx", body(3));
    write("new.hx", body(1));
    const run = await written({ review_base: base });
    await run.done();
    expect(calls()).toEqual(["lint", "./B.hx", "./new.hx", "--fix", "--changed-since", base]);
  });

  it("a failing apq leaves the files whole, says so and goes on to the review", async () => {
    write("A.hx", body(80));
    process.env.STUB_FIX = `echo broken >A.hx; echo half >A.hx.apq-tmp; echo 'class N {}' >N.hx; echo 'apq: the build failed'; exit 1`;
    const run = await written();
    await run.done();
    expect(read("A.hx")).toBe(body(80));
    expect(fs.existsSync(file("A.hx.apq-tmp"))).toBe(false);
    expect(run.context().lint_fix_note).toBe(
      "lint autofix did NOT run: apq lint --fix failed (exit 1: apq: the build failed); " +
        "files are as before it; new since the run started, check them: N.hx",
    );
    expect(run.visited()).toContain("review_delegate");
  });

  it("a run cut by its limit is put back by the next state, which says so", async () => {
    write("A.hx", body(80));
    const marker = path.join(dir, "writing");
    process.env.STUB_MARKER = marker;
    process.env.STUB_FIX = `echo unverified >A.hx; : >"$STUB_MARKER"; exec sleep 60`;
    const limit = statesOf("coding").lint_fix.timeout!;
    // three builds of an oracle that needs ten minutes
    expect(limit).toBeGreaterThanOrEqual(3 * 600_000);
    const run = await written();
    const clock = manualClock();
    try {
      const done = run.done();
      await until(() => fs.existsSync(marker));
      clock.advance(limit + 1);
      await done;
    } finally {
      clock.restore();
      delete process.env.STUB_MARKER;
    }
    expect(read("A.hx")).toBe(body(80));
    expect(run.visited()).toEqual(expect.arrayContaining(["lint_fix_cut", "review_delegate"]));
    expect(run.context().lint_fix_note).toBe(
      "lint autofix did NOT run: cut by its time limit or killed; files are as before it",
    );
  });

  it("an interrupted run's snapshot is put back before the step runs again", async () => {
    write("A.hx", body(3));
    const state = statesOf("coding").lint_fix;
    const vars = { context: { cwd: repo }, root_workflow: "coding" };
    process.env.STUB_FIX = `echo unverified >A.hx; kill -9 $PPID`;
    expect((await new Executor().execute(state, vars)).success).toBe(false);
    expect(read("A.hx")).toBe("unverified\n");
    process.env.STUB_FIX = "";
    expect((await new Executor().execute(state, vars)).success).toBe(true);
    expect(read("A.hx")).toBe(body(3));
  });

  it("only lint_fix states lead into `review`, the same ones in `coding` and `bug-fix`", () => {
    const fixStates = ["lint_fix_probe", "lint_fix", "lint_fix_cut"];
    for (const workflow of ["coding", "bug-fix"]) {
      const states = statesOf(workflow);
      const into = Object.entries(states).filter(([, state]) =>
        [
          ...Object.values(state.transitions ?? {}),
          ...Object.values(state.cases ?? {}),
          state.default,
          state.on_success,
          state.on_error,
          state.on_complete,
          state.on_fail,
        ].includes("review"),
      );
      expect(
        into.map(([name]) => name),
        workflow,
      ).toEqual(fixStates);
      for (const name of fixStates)
        expect({ ...states[name], station: undefined }, `${workflow}.${name}`).toEqual({
          ...statesOf("coding")[name],
          station: undefined,
        });
    }
  });

  it("a project heir that overrides `review` is still reached through the fixes", async () => {
    write("A.hx", body(2));
    const project = fs.mkdtempSync(path.join(dir, "project-"));
    fs.writeFileSync(
      path.join(project, "coding.yaml"),
      stringify({
        name: "coding",
        extends: "coding",
        states: { review: { prompt: "our own review", transitions: { ok: "verify" } } },
      }),
    );
    const run = await written({}, engineOver(TEMPLATES, project));
    const reply = await run.done();
    expect(reply.currentStateName).toBe("review");
    expect(reply.prompt).toContain("our own review");
    expect(calls()).toContain("--fix");
  });
});
