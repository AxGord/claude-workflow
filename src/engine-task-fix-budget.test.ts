import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { render } from "./template.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { formatStatus } from "./tools.js";
import { hashContent, TrustStore } from "./trust.js";

const root = resolve(__dirname, "..");

async function withTask(
  gateExits: number[],
  run: (task: {
    check: () => ReturnType<Engine["transition"]>;
    codexFix: () => ReturnType<Engine["transition"]>;
    fix: (cause?: string) => ReturnType<Engine["transition"]>;
    file: (reviewText: string) => ReturnType<Engine["transition"]>;
    visits: () => Record<string, number>;
  }) => Promise<void>,
  workCheckExits: number[] = [],
  options: { landFailure?: string; ordinaryFallbacks?: number; rebaseConflict?: boolean } = {},
) {
  const scratch = mkdtempSync(join(tmpdir(), "wf-fix-budget-"));
  try {
    const workflows = join(scratch, "workflows");
    const bin = join(scratch, "bin");
    const batch = join(scratch, "batch");
    for (const dir of [workflows, bin, batch]) mkdirSync(dir);
    const workflow = join(workflows, "engine-task.yaml");
    copyFileSync(join(root, ".claude/workflows/engine-task.yaml"), workflow);
    const queue = join(batch, "queue.yaml");
    writeFileSync(queue, "  - id: T-FIX-BUDGET\n");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
case "$1" in
  rev-list) echo 1;;
  status) exit 0;;
  log) echo "fixture commit";;
  *) exit 99;;
esac
`,
      { mode: 0o755 },
    );
    const check = join(bin, "check");
    writeFileSync(
      check,
      `#!/bin/sh
if [ "$CHECK_EXIT" -ne 0 ]; then echo "FAIL fixture.test.ts"; fi
exit "$CHECK_EXIT"
`,
      { mode: 0o755 },
    );

    const scripts = join(scratch, "scripts");
    mkdirSync(scripts);
    writeFileSync(
      join(scripts, "wf-codex"),
      `#!/bin/sh
[ "$1" = --limit-mode ] && { echo claude; exit 0; }
exit 76
`,
      { mode: 0o755 },
    );

    const trust = new TrustStore(join(scratch, "trusted-workflows.json"));
    trust.add(hashContent(readFileSync(workflow)), workflow);
    const loader = new Loader(join(root, "templates"), join(scratch, "global"), workflows, trust);
    const storage = new InMemoryStorage();
    const executor = new Executor(new Pool(join(scratch, "pool")), join(scratch, "exec"));
    const stubbedCommands = new Map([
      ["review_route", "printf %s fixture-tip"],
      [
        "project_land",
        options.rebaseConflict
          ? "exit 5"
          : options.landFailure
            ? 'printf "%s\\n" "$LAND_FAILURE"; exit 1'
            : "echo 'fixture landed'",
      ],
      ["project_rebase", 'printf "%s\\n" "$LAND_FAILURE"; exit 1'],
      ["mark_done", "exit 0"],
      ["lessons_file", "exit 0"],
      ["cleanup", "exit 0"],
    ]);
    const shellStates = new Set([
      "project_gate",
      "review_filed",
      "review_fixes_filed",
      "review_contradiction_merge",
      "fix_codex",
      "gate_fix_codex",
      "land_fix_codex",
      "codex_run_mode",
      "codex_run",
      "codex_result",
      "codex_limit_mode",
      "codex_limited",
      "codex_back",
    ]);

    vi.spyOn(executor, "execute").mockImplementation((state, vars, ctx) => {
      const step = ctx?.step?.split("/").at(-1) ?? "";
      const command =
        step === "work_check"
          ? `exit ${workCheckExits.shift() ?? 0}`
          : (stubbedCommands.get(step) ??
            (shellStates.has(step) ? render(state.command!, vars) : undefined));
      if (command === undefined) throw new Error(`Unexpected action: ${step}`);
      const env = Object.fromEntries(
        Object.entries(state.env ?? {}).map(([key, value]) => [key, render(value, vars)]),
      );
      const result = spawnSync("sh", ["-c", command], {
        cwd: scratch,
        encoding: "utf8",
        env: {
          ...process.env,
          ...env,
          PATH: [bin, process.env.PATH].join(delimiter),
          CHECK: check,
          KEEP: join(root, "scripts/keep-gate-output.mjs"),
          WF_PLUGIN_ROOT: scratch,
          LAND_FAILURE: options.landFailure ?? "",
          CHECK_EXIT: step === "project_gate" ? String(gateExits.shift()) : "",
        },
      });
      if (result.error) throw result.error;
      return Promise.resolve({
        type: "exec",
        success: result.status === 0,
        exit_code: result.status ?? -1,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    });

    const engine = new Engine(storage, loader, executor);
    const { sessionId } = await engine.start(
      "engine-task",
      undefined,
      undefined,
      scratch,
      undefined,
      {
        task: "T-FIX-BUDGET",
        queue_file: queue,
        wt: join(scratch, "worktree"),
      },
    );

    // Begin at the first worker round, after the queue claim and worktree preparation.
    const session = storage.read(sessionId)!;
    await storage.write(sessionId, {
      ...session,
      stack: [
        {
          ...session.stack[0],
          current_state: "work",
          state_visits: {
            work: options.landFailure ? 3 : 1,
            fix_claude: options.ordinaryFallbacks ?? 0,
            ...(options.rebaseConflict ? { rebase_conflict: 2 } : {}),
          },
        },
      ],
    });

    await run({
      check: () => engine.transition(sessionId, "check"),
      codexFix: () => engine.transition(sessionId, "codex_fix"),
      fix: (cause = "FAIL fixture.test.ts") =>
        engine.transition(sessionId, "fix", undefined, {
          fix_cause: cause,
        }),
      file: reviewText =>
        engine.transition(sessionId, "filed", undefined, {
          reviewed_sha: "fixture-tip",
          review_text: reviewText,
        }),
      visits: () => storage.read(sessionId)!.stack[0].state_visits,
    });
  } finally {
    cleanupDir(scratch);
  }
}

const fixes = "FIXES:\n1. Correct the fixture.";

it("can land after two red gates and one review FIXES", async () => {
  await withTask([1, 1, 0, 0], async ({ check, fix, file, visits }) => {
    for (let red = 0; red < 2; red += 1) {
      const failed = await check();
      expect(failed.currentStateName).toBe("gate_failed");
      expect(formatStatus(failed)).toContain("FAIL fixture.test.ts");
      expect(formatStatus(await fix())).toContain("FAIL fixture.test.ts");
    }

    expect((await check()).currentStateName).toBe("review");
    expect((await file(fixes)).currentStateName).toBe("work");
    expect((await check()).currentStateName).toBe("review");
    expect(visits()).toMatchObject({ work: 2, gate_fix: 2 });
    const merge = await file("MERGE");
    expect(merge.currentStateName).toBe("(completed)");
    expect(merge.history.some(entry => entry.to === "done")).toBe(true);
    expect(merge.history.some(entry => entry.to === "blocked")).toBe(false);
  });
});

it("blocks after a fourth red gate", async () => {
  await withTask([1, 1, 1, 1], async ({ check, fix, visits }) => {
    for (let red = 0; red < 3; red += 1) {
      expect((await check()).currentStateName).toBe("gate_failed");
      const round = await fix();
      expect(round.currentStateName).toBe("gate_fix");
      expect(round.prompt).toContain("FAIL fixture.test.ts");
    }
    expect((await check()).currentStateName).toBe("gate_failed");
    expect((await fix()).currentStateName).toBe("blocked");
    expect(visits()).toMatchObject({ work: 1, gate_fix: 3 });
  });
});

it("blocks on a fourth review FIXES after a gate fix", async () => {
  await withTask([1, 0, 0, 0, 0], async ({ check, fix, file, visits }) => {
    expect((await check()).currentStateName).toBe("gate_failed");
    await fix();
    for (const target of ["work", "work", "work", "blocked"]) {
      expect((await check()).currentStateName).toBe("review");
      const result = await file(fixes);
      expect(result.currentStateName).toBe(target);
      if (target === "blocked")
        expect(result.prompt).toContain("round cap: fourth review FIXES (review visit 4)");
    }
    expect(visits()).toMatchObject({ work: 4, gate_fix: 1, review: 4 });
  });
});

it("lands after three review fixes", async () => {
  await withTask([0, 0, 0, 0], async ({ check, file, visits }) => {
    for (let round = 0; round < 3; round += 1) {
      expect((await check()).currentStateName).toBe("review");
      expect((await file(fixes)).currentStateName).toBe("work");
    }
    expect((await check()).currentStateName).toBe("review");
    expect(visits()).toMatchObject({ work: 4, review: 4 });
    expect((await file("MERGE")).currentStateName).toBe("(completed)");
  });
});

it("keeps two worktree readiness retries after a gate fix", async () => {
  await withTask(
    [1],
    async ({ check, fix, visits }) => {
      expect((await check()).currentStateName).toBe("gate_failed");
      await fix();
      for (const target of ["work_unready", "work_unready", "blocked"]) {
        expect((await check()).currentStateName).toBe(target);
      }
      expect(visits()).toMatchObject({ work: 1, gate_fix: 1, work_unready: 2 });
    },
    [0, 3, 3, 3],
  );
});

it.each([
  { cause: "build failed after merge", rebaseConflict: false },
  { cause: "rebase of fixture onto master conflicts", rebaseConflict: true },
])(
  "delivers both landing fixes to Claude after the ordinary fallback budget is exhausted ($cause)",
  async ({ cause, rebaseConflict }) => {
    await withTask(
      [0, 0, 0],
      async ({ check, file, fix, codexFix, visits }) => {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          expect((await check()).currentStateName).toBe("review");
          const failed = await file("MERGE");
          expect(failed.currentStateName).toBe("land_failed");
          expect(failed.prompt).toContain(cause);
          const roundCause = `${cause} (attempt ${attempt})`;
          const round = await fix(roundCause);
          expect(round.currentStateName).toBe("land_fix");
          expect(formatStatus(round)).toContain(roundCause);
          const fallback = await codexFix();
          expect(fallback.currentStateName).toBe("land_fix_claude");
          expect(formatStatus(fallback)).toContain(roundCause);
          expect(visits()).toMatchObject({
            work: 3,
            fix_claude: 2,
            land_fix: attempt,
            land_fix_claude: attempt,
          });
        }
        expect((await check()).currentStateName).toBe("review");
        expect((await file("MERGE")).currentStateName).toBe("land_failed");
        expect((await fix(cause)).currentStateName).toBe("blocked");
      },
      [],
      { landFailure: cause, ordinaryFallbacks: 2, rebaseConflict },
    );
  },
);

it.each([0, 2])(
  "reaches Claude on all three gate fixes after %i ordinary fallbacks",
  async ordinaryFallbacks => {
    await withTask(
      [1, 1, 1, 1],
      async ({ check, fix, codexFix, visits }) => {
        for (let red = 1; red <= 3; red += 1) {
          expect((await check()).currentStateName).toBe("gate_failed");
          const cause = `FAIL fixture.test.ts (round ${red})`;
          expect((await fix(cause)).currentStateName).toBe("gate_fix");
          const fallback = await codexFix();
          expect(fallback.currentStateName).toBe("gate_fix_claude");
          const reply = formatStatus(fallback);
          expect.soft(reply).toContain("Codex usage limits");
          expect.soft(reply).toContain("You are the worker of engine slice T-FIX-BUDGET");
          expect.soft(reply).toContain(cause);
          expect(visits()).toMatchObject({
            work: 1,
            gate_fix: red,
            gate_fix_claude: red,
            fix_claude: ordinaryFallbacks,
          });
        }
        expect((await check()).currentStateName).toBe("gate_failed");
        expect((await fix()).currentStateName).toBe("blocked");
      },
      [],
      { ordinaryFallbacks },
    );
  },
);
