import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "./template.js";
import { Loader } from "./loader.js";
import { chooseStages, hasCodexRows, withDefaultCodexRows } from "./model-table.js";
import { TrustStore } from "./trust.js";
import { Engine } from "./engine.js";
import { Executor, bootTimeMs } from "./executor.js";
import { Pool } from "./pool.js";
import { Storage } from "./storage.js";
import { cleanupDir, createTestEngine, createTestLoader, isolatePoolDir } from "./test-helpers.js";

// ENG-ENGINE-TASK-CODEX-ROWS: engine-task runs its repro, work, fix and review stages on Codex for a line with
// `executor: codex` (the engine's default Codex rows, no account in the committed YAML), and a failed run, a run with
// no final message or a usage limit reruns the stage on its Claude row. The REAL states of the REAL engine-task.yaml run.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, ".claude/workflows/engine-task.yaml");

type State = {
  max_visits?: number;
  command?: string;
  prompt?: string;
  transitions?: Record<string, string>;
  cases?: Record<string, string>;
  default?: string;
  timeout?: number;
  on_success?: string;
  on_error?: string;
  on_timeout?: string;
  context_set?: Record<string, string>;
  env?: Record<string, string>;
};
const def = parse(fs.readFileSync(FILE, "utf8")) as {
  states: Record<string, State>;
  model_table: { escalate: { work: number } };
};
const states = def.states;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-et-codex-")));
  dirs.push(d);
  return d;
};

function sh(name: string, env: Record<string, string>): { status: number | null; out: string } {
  const r = spawnSync("sh", ["-c", states[name].command!], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  return { status: r.status, out: r.stdout };
}

const CODEX_STATES = [
  "repro_codex",
  "work_codex",
  "fix_codex",
  "gate_fix_codex",
  "land_fix_codex",
  "rebase_codex",
  "review_codex",
  "codex_run_mode",
  "codex_run_wait",
  "codex_run",
  "codex_result",
  "codex_limited",
  "codex_failure_policy",
  "codex_fallback",
  "codex_back",
  "repro_claude",
  "work_claude",
  "fix_claude",
  "gate_fix_claude",
  "land_fix_claude",
  "review_claude",
  "repro_codex_end",
  "work_codex_end",
  "review_codex_end",
  "review_codex_lessons",
  "review_verify_codex",
  "review_verify_claude",
  "codex_limit_mode",
  "codex_wait",
];

describe("engine-task's Codex path: wiring", () => {
  it("sets the driver cap and budgets every ordinary review and fallback round", () => {
    expect(states.project_prepare.context_set?.max_fixes).toBe("4");
    expect(states.work.max_visits).toBe(4);
    expect(def.model_table.escalate.work).toBe(4);
    expect(states.review.max_visits).toBe(4);
    expect(states.review_verify.max_visits).toBe(3);
    expect(states.fix_claude.max_visits).toBe(3);
    expect(states.review_claude.max_visits).toBe(4);
    expect(states.review_verify_claude.max_visits).toBe(3);
    expect(states.parent_review.max_visits).toBe(4);
    expect(states.parent_review_exhausted.command).toContain("four review visits");
    expect(states.review.prompt).toContain("fourth review FIXES");
  });

  it("every route out of a Codex state names a state that exists, and the stages have an entry", () => {
    for (const name of CODEX_STATES) {
      const s = states[name];
      expect(s, name).toBeDefined();
      const targets = [
        s.on_success,
        s.on_error,
        s.on_timeout,
        s.default,
        ...Object.values(s.cases ?? {}),
      ].filter((t): t is string => t !== undefined);
      for (const t of targets) expect(states[t], `${name} -> ${t}`).toBeDefined();
    }
    expect(states.repro.transitions!.codex).toBe("repro_codex");
    expect(states.work.transitions).toMatchObject({ codex: "work_codex", codex_fix: "fix_codex" });
    expect(states.work_unready.transitions!.codex_fix).toBe("fix_codex");
    expect(states.review.transitions!.codex).toBe("review_codex");
    expect(states.rebase_fix.transitions!.codex).toBe("rebase_codex");
  });

  it("the committed YAML names no Codex model and no account: the engine's default table does", () => {
    const text = fs.readFileSync(FILE, "utf8");
    expect(text).not.toMatch(/codex-w\d|codex:gpt|\.codex-/);
    const loader = new Loader(
      path.join(ROOT, "templates"),
      tmp(),
      path.join(ROOT, ".claude/workflows"),
      TrustStore.describeOnly(),
    );
    const table = loader.get("engine-task")!.model_table!;
    expect(hasCodexRows(table)).toBe(false);
    const codex = chooseStages(withDefaultCodexRows(table, "acct"), 5, {}, true);
    expect(codex.execute).toMatchObject({ model: "codex:gpt-6.2-sol", account: "acct" });
    expect(codex.review).toMatchObject({ model: "codex:gpt-6.2-sol" });
    expect(codex.fix).toMatchObject({ model: "codex:gpt-6.2-sol" });
    expect(codex.review_verify).toMatchObject({ model: "codex:gpt-6.2-sol", account: "acct" });
  });

  it("the local settings file (the Codex account) is git-ignored, the workflow itself is tracked", () => {
    const ignored = (file: string): number | null =>
      spawnSync("git", ["check-ignore", "-q", file], { cwd: ROOT }).status;
    expect(ignored(".claude/workflows/settings.local.yaml")).toBe(0);
    expect(ignored(".claude/workflows/engine-task.yaml")).toBe(1);
  });

  it("renders a Codex rebase brief with the conflict and sandbox checks after a previous fix", () => {
    const context = {
      wt: "/fixture/worktree",
      branch: "eng/fixture",
      fix_cause: "The previous caller required `npm run check` green before committing.",
    };
    let route = states.rebase_fix.transitions!.codex;
    while (route !== "codex_run_mode") {
      const state = states[route];
      const values = Object.entries(state.context_set!).map(([key, value]) => [
        key,
        render(value, { context }),
      ]);
      Object.assign(context, Object.fromEntries(values));
      route = state.on_success!;
    }
    const { codex_brief: brief } = context as typeof context & { codex_brief: string };
    expect(brief).toContain("Rebase eng/fixture onto master in /fixture/worktree");
    expect(brief).toMatch(/both master and the reviewed branch/);
    expect(brief).toContain("npm run check:static");
    expect(brief).toContain("--configLoader runner --no-cache --maxWorkers 1");
    expect(brief).not.toMatch(/check-leased\.sh|`npm run check`/);
  });

  it("a rebase supplies its cause to the same fix brief and fix model", () => {
    const brief = states.work_codex.context_set!.codex_brief;
    expect(states.fix_codex.context_set!.codex_brief).toBe(brief);
    expect(states.rebase_codex.on_success).toBe("fix_codex");
    expect(brief).toContain("{{context.fix_cause}}");
    expect(states.fix_codex.context_set!.codex_model).toBe("{{context.model_fix}}");
    expect(states.work_codex.context_set!.codex_model).toBe("{{context.model}}");
    expect(states.review_codex.context_set!.codex_model).toBe("{{context.review_model}}");
  });
});

describe("engine-task's Codex path: codex_run", () => {
  /** A plugin root whose wf-codex writes `--last-message`, prints tokens and exits as told. */
  function plugin(script: string): { root: string; wt: string; env: Record<string, string> } {
    const base = tmp();
    const root = path.join(base, "plugin");
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(root, "scripts", "wf-codex"), `#!/bin/sh\n${script}\n`, {
      mode: 0o755,
    });
    const wt = path.join(base, "wt");
    fs.mkdirSync(wt);
    return {
      root,
      wt,
      env: {
        WF_PLUGIN_ROOT: root,
        A: "acct",
        M: "codex:gpt-x",
        E: "high",
        S: "execute",
        WT: wt,
        RUNS: `${wt}-logs/codex-runs-s1.txt`,
        BRIEF: "the brief",
      },
    };
  }
  const WRITES_LAST = `
    while [ $# -gt 0 ]; do
      case "$1" in --last-message) f=$2;; --result) r=$2;; esac
      shift
    done
    echo '{"model":"codex:gpt-x","account":"acct"}' > "$r"
    echo DONE > "$f"
    echo 1234
  `;
  const runs = (env: Record<string, string>): string => fs.readFileSync(env.RUNS, "utf8");

  it("a run that writes its final message is recorded with its tokens and goes to the reader", () => {
    const p = plugin(WRITES_LAST);
    const r = sh("codex_run", p.env);
    expect(r.out).toBe("1234\nacct\ncodex:gpt-x\n\n\n");
    expect(runs(p.env)).toBe("execute codex:gpt-x@acct tokens=1234 exit=0\n");
    expect(sh("codex_result", p.env).status).toBe(11);
    expect(sh("codex_result", { ...p.env, S: "review" }).status).toBe(12);
    expect(sh("codex_result", { ...p.env, S: "repro" }).status).toBe(10);
  });

  it("a run that ends 0 with no final message is a failed run, and a usage limit is its own exit", () => {
    const none = plugin("echo 55");
    expect(sh("codex_run", none.env).out).toBe("55\n\n\n\n\n");
    expect(runs(none.env)).toContain("exit=77");
    expect(sh("codex_result", none.env).status).toBe(77);
    const limit = plugin('echo "codex acct usage limit until X"; exit 76');
    sh("codex_run", limit.env);
    expect(runs(limit.env)).toContain("exit=76");
    expect(sh("codex_result", limit.env).status).toBe(76);
    const crash = plugin("exit 3");
    sh("codex_run", crash.env);
    expect(runs(crash.env)).toContain("exit=77");
  });

  it("gives only wait mode the extended retry budget and keeps the three-hour Claude fallback deadline", () => {
    for (const [mode, name, deadline] of [
      ["claude", "codex_run", 10800000],
      ["wait", "codex_run_wait", 2147483647],
    ] as const) {
      const p = plugin(`echo ${mode}`);
      const route = sh("codex_run_mode", p.env);
      expect(states.codex_run_mode.cases![String(route.status)]).toBe(name);
      expect(states[name].timeout).toBe(deadline);
    }
    expect(states.codex_run.command).not.toMatch(/--(?:attempt|wait)-timeout/);
  });

  it("a review run is the read-only reviewer type, a worker's is not", () => {
    const args = plugin(
      'printf "%s\\n" "$@" > "$0.args"; while [ $# -gt 0 ]; do case "$1" in --last-message) f=$2;; esac; shift; done; echo x > "$f"; echo 1',
    );
    sh("codex_run", { ...args.env, S: "review" });
    const log = path.join(args.root, "scripts", "wf-codex.args");
    expect(fs.readFileSync(log, "utf8")).toContain("--agent-type\nworkflow:reviewer");
    sh("codex_run", args.env);
    expect(fs.readFileSync(log, "utf8")).not.toContain("workflow:reviewer");
  });

  it.each([
    { reset: "2100-01-01T14:25:00.000Z", allLimited: true },
    { reset: "", allLimited: true },
    { reset: "2100-01-01T14:25:00.000Z", allLimited: false },
  ])(
    "passes only a complete attempt's reset to the wait state ($reset, all limited: $allLimited)",
    ({ reset, allLimited }) => {
      const p = plugin(`
        if [ "$1" = --wait-reset ]; then printf 'called with %s\\n' "$2"; exit 0; fi
        for arg in "$@"; do if [ "$arg" = "Reply OK." ]; then echo probe >&2; exit 0; fi; done
        while [ $# -gt 0 ] && [ "$1" != --result ]; do shift; done
        printf '%s\\n' '${JSON.stringify({
          all_accounts_limited: allLimited,
          limit: { resets_at: reset || undefined },
          limit_answers: [
            { account: "first", resets_at: reset || undefined },
            { account: "second" },
          ],
          tokens: { total: 3 },
        })}' > "$2"
        exit 76
      `);
      const env = { ...p.env, A: "first,second" };
      const answers = `first ${reset || "reset not reported"}, second reset not reported`;
      const retryAt = allLimited ? reset : "";
      const retry = !allLimited
        ? "some entries did not report a limit"
        : retryAt
          ? `retry ${retryAt}`
          : "no reset reported";
      const line = `codex limit wait: execute — ${answers}; ${retry}`;
      expect(sh("codex_run", env).out).toBe(`3\n\n\n${retryAt}\n${line}\n`);
      expect(states.codex_run.context_set).toMatchObject({
        codex_retry_at: "{{stdout_lines.3}}",
        codex_limit_wait: "{{stdout_lines.4}}",
      });
      const waitEnv = { ...env, RESET: retryAt, LIMIT_WAIT: line };
      const waited = sh("codex_wait", waitEnv);
      expect(waited.status).toBe(allLimited ? 0 : 1);
      const [notice, ...rest] = waited.out.trimEnd().split("\n");
      expect(notice).toMatch(
        new RegExp(
          `^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}; next probe or retry \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
        ),
      );
      if (allLimited) expect(rest.join("\n")).toMatch(/^called with /);
      else expect(rest).toEqual([]);
      expect(sh("codex_limited", waitEnv).out.trim()).toBe(
        `Codex usage limits: execute — ${answers}`,
      );
    },
  );

  it("logs the last published launch if the CLI dies before returning its result", () => {
    const p = plugin(`
      while [ $# -gt 0 ] && [ "$1" != --result ]; do shift; done
      echo '{"running":true,"model":"codex:later","account":"second"}' > "$2"
      exit 137
    `);
    const env = { ...p.env, A: "first,second" };
    expect(sh("codex_run", env).out).toBe("0\nsecond\ncodex:later\n\n\n");
    expect(runs(env)).toBe("execute codex:later@second tokens=? exit=killed\n");
  });

  it("the run creates writable artifact directories and the worker brief keeps checks in the foreground", () => {
    const p = plugin(
      'printf "%s\\n" "$@" > "$0.args"; while [ $# -gt 0 ]; do case "$1" in --last-message) f=$2;; esac; shift; done; echo x > "$f"; echo 1',
    );
    sh("codex_run", p.env);
    const argv = fs.readFileSync(path.join(p.root, "scripts", "wf-codex.args"), "utf8").split("\n");
    const roots = argv.flatMap((a, i) => (a === "--add-dir" ? [argv[i + 1]] : []));
    expect(roots).toEqual([`${p.wt}-logs`, `${p.wt}.log`, `${p.wt}-browsers`]);
    const brief = states.work_codex.context_set!.codex_brief;
    expect(brief).toContain("Wait for checks and probes in the foreground");
    expect(brief).toContain("{{context.wt}}-browsers");
    for (const dir of [`${p.wt}.log`, `${p.wt}-browsers`])
      expect(fs.statSync(dir).isDirectory()).toBe(true);
  });

  it.each(["wait", "claude"])(
    "recovers the launched pair when a later entry is killed in %s mode",
    mode => {
      const p = plugin(`echo ${mode}`);
      const env = { ...p.env, A: "first,second" };
      fs.mkdirSync(`${p.wt}-logs`);
      fs.writeFileSync(
        `${env.RUNS}.result.json`,
        JSON.stringify({ account: "second", model: "codex:later" }),
      );
      sh("codex_failure_policy", env);
      expect(runs(env)).toContain("execute codex:later@second tokens=? exit=killed\n");
      expect(fs.existsSync(`${env.RUNS}.result.json`)).toBe(false);
    },
  );

  it("the fallback records itself and reruns the stage in a state of its own, never a visit of work, review or repro", () => {
    const p = plugin(WRITES_LAST);
    const env = { ...p.env, RUNS: `${p.wt}-logs/runs.txt`, WHY: "why" };
    fs.mkdirSync(`${p.wt}-logs`, { recursive: true });
    fs.writeFileSync(`${env.RUNS}.open`, "execute m@a\n");
    expect(sh("codex_fallback", env).out).toBe("why\n");
    expect(fs.readFileSync(env.RUNS, "utf8")).toBe(
      "execute m@a tokens=? exit=killed\nfallback: why\n",
    );
    const mode = plugin("echo claude");
    const back = (S: string): number | null => sh("codex_back", { ...mode.env, S }).status;
    expect([back("repro"), back("execute"), back("fix"), back("review")]).toEqual([10, 11, 14, 12]);
    expect(states.codex_back.cases).toEqual({
      "10": "repro_claude",
      "11": "work_claude",
      "12": "review_claude",
      "13": "review_verify_claude",
      "14": "fix_claude",
      "15": "gate_fix_claude",
      "16": "land_fix_claude",
    });
    // each Claude rerun hands the Codex brief to a fresh agent and leaves by the route its stage's own state takes
    for (const name of [
      "repro_claude",
      "work_claude",
      "fix_claude",
      "gate_fix_claude",
      "land_fix_claude",
      "review_claude",
      "review_verify_claude",
    ])
      expect(states[name].prompt).toContain("{{context.codex_brief}}");
    expect(states.work_claude.transitions).toEqual({ check: "work_check", blocked: "blocked" });
    expect(states.review_claude.transitions).toEqual({ filed: "review_filed" });
    expect(states.repro_claude.transitions).toEqual({
      check: "repro_check",
      not_reproduced: "repro_stop",
    });
  });
});

describe("engine-task's Codex path: reading the answer", () => {
  const write = (name: string, text: string): string => {
    const f = path.join(tmp(), name);
    fs.writeFileSync(f, text);
    return f;
  };

  it("the reproducer's last line names the test, or stops the line, or reruns on Claude", () => {
    const run = (text: string) => sh("repro_codex_end", { LAST: write("r.md", text) });
    expect(run("did it\nREPRO-READY test=src/x.test.ts\n")).toEqual({
      status: 0,
      out: "src/x.test.ts",
    });
    expect(run("REPRO-UNTESTABLE\n").status).toBe(10);
    expect(run("REPRO-NONE I ran npm test\n")).toMatchObject({
      status: 20,
      out: "REPRO-NONE I ran npm test\n",
    });
    expect(run("REPRO-READY\n").status).toBe(11);
    expect(run("no verdict at all\n").status).toBe(11);
  });

  it("the worker's lesson records are the LESSONS line, empty when it has none", () => {
    const run = (text: string) => sh("work_codex_end", { LAST: write("w.md", text) }).out;
    expect(run('report\nLESSONS: {"lessons":[]}\nDONE\n')).toBe('{"lessons":[]}');
    expect(run("report\nDONE\n")).toBe("");
  });

  it("a review is filed whole when it carries a verdict line, else the stage reruns on Claude", () => {
    const run = (text: string) => sh("review_codex_end", { LAST: write("v.md", text) });
    expect(run("all good\nMERGE\n")).toEqual({ status: 0, out: "all good\nMERGE\n" });
    expect(run("FIXES:\n1. pin it\n").status).toBe(0);
    expect(run("I think it is fine, MERGE\n").status).toBe(0);
    expect(run("looks fine to me\n").status).toBe(11);
    expect(
      sh("review_codex_lessons", { LAST: write("l.md", 'x\nLESSONS: {"a":1}\nMERGE\n') }).out,
    ).toBe('{"a":1}');
  });
});

describe("engine-task's Codex wait after restart", () => {
  beforeEach(() => {
    // This fixture owns every recorded child. Keep the boot clock deterministic
    // when the process can start children but cannot query host uptime.
    const uptime = vi.spyOn(os, "uptime").mockReturnValue(3600);
    const { restore: restorePool } = isolatePoolDir();
    return () => {
      restorePool();
      uptime.mockRestore();
    };
  });

  it.each(["legacy pending", "legacy sleeper", "no reset reported"])(
    "recovers %s using the current workflow",
    async scenario => {
      const dir = tmp();
      const executor = new Executor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
      const fixture = createTestEngine({
        "engine-task": {
          initial: "start",
          states: {
            start: { prompt: "Start", transitions: { wait: "codex_wait" } },
            codex_wait: states.codex_wait,
            codex_run_mode: { prompt: "Retry the chain", transitions: { done: "end" } },
            blocked: { prompt: "{{stdout}}", transitions: { done: "end" } },
            end: { terminal: true },
          },
        },
      });
      dirs.push(fixture.dir);
      const child =
        scenario === "legacy sleeper"
          ? spawn("sleep", ["10"], { cwd: dir, detached: true, stdio: "ignore" })
          : undefined;
      const exited = child && once(child, "exit");
      try {
        const { sessionId } = await fixture.engine.start("engine-task", undefined, undefined, dir);
        const saved = fixture.storage.read(sessionId)!;
        const at = new Date().toISOString();
        const line = "codex limit wait: execute — first reset not reported; no reset reported";
        await fixture.storage.write(sessionId, {
          ...saved,
          stack: [{ ...saved.stack[0], current_state: "codex_wait" }],
          context: {
            ...saved.context,
            ...(scenario === "no reset reported"
              ? { codex_retry_at: "", codex_limit_wait: line }
              : {}),
          },
          pending_action: { frame: 0, state: "codex_wait", at },
          running_exec: child && {
            frame: 0,
            state: "codex_wait",
            pgid: child.pid!,
            started_at: at,
            boot_ms: bootTimeMs(),
            rc: path.join(dir, "old.rc"),
            out: path.join(dir, "old.out"),
            err: path.join(dir, "old.err"),
          },
        });
        const restarted = new Engine(fixture.storage, fixture.loader, executor);
        const status = child
          ? (await restarted.resume(sessionId)).status
          : await restarted.adoptOrphanedExec(sessionId);
        if (exited) expect(await exited).toEqual([null, "SIGTERM"]);
        if (scenario === "no reset reported") {
          expect(status?.currentStateName).toBe("blocked");
          expect(status?.prompt).toContain(line);
        } else {
          expect(status?.currentStateName).toBe("codex_run_mode");
        }
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      }
    },
  );

  it("retries a finished legacy sleeper after interruption before its replacement starts", async () => {
    const { dir, loader } = createTestLoader({
      "engine-task": {
        initial: "start",
        states: {
          start: { prompt: "Start", transitions: { wait: "codex_wait" } },
          codex_wait: { type: "exec", command: "true", on_success: "retry", on_error: "end" },
          retry: { prompt: "Retry the chain", transitions: { done: "end" } },
          end: { terminal: true },
        },
      },
    });
    dirs.push(dir);
    const storage = new Storage(path.join(dir, "sessions"));
    const executor = new Executor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
    const engine = new Engine(storage, loader, executor);
    const { sessionId } = await engine.start("engine-task", undefined, undefined, dir);
    const saved = storage.read(sessionId)!;
    const at = new Date().toISOString();
    const pending = { frame: 0, state: "codex_wait", at };
    const run = {
      frame: pending.frame,
      state: pending.state,
      pgid: 2_000_000_000,
      started_at: at,
      boot_ms: bootTimeMs(),
      rc: path.join(dir, "old.rc"),
      out: path.join(dir, "old.out"),
      err: path.join(dir, "old.err"),
    };
    fs.writeFileSync(run.rc, "0\n");
    await storage.write(sessionId, {
      ...saved,
      stack: [{ ...saved.stack[0], current_state: "codex_wait" }],
      pending_action: pending,
      running_exec: run,
    });

    const interrupted = new Error("interrupted before replacement");
    let checkpoint: typeof saved | undefined;
    vi.spyOn(executor, "execute").mockImplementationOnce(() => {
      expect(fs.existsSync(run.rc)).toBe(false);
      checkpoint = storage.read(sessionId)!;
      return Promise.reject(interrupted);
    });
    const adopt = vi.spyOn(executor, "adopt");
    await expect(new Engine(storage, loader, executor).resume(sessionId)).rejects.toThrow(
      interrupted,
    );
    expect(checkpoint?.pending_action).toMatchObject(pending);
    expect(checkpoint?.running_exec).toBeUndefined();

    // Restore the disk state at interruption, before exception handling ran.
    await storage.write(sessionId, checkpoint!);
    const restarted = new Engine(storage, loader, executor);
    expect(restarted.orphanedStep(sessionId)).toBe("rerun");
    expect((await restarted.adoptOrphanedExec(sessionId))?.currentStateName).toBe("retry");
    expect(adopt).toHaveBeenCalledOnce();
  });

  it("passes exit 76 stdout to the documented fallback even with stale context", async () => {
    const docs = fs.readFileSync(path.join(ROOT, "docs/queue.md"), "utf8");
    const example = docs
      .split("**Claude fallback wiring**")[1]
      .split("```yaml\n")[1]
      .split("```")[0];
    const sample = parse(example) as Record<string, State>;
    const { engine, storage, dir } = createTestEngine({
      task: {
        initial: "execute_codex",
        states: {
          execute_codex: { ...sample.execute_codex, command: "echo current-limit; exit 76" },
          execute_limited: sample.execute_limited,
          execute_claude: {
            prompt: "{{context.codex_fell_back}}",
            transitions: { done: "worker_end" },
          },
          worker_end: { terminal: true },
        },
      },
    });
    dirs.push(dir);
    const status = await engine.start("task", undefined, undefined, dir, undefined, {
      codex_run_out: "old-limit",
    });
    expect(storage.read(status.sessionId)?.context.codex_fell_back).toBe("current-limit\n\n");
  });
});
