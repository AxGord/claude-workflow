import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import { projectCodexWhenAllLimited } from "./project-settings.js";
import type { WhenAllLimited } from "./model-table.js";
import { cleanupDir, InMemoryStorage, removeTempPlugin, tempPlugin } from "./test-helpers.js";
import type { ActionResult, StateDefinition } from "./types.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const WORKFLOW = "engine-task-at-work";
const MODEL = "codex:gpt-6.2-sol";

interface Failure {
  readonly name: string;
  readonly exit: number;
  readonly message?: string;
  readonly accounts?: "empty" | "unknown" | "unknown-default" | "refused-home";
  readonly reason?: string;
}

const EXIT_77: Failure = { name: "exit 77", exit: 77, reason: "Codex exited 77" };
const FAILURES: Failure[] = [
  EXIT_77,
  { name: "no final message on exit 0", exit: 0, reason: "no usable final message" },
  {
    name: "unsupported model",
    exit: 1,
    reason: "skipping worker:",
    message: "The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account",
  },
  { name: "unknown row account", exit: 77, accounts: "unknown", reason: 'codex account "missing"' },
  {
    name: "unknown default account",
    exit: 77,
    accounts: "unknown-default",
    reason: 'codex account "missing"',
  },
  {
    name: "empty account configuration",
    exit: 77,
    accounts: "empty",
    reason: "empty Codex account chain",
  },
  {
    name: "refused account home",
    exit: 77,
    accounts: "refused-home",
    reason: "interactive default home",
  },
];

// Run the actual exec commands via the temporary plugin build. The foreground run does not
// need a boot timestamp for recovery, which may be unavailable in the test sandbox.
class ForegroundExecutor extends Executor {
  override execute(
    state: StateDefinition,
    vars: Record<string, unknown>,
    ctx?: ExecContext,
  ): Promise<ActionResult> {
    return super.execute(
      { ...state, env: { ...state.env, WF_PLUGIN_ROOT: tempPlugin() } },
      vars,
      ctx && { ...ctx, onDetached: undefined },
    );
  }
}

afterAll(removeTempPlugin);
afterEach(() => vi.unstubAllEnvs());

interface Fixture {
  readonly stage?: "work" | "repro" | "repro_route" | "review" | "review_verify" | "rebase_fix";
  readonly route?: "codex" | "codex_fix";
  readonly supported?: Readonly<Record<string, readonly string[] | null>>;
  readonly script?: string;
  readonly attemptTimeout?: number;
  readonly stickyFallback?: string;
  readonly missingWorktree?: boolean;
  readonly adoptFallback?: boolean;
}

async function attemptStage(mode: WhenAllLimited, failure: Failure, fixture: Fixture = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-failure-")));
  try {
    const project = path.join(dir, "project");
    const settings = path.join(project, ".claude", "workflows");
    const workflows = path.join(dir, "workflows");
    const home = path.join(dir, "worker");
    const stage = fixture.stage ?? "work";
    for (const folder of [settings, workflows, home, path.join(project, ".git")])
      fs.mkdirSync(folder, { recursive: true });
    const workflow = fs.readFileSync(
      path.join(ROOT, ".claude", "workflows", "engine-task.yaml"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(workflows, "engine-task.yaml"),
      fixture.attemptTimeout === undefined
        ? workflow
        : workflow.replace(
            '--account "$A"',
            `--account "$A" --attempt-timeout ${fixture.attemptTimeout}`,
          ),
    );
    // Start at the real stage entry without running queue claim or worktree setup.
    fs.writeFileSync(
      path.join(workflows, `${WORKFLOW}.yaml`),
      JSON.stringify({
        name: WORKFLOW,
        extends: "engine-task",
        initial: stage === "repro_route" ? "fixture_route" : stage,
        states: { fixture_route: { prompt: "Fixture", transitions: { run: "repro_route" } } },
      }),
    );
    const accounts = fixture.supported
      ? Object.fromEntries(
          Object.entries(fixture.supported).map(([name, models]) => {
            const accountHome = path.join(dir, name);
            fs.mkdirSync(accountHome, { recursive: true });
            if (models)
              fs.writeFileSync(
                path.join(accountHome, "models_cache.json"),
                JSON.stringify({ models: models.map(slug => ({ slug })) }),
              );
            return [name, accountHome];
          }),
        )
      : failure.accounts === "empty"
        ? {}
        : { worker: failure.accounts === "refused-home" ? "~/.codex" : home };
    const unknownAccount = {
      upto: 10,
      model: MODEL,
      effort: "high",
      account: "missing",
      fallback: { model: "sonnet", effort: "high" },
    };
    fs.writeFileSync(
      path.join(settings, "settings.local.json"),
      JSON.stringify({
        codex: {
          accounts,
          on_failure: mode,
          default_account: fixture.supported
            ? Object.keys(accounts)
            : failure.accounts === "unknown-default"
              ? "missing"
              : undefined,
        },
        model_table:
          failure.accounts === "unknown"
            ? { [WORKFLOW]: { execute: [unknownAccount] } }
            : undefined,
      }),
    );

    if (stage === "review" || stage === "review_verify") {
      execFileSync("git", ["init", "-q"], { cwd: project });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-qm",
          "base",
          "--allow-empty",
        ],
        { cwd: project },
      );
    }
    const bin = path.join(dir, "codex");
    const launches = path.join(dir, "launches");
    fs.writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'printf "%s\\n" "${CODEX_HOME##*/}" >> "$FIXTURE_LAUNCHES"',
        fixture.script ??
          `[ -z "$FIXTURE_ERROR" ] || printf '%s\\n' "$FIXTURE_ERROR" >&2\nexit ${failure.exit}`,
        "",
      ].join("\n"),
      {
        mode: 0o755,
      },
    );
    vi.stubEnv("WF_CODEX_BIN", bin);
    vi.stubEnv("FIXTURE_LAUNCHES", launches);
    vi.stubEnv("FIXTURE_ERROR", failure.message ?? "");
    vi.stubEnv("WF_POOL_DIR", path.join(dir, "pool"));

    const loader = new Loader(path.join(ROOT, "templates"), workflows, null);
    const storage = new InMemoryStorage();
    const newEngine = () =>
      new Engine(storage, loader, new ForegroundExecutor(undefined, path.join(dir, "runs")));
    const engine = newEngine();
    const wt = fixture.missingWorktree ? path.join(dir, "removed") : project;
    const start = await engine.start(WORKFLOW, undefined, undefined, project, undefined, {
      executor: "codex",
      ...(stage === "repro_route" ? {} : { difficulty: "5" }),
      review_class: "light",
      task: "CODEX-FAILURE",
      wt,
      ...(fixture.stickyFallback !== undefined
        ? { executor_fallback: fixture.stickyFallback }
        : {}),
    });
    // A previous server finished codex_back while Claude fallback was allowed, then
    // stopped before writing the transition. Resume takes over that real exit file.
    if (fixture.adoptFallback) {
      const session = storage.read(start.sessionId)!;
      const frame = session.active_frame;
      const rc = path.join(dir, "saved.rc");
      const out = path.join(dir, "saved.out");
      const err = path.join(dir, "saved.err");
      fs.writeFileSync(rc, "11");
      fs.writeFileSync(out, "");
      fs.writeFileSync(err, "");
      await storage.write(start.sessionId, {
        ...session,
        stack: session.stack.map((f, i) =>
          i === frame ? { ...f, current_state: "codex_back" } : f,
        ),
        context: { ...session.context, codex_stage: "execute", codex_fell_back: "saved failure" },
        running_exec: {
          state: "codex_back",
          frame,
          pgid: 0,
          rc,
          out,
          err,
          started_at: new Date().toISOString(),
          boot_ms: 0,
        },
        suspended_at: new Date().toISOString(),
      });
    }
    const result = fixture.adoptFallback
      ? (await newEngine().resume(start.sessionId)).status
      : stage === "repro_route"
        ? await engine.transition(start.sessionId, "run")
        : start.currentStateName === stage && String(start.context.model).startsWith("codex:")
          ? await engine.transition(start.sessionId, fixture.route ?? "codex")
          : start;
    return {
      result,
      launched: fs.existsSync(launches) ? fs.readFileSync(launches, "utf8").trim().split("\n") : [],
      runLog: result.history.some(
        entry => entry.to === "codex_run" || entry.to === "codex_run_wait",
      )
        ? fs.readFileSync(path.join(`${wt}-logs`, `codex-runs-${start.sessionId}.txt`), "utf8")
        : "",
    };
  } finally {
    cleanupDir(dir);
  }
}

it.each(FAILURES)("keeps the execute stage off Claude in wait mode after $name", async failure => {
  const { result, launched } = await attemptStage("wait", failure);
  expect(result.history.filter(entry => entry.to?.endsWith("_claude"))).toEqual([]);
  expect(result.currentStateName).toBe("blocked");
  expect(result.context.model).toMatch(/^codex:/);
  expect(result.context.executor_fallback).toBeUndefined();
  expect(result.prompt).toContain("NEEDS-PARENT");
  expect(result.prompt).toContain(failure.reason);
  expect(launched).toHaveLength(failure.accounts ? 0 : failure.message ? 1 : 2);
});

it("keeps the Claude fallback in claude mode", async () => {
  const { result, launched } = await attemptStage("claude", EXIT_77);
  expect(result.currentStateName).toBe("work_claude");
  expect(result.context.model).toBe("sonnet");
  expect(launched).toEqual(["worker"]);
});

it("blocks an opted-in line with no difficulty before a stage can use its Claude row", async () => {
  const { result, launched } = await attemptStage("wait", EXIT_77, { stage: "repro_route" });
  expect(result.currentStateName).toBe("blocked");
  expect(result.prompt).toContain("Codex wait mode requires a difficulty from 1 to 10");
  expect(launched).toEqual([]);
});

it("uses the local failure mode over either settings spelling", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-mode-")));
  try {
    const settings = path.join(dir, ".claude", "workflows");
    fs.mkdirSync(settings, { recursive: true });
    const shared = path.join(settings, "settings.json");
    const local = path.join(settings, "settings.local.json");
    fs.writeFileSync(shared, JSON.stringify({ codex: { on_failure: "claude" } }));
    fs.writeFileSync(local, JSON.stringify({ codex: { when_all_limited: "wait" } }));
    expect(projectCodexWhenAllLimited(dir)).toBe("wait");
    fs.writeFileSync(
      local,
      JSON.stringify({ codex: { on_failure: "claude", when_all_limited: "wait" } }),
    );
    expect(projectCodexWhenAllLimited(dir)).toBe("claude");
  } finally {
    cleanupDir(dir);
  }
});

const WRITE_REPRO_ANSWER = [
  'while [ "$#" -gt 0 ] && [ "$1" != -o ]; do shift; done',
  'printf "REPRO-NONE fixture\\n" > "$2"',
].join("\n");

it("skips a cached mismatch and a model_not_found response in favor of a compatible account", async () => {
  const { result, launched, runLog } = await attemptStage("wait", EXIT_77, {
    stage: "repro",
    supported: { cached: ["other-model"], rejected: null, worker: ["gpt-6.2-sol"] },
    script: `${WRITE_REPRO_ANSWER}
    if [ "$(basename "$CODEX_HOME")" = rejected ]; then
      echo '{"type":"turn.failed","error":{"code":"model_not_found"}}'; exit 0
    fi`,
  });
  expect(launched).toEqual(["rejected", "worker"]);
  expect(runLog).toContain("skipping cached: model gpt-6.2-sol is absent from models_cache.json");
  expect(runLog).toContain("skipping rejected: model_not_found");
  expect(result.currentStateName).toBe("repro_stop");
});

it("bounds timeout retries per account and then runs the same stage on the next one", async () => {
  const { result, launched, runLog } = await attemptStage("wait", EXIT_77, {
    stage: "repro",
    supported: { timed: null, worker: null },
    attemptTimeout: 1,
    script: `if [ "$(basename "$CODEX_HOME")" = timed ]; then exec sleep 60; fi
    ${WRITE_REPRO_ANSWER}`,
  });
  expect(launched).toEqual(["timed", "timed", "worker"]);
  expect(runLog).toContain(
    "timed attempt 2/2 failed: Codex exited 124: wf-run: run timed out after 1s",
  );
  expect(result.currentStateName).toBe("repro_stop");
}, 20_000);

it.each([
  { stage: "repro", reason: "missing reproduction verdict" },
  { stage: "review", reason: "missing review verdict" },
  { stage: "review_verify", reason: "missing review verdict" },
] as const)(
  "retries an unusable $stage verdict without taking a Claude route",
  async ({ stage, reason }) => {
    const { result, launched } = await attemptStage("wait", EXIT_77, {
      stage,
      script: WRITE_REPRO_ANSWER.replace("REPRO-NONE fixture", "no verdict"),
    });
    expect(launched).toEqual(["worker", "worker"]);
    expect(result.currentStateName).toBe("blocked");
    expect(result.prompt).toContain(reason);
    expect(result.history.filter(entry => entry.to?.endsWith("_claude"))).toEqual([]);
  },
);

it("keeps a fix round on Codex after an earlier Claude fallback was recorded", async () => {
  const { result, launched } = await attemptStage("wait", EXIT_77, {
    route: "codex_fix",
    stickyFallback: "a previous stage failure",
  });
  expect(launched).toEqual(["worker", "worker"]);
  expect(result.currentStateName).toBe("blocked");
  expect(result.context.codex_stage).toBe("fix");
  expect(result.context.executor_fallback).toBeUndefined();
});

it("uses the session project policy when the worktree is missing at launch", async () => {
  const { result, launched } = await attemptStage("wait", EXIT_77, { missingWorktree: true });
  expect(result.currentStateName).toBe("blocked");
  expect(result.history.map(h => h.to)).toContain("codex_failure_policy");
  expect(result.history.map(h => h.to)).not.toContain("codex_fallback");
  expect(launched).toEqual([]);
});

it.each(["wait", "claude"] as const)(
  "rechecks an adopted fallback exit 11 in %s mode",
  async mode => {
    const { result } = await attemptStage(mode, EXIT_77, {
      adoptFallback: true,
      missingWorktree: true,
    });
    expect(result.currentStateName).toBe(mode === "wait" ? "blocked" : "work_claude");
    expect(result.prompt).toContain("saved failure");
  },
);

it.each(["inherited", "closed"])(
  "reaps a crashed attempt's child with %s pipes before retry",
  async pipes => {
    const { result, launched, runLog } = await attemptStage("wait", EXIT_77, {
      stage: "repro",
      script: `pidfile="$FIXTURE_LAUNCHES.pid"
    if [ ! -f "$pidfile" ]; then
      (sleep 6; echo survived > "$pidfile.survived") ${pipes === "closed" ? ">/dev/null 2>&1" : ""} &
      echo "$!" > "$pidfile"
      kill -KILL "$$"
    fi
    if [ -e "$pidfile.survived" ] || kill -0 "$(cat "$pidfile")" 2>/dev/null; then echo "previous child still alive" >&2; exit 1; fi
    ${WRITE_REPRO_ANSWER}`,
    });
    expect(launched).toEqual(["worker", "worker"]);
    expect(result.currentStateName).toBe("repro_stop");
    expect(runLog).toContain("attempt 1/2 failed: Codex exited 137");
  },
);
