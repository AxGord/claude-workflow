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
  options: {
    landFailure?: string;
    ordinaryFallbacks?: number;
    rebaseConflict?: boolean;
  } = {},
) {
  const scratch = mkdtempSync(join(tmpdir(), "wf-round-cap-"));
  try {
    const workflows = join(scratch, "workflows");
    const bin = join(scratch, "bin");
    const batch = join(scratch, "batch");
    for (const dir of [workflows, bin, batch]) mkdirSync(dir);
    const workflow = join(workflows, "engine-task.yaml");
    copyFileSync(join(root, ".claude/workflows/engine-task.yaml"), workflow);
    const queue = join(batch, "queue.yaml");
    writeFileSync(queue, "  - id: T-ROUND-CAP\n");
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
        task: "T-ROUND-CAP",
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

const reviewFixes = "FIXES:\n1. Correct the fixture.";
const driverTexts = [
  "agents/driver.md",
  "templates/drivers/task-driver.md",
  "templates/skills/wf-yaml-authoring/SKILL.md",
];

it("the engine runs a review round after the third FIXES; the driver texts name no fixed FIXES count", async () => {
  await withTask([0, 0, 0, 0], async ({ check, file }) => {
    let third: Awaited<ReturnType<typeof file>> | undefined;
    for (let round = 1; round <= 3; round += 1) {
      expect((await check()).currentStateName).toBe("review");
      third = await file(reviewFixes);
    }
    // The session stands at a fix state whose prompt runs the round: not the cap (that is the fourth FIXES).
    expect(third!.currentStateName).toBe("work");
    expect(third!.prompt).toContain("Visit 4 of 4");
    expect(third!.prompt).not.toContain("round cap");

    // The driver acts on its own text at that very moment: it must not hand the third FIXES to the parent.
    const hardcoded = driverTexts.filter(f =>
      /\bthird FIXES\b|Nth by context `max_fixes`/iu.test(readFileSync(resolve(root, f), "utf8")),
    );
    expect(hardcoded).toEqual([]);

    // The cap is read from the session: the engine's route or the prompt, in all three texts and the queue doc.
    for (const f of [...driverTexts, "docs/queue.md"]) {
      expect(readFileSync(resolve(root, f), "utf8").replace(/\s+/g, " "), f).toMatch(
        /`reject`(?: or |, )`blocked`/u,
      );
    }
  });
});
