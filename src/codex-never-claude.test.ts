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
import type { ActionResult, CodexChain, StateDefinition } from "./types.js";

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
  readonly defaultBands?: Readonly<Record<string, CodexChain>>;
  readonly fixBands?: Readonly<Record<string, CodexChain>>;
  readonly difficulty?: string;
  readonly script?: string;
  readonly attemptTimeout?: number;
  readonly checkNextStage?: boolean;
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
        states: {
          fixture_route: { prompt: "Fixture", transitions: { run: "repro_route" } },
          ...(fixture.checkNextStage
            ? {
                work_check: {
                  prompt: "Next stage on {{context.model}}",
                  transitions: { next: "work" },
                },
              }
            : {}),
        },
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
      model: MODEL,
      effort: "high",
      account: "missing",
      fallback: "sonnet high",
    };
    fs.writeFileSync(
      path.join(settings, "settings.local.yaml"),
      JSON.stringify({
        codex: {
          accounts,
          on_failure: mode,
          default_bands: fixture.defaultBands,
          stage_bands: fixture.fixBands && { fix: fixture.fixBands },
          default_account: fixture.supported
            ? Object.keys(accounts)
            : failure.accounts === "unknown-default"
              ? "missing"
              : undefined,
        },
        model_table:
          failure.accounts === "unknown"
            ? { [WORKFLOW]: { execute: { "1-10": unknownAccount } } }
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
        'prev=; for arg do [ "$prev" != -m ] || model=$arg; case "$arg" in model_reasoning_effort=*) effort=${arg#*=};; esac; prev=$arg; done',
        'printf "%s %s %s\\n" "${CODEX_HOME##*/}" "$model" "$effort" >> "$FIXTURE_LAUNCHES"',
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
    const poolDir = path.join(dir, "pool");
    vi.stubEnv("WF_POOL_DIR", poolDir);
    const loader = new Loader(path.join(ROOT, "templates"), workflows, null);
    const storage = new InMemoryStorage();
    const newEngine = () =>
      new Engine(storage, loader, new ForegroundExecutor(undefined, path.join(dir, "runs")));
    const engine = newEngine();
    const wt = fixture.missingWorktree ? path.join(dir, "removed") : project;
    const start = await engine.start(WORKFLOW, undefined, undefined, project, undefined, {
      executor: "codex",
      ...(stage === "repro_route" ? {} : { difficulty: fixture.difficulty ?? "5" }),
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
    const model =
      fixture.route === "codex_fix" || stage === "rebase_fix"
        ? start.context.model_fix
        : start.context.model;
    const result = fixture.adoptFallback
      ? (await newEngine().resume(start.sessionId)).status
      : stage === "repro_route"
        ? await engine.transition(start.sessionId, "run")
        : start.currentStateName === stage && String(model).startsWith("codex:")
          ? await engine.transition(start.sessionId, fixture.route ?? "codex")
          : start;
    const choices = fs.existsSync(launches)
      ? fs.readFileSync(launches, "utf8").trim().split("\n")
      : [];
    let nextStage;
    if (fixture.checkNextStage && result.currentStateName === "work_claude") {
      nextStage = await engine.transition(start.sessionId, "check");
    }
    return {
      result,
      nextStage,
      choices,
      launched: choices.map(line => line.split(" ")[0]),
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

it("runs only the limited stage on its Claude row when another entry is incompatible", async () => {
  const { result, nextStage, launched, runLog } = await attemptStage(
    "claude",
    {
      name: "live limit",
      exit: 1,
    },
    {
      supported: { rejected: ["other-model"], worker: ["work-model"] },
      defaultBands: {
        "1-10": [
          { account: "rejected", model: "unavailable" },
          { account: "worker", model: "work-model" },
        ],
      },
      script: `printf '%s\\n' '{"type":"turn.failed","error":{"message":"You have hit your usage limit."}}'; exit 1`,
      checkNextStage: true,
    },
  );
  expect(launched).toEqual(["worker"]);
  expect(result.currentStateName).toBe("work_claude");
  expect(
    result.history.map(entry => entry.to),
    runLog,
  ).toContain("codex_limited");
  expect(result.context).toMatchObject({
    model: "sonnet",
    codex_ran_account: "worker",
    codex_ran_model: "codex:work-model",
  });
  expect(result.context.codex_fell_back).toContain("worker reset not reported");
  expect(result.context.codex_fell_back).not.toContain("rejected");
  expect(result.context.executor_fallback).toBeUndefined();
  expect(nextStage?.context.model).toMatch(/^codex:/);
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
    const shared = path.join(settings, "settings.yaml");
    const local = path.join(settings, "settings.local.yaml");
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

it.each(["wait", "claude"] as const)(
  "launches the next configured account with its own model and effort after a limit in %s mode",
  async mode => {
    const { result, choices, runLog } = await attemptStage(mode, EXIT_77, {
      stage: "repro",
      difficulty: "3",
      supported: { personal: ["personal-model"], worker: ["work-model", "hard-model"] },
      defaultBands: {
        "1-3": [
          { account: "personal", model: "personal-model" },
          { account: "worker", model: "work-model", effort: "medium" },
        ],
        "4-10": [{ account: "worker", model: "hard-model" }],
      },
      script: `if [ "$(basename "$CODEX_HOME")" = personal ]; then
        echo '{"type":"turn.failed","error":{"message":"You have hit your usage limit."}}'
        exit 1
      fi
      ${WRITE_REPRO_ANSWER}`,
    });
    expect(choices).toEqual(['personal personal-model "high"', 'worker work-model "medium"']);
    expect(result.currentStateName).toBe("repro_stop");
    expect(result.context).toMatchObject({
      codex_ran_stage: "repro",
      codex_ran_account: "worker",
      codex_ran_model: "codex:work-model",
      tokens_codex: "0",
    });
    expect(runLog).toContain("codex:personal-model/high@personal exit 76");
    expect(runLog).toContain("repro codex:work-model@worker tokens=0 exit=0");
  },
);

it.each(["wait", "claude"] as const)(
  "skips cached and runtime model rejections within a configured band in %s mode",
  async mode => {
    const { result, choices, runLog } = await attemptStage(mode, EXIT_77, {
      stage: "repro",
      supported: { cached: ["other-model"], rejected: null, worker: ["work-model"] },
      defaultBands: {
        "1-10": [
          { account: "cached", model: "cached-model" },
          { account: "rejected", model: "rejected-model" },
          { account: "worker", model: "work-model" },
        ],
      },
      script: `if [ "$(basename "$CODEX_HOME")" = rejected ]; then
        echo '{"type":"turn.failed","error":{"code":"model_not_found"}}'
        exit 1
      fi
      ${WRITE_REPRO_ANSWER}`,
    });
    expect(choices).toEqual(['rejected rejected-model "high"', 'worker work-model "high"']);
    expect(result.currentStateName).toBe("repro_stop");
    expect(result.context).toMatchObject({
      codex_ran_account: "worker",
      codex_ran_model: "codex:work-model",
    });
    expect(runLog).toContain(
      "skipping cached: model cached-model is absent from models_cache.json",
    );
    expect(runLog).toContain("skipping rejected: model_not_found");
    expect(runLog).toContain("repro codex:work-model@worker tokens=0 exit=0");
  },
);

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
  const attemptTimeout = 5;
  const { result, launched, runLog } = await attemptStage("wait", EXIT_77, {
    stage: "repro",
    supported: { timed: null, worker: null },
    attemptTimeout,
    script: `if [ "$(basename "$CODEX_HOME")" = timed ]; then exec sleep 60; fi
    ${WRITE_REPRO_ANSWER}`,
  });
  expect(launched, runLog).toEqual(["timed", "timed", "worker"]);
  expect(runLog).toContain(
    `timed attempt 2/2 failed: Codex exited 124: wf-run: run timed out after ${attemptTimeout}s`,
  );
  expect(result.currentStateName).toBe("repro_stop");
}, 60_000);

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

it("launches the fix round with its own configured chain and falls back on the fix row", async () => {
  const execute = { account: "worker", model: "execute-model", effort: "low" } as const;
  const fix = { account: "repair", model: "fix-model", effort: "medium" } as const;
  const { result, choices } = await attemptStage("claude", EXIT_77, {
    route: "codex_fix",
    difficulty: "10",
    supported: { worker: null, repair: null },
    defaultBands: { "1-10": [execute] },
    fixBands: { "1-10": [fix] },
  });
  expect(choices).toEqual(['repair fix-model "medium"']);
  expect(result.context).toMatchObject({
    codex_stage: "fix",
    codex_model: "codex:fix-model",
    codex_effort: "medium",
    codex_account: "repair",
    codex_chain: JSON.stringify([fix]),
  });
  expect(result.currentStateName).toBe("fix_claude");
  expect(result.prompt).toContain("model opus, effort high");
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

// The orphan is a shell that polls until the fixture directory is removed. The old orphan,
// `(sleep 6; echo survived > marker)`, wrote its marker whenever its sleep ended, killed or not:
// a cleanup that killed the sleep a moment before the shell wrote it, and the retry read the
// marker as an uncleaned child (the gate failure took 2.2 s, no six seconds had passed). Now only
// the reap can end the orphan, and a killed sleep does not. `sleeperFirst` kills the orphan's
// sleep before the crash, as that cleanup order does: the orphan acknowledges the interruption
// (`interrupted`) and must then start another round (`beat`), else the attempt fails before it crashes.
it.each([
  { name: "inherited pipes", pipes: "inherited", sleeperFirst: false },
  { name: "closed pipes", pipes: "closed", sleeperFirst: false },
  { name: "its sleep killed first", pipes: "inherited", sleeperFirst: true },
])("reaps a crashed attempt's child with $name before retry", async ({ pipes, sleeperFirst }) => {
  const { result, launched, runLog } = await attemptStage("wait", EXIT_77, {
    stage: "repro",
    script: `pidfile="$FIXTURE_LAUNCHES.pid"
    home=$(dirname "$FIXTURE_LAUNCHES")
    if [ ! -f "$pidfile" ]; then
      (while [ -d "$home" ]; do : > "$pidfile.beat"; sleep 0.2 || : > "$pidfile.interrupted"; done) ${pipes === "closed" ? ">/dev/null 2>&1" : ""} &
      orphan=$!
      echo "$orphan" > "$pidfile"
      ${
        sleeperFirst
          ? `n=0
      until [ -e "$pidfile.interrupted" ]; do
        [ "$n" -lt 200 ] || { echo "its sleep was never interrupted" >&2; exit 2; }
        sleeper=$(pgrep -P "$orphan")
        [ -z "$sleeper" ] || kill -KILL $sleeper 2>/dev/null
        n=$((n + 1)); sleep 0.05
      done
      rm -f "$pidfile.beat"
      n=0
      until [ -e "$pidfile.beat" ]; do
        [ "$n" -lt 100 ] || { echo "orphan ended with its sleep" >&2; exit 1; }
        n=$((n + 1)); sleep 0.05
      done`
          : ""
      }
      kill -KILL "$$"
    fi
    pid=$(cat "$pidfile")
    # A killed orphan can remain visible until the host collects its exit status.
    stat=$(ps -o stat= -p "$pid" 2>/dev/null)
    case "$stat" in
      *Z*) ;;
      *) if kill -0 "$pid" 2>/dev/null; then
        echo "previous child $pid still alive (ps state: \${stat:-unavailable})" >&2
        exit 1
      fi ;;
    esac
    ${WRITE_REPRO_ANSWER}`,
  });
  expect(launched, runLog).toEqual(["worker", "worker"]);
  expect(result.currentStateName, runLog).toBe("repro_stop");
  expect(runLog).toContain("attempt 1/2 failed: Codex exited 137");
});
