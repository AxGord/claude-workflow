import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { cleanupDir, createFixtureDir, InMemoryStorage } from "./test-helpers.js";

const root = fileURLToPath(new URL("../", import.meta.url));

it("a Codex round reaches the full gate when its sandbox denies the leased test phase", async () => {
  const definition = parse(
    fs.readFileSync(path.join(root, ".claude/workflows/engine-task.yaml"), "utf8"),
  ) as object;
  const workflows = createFixtureDir({ "engine-task": { ...definition, initial: "work" } });
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "wf-worker-check-"));
  // The engine runs on the host. Only the worker's fixture sees the sandbox denial.
  const uptime = vi.spyOn(os, "uptime").mockImplementation(() => process.uptime());

  function executable(file: string, script: string): void {
    fs.writeFileSync(path.join(fixture, file), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }

  try {
    const scripts = path.join(fixture, "scripts");
    const worktree = path.join(fixture, "worktree");
    fs.mkdirSync(scripts);
    fs.mkdirSync(worktree);
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: worktree,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("init", "-b", "master");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    fs.writeFileSync(path.join(worktree, "package.json"), '{"scripts":{"check:static":"fixture"}}');
    fs.writeFileSync(path.join(worktree, "CHANGELOG.md"), "## Unreleased\n");
    git("add", ".");
    git("commit", "-m", "base");
    git("checkout", "-b", "eng/fixture");
    fs.copyFileSync(
      path.join(root, "scripts/check-leased.sh"),
      path.join(scripts, "check-leased.sh"),
    );
    executable("scripts/wf-run", 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"');
    executable(
      "scripts/npm",
      `case "$2" in
        check:static) [ "$IN_CODEX_SANDBOX" != 1 ] || echo 'worker: static check' >> "$FIXTURE/trace";;
        check:tests|check)
          if [ "$IN_CODEX_SANDBOX" = 1 ]; then
            echo 'sandbox: leased check denied with EPERM' >> "$FIXTURE/trace"
            exit 1
          fi
          [ "$(git rev-list --count master..HEAD)" = 1 ] && [ -z "$(git status --porcelain)" ] || exit 2
          echo 'host: full check' >> "$FIXTURE/trace"
          if [ ! -f "$FIXTURE/fixed" ]; then echo 'fixture: a red host test'; exit 1; fi;;
        *) [ "$*" = 'test -- src/<name>.test.ts --configLoader runner --no-cache --maxWorkers 1' ] || exit 2
          echo 'worker: focused test' >> "$FIXTURE/trace";;
      esac`,
    );
    // A deterministic Codex stand-in follows the actual brief's full-check requirement, when present.
    executable(
      "scripts/wf-codex",
      `if [ "$1" = --limit-mode ]; then echo claude; exit 0; fi
      while [ "$#" -gt 0 ]; do
        case "$1" in
          --cwd) cd "$2" || exit 2;;
          --prompt) brief=$2;;
          --last-message) last=$2;;
        esac
        shift 2
      done
      export IN_CODEX_SANDBOX=1
      case "$brief" in
        *'\`npm run check\` green before'*)
          if ! "$FIXTURE/scripts/check-leased.sh"; then
            echo 'The required full check failed before I could commit.' > "$last"
            exit 0
          fi;;
        *'npm run check:static'*'--configLoader runner --no-cache --maxWorkers 1'*)
          npm run check:static && npm test -- 'src/<name>.test.ts' --configLoader runner --no-cache --maxWorkers 1 || exit 1;;
        *) exit 1;;
      esac
      echo 'round' >> CHANGELOG.md
      git add CHANGELOG.md || exit 1
      case "$brief" in
        *'fixture: a red host test'*)
          git commit --amend --no-edit || exit 1
          touch "$FIXTURE/fixed";;
        *) git commit -m 'fixture commit' || exit 1;;
      esac
      echo 'worker: committed' >> "$FIXTURE/trace"
      echo DONE > "$last"
      echo 1`,
    );

    const loader = new Loader(path.join(root, "templates"), workflows, null);
    const executor = new Executor(new Pool(path.join(fixture, "pool")), path.join(fixture, "runs"));
    const execute = executor.execute.bind(executor);
    vi.spyOn(executor, "execute").mockImplementation((state, vars, ctx) =>
      execute(
        {
          ...state,
          env: {
            ...state.env,
            FIXTURE: fixture,
            WF_PLUGIN_ROOT: fixture,
            PATH: `${scripts}:${process.env.PATH ?? ""}`,
          },
        },
        vars,
        ctx,
      ),
    );
    const engine = new Engine(new InMemoryStorage(), loader, executor);
    const start = await engine.start("engine-task", undefined, undefined, fixture, "normal", {
      wt: worktree,
      task: "fixture",
      model: "codex:fixture",
      accounts: "fixture",
    });

    const trace = () => fs.readFileSync(path.join(fixture, "trace"), "utf8").trim().split("\n");
    const checks = [
      "worker: static check",
      "worker: focused test",
      "worker: committed",
      "host: full check",
    ];
    const failed = await engine.transition(start.sessionId, "codex");
    expect({ state: failed.currentStateName, trace: trace() }).toEqual({
      state: "gate_failed",
      trace: checks,
    });
    expect(failed.prompt).toContain("fixture: a red host test");
    const beforeFix = git("rev-parse", "HEAD");
    const round = await engine.transition(start.sessionId, "fix", undefined, {
      fix_cause: "fixture: a red host test",
    });
    expect(round.currentStateName).toBe("gate_fix");
    const fixed = await engine.transition(start.sessionId, "codex_fix");
    expect({ state: fixed.currentStateName, trace: trace() }).toEqual({
      state: "review",
      trace: [...checks, ...checks],
    });
    expect(git("rev-parse", "HEAD")).not.toBe(beforeFix);
    expect(git("rev-list", "--count", "master..HEAD")).toBe("1");
    expect(git("status", "--porcelain")).toBe("");
  } finally {
    uptime.mockRestore();
    cleanupDir(workflows);
    cleanupDir(fixture);
  }
});
