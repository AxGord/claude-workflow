import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it, vi } from "vitest";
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
    take: (name: string, set?: Record<string, string>) => ReturnType<Engine["transition"]>;
    wt: string;
  }) => Promise<void>,
  workCheckExits: number[] = [],
  options: { landFailure?: string; ordinaryFallbacks?: number; rebaseConflict?: boolean } = {},
) {
  const scratch = mkdtempSync(join(tmpdir(), "wf-parent-rulings-"));
  try {
    const workflows = join(scratch, "workflows");
    const bin = join(scratch, "bin");
    const batch = join(scratch, "batch");
    for (const dir of [workflows, bin, batch]) mkdirSync(dir);
    const workflow = join(workflows, "engine-task.yaml");
    copyFileSync(join(root, ".claude/workflows/engine-task.yaml"), workflow);
    const queue = join(batch, "queue.yaml");
    writeFileSync(queue, "  - id: T-PARENT-RULINGS\n");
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
      ["review_route", '[ -z "$EXACT" ] || exit 40; printf %s fixture-tip'],
      ["parent_review_route", "printf %s fixture-tip"],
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
      "parent_fix",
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
        task: "T-PARENT-RULINGS",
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
      take: (name, set) => engine.transition(sessionId, name, undefined, set),
      wt: join(scratch, "worktree"),
    });
  } finally {
    cleanupDir(scratch);
  }
}

const fixes = "FIXES:\n1. Correct the fixture.\n2. Also rewrite the unrelated module.";
const ruling = "Item 2 is out of scope: the brief does not name that module.";

// Drives a task to `blocked` on its fourth review FIXES, then takes `parent_fix` with a parent ruling.
async function toParentFix(
  t: Parameters<Parameters<typeof withTask>[1]>[0],
): ReturnType<Engine["transition"]> {
  for (let round = 0; round < 3; round += 1) {
    expect((await t.check()).currentStateName).toBe("review");
    expect((await t.file(fixes)).currentStateName).toBe("work");
  }
  expect((await t.check()).currentStateName).toBe("review");
  expect((await t.file(fixes)).currentStateName).toBe("blocked");
  return t.take("parent_fix", { parent_fix_brief: ruling });
}

it("publishes a parent ruling to the reviewer's decisions.md", async () => {
  await withTask([0, 0, 0, 0], async t => {
    await toParentFix(t);
    const decisions = join(`${t.wt}-logs`, "decisions.md");
    expect(existsSync(decisions)).toBe(true);
    const text = readFileSync(decisions, "utf8");
    expect(text).toContain(`decision: ${ruling}`);
    expect(text).toContain("why: parent");
  });
});

it("replaces a lone no-rulings line with the ruling", async () => {
  await withTask([0, 0, 0, 0], async t => {
    const decisions = join(`${t.wt}-logs`, "decisions.md");
    mkdirSync(`${t.wt}-logs`, { recursive: true });
    writeFileSync(decisions, "no parent rulings\n");
    await toParentFix(t);
    const text = readFileSync(decisions, "utf8");
    expect(text).not.toContain("no parent rulings");
    expect(text).toContain(`decision: ${ruling}`);
  });
});

type Command = {
  command: string;
  env?: Record<string, string>;
};
const yamlStates = parse(
  readFileSync(join(root, ".claude/workflows/engine-task.yaml"), "utf8"),
) as {
  states: Record<string, Command & { prompt?: string; context_set?: Record<string, string> }>;
};

// Runs a state's own command with its env keys given values by `env` (the template placeholders are the engine's).
function runState(name: string, env: Record<string, string>, git = "", seed?: string) {
  const scratch = mkdtempSync(join(tmpdir(), "wf-parent-rulings-cmd-"));
  try {
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${git || "exit 99"}\n`, { mode: 0o755 });
    const wt = join(scratch, "wt");
    mkdirSync(wt);
    const decisions = join(`${wt}-logs`, "decisions.md");
    if (seed !== undefined) {
      mkdirSync(`${wt}-logs`);
      writeFileSync(decisions, seed);
    }
    const result = spawnSync("sh", ["-c", yamlStates.states[name].command], {
      cwd: wt,
      encoding: "utf8",
      env: {
        ...process.env,
        ...Object.fromEntries(Object.keys(yamlStates.states[name].env ?? {}).map(k => [k, ""])),
        PATH: [bin, process.env.PATH].join(delimiter),
        WT: wt,
        ...env,
      },
    });
    return {
      status: result.status,
      stderr: result.stderr,
      decisions: existsSync(decisions) ? readFileSync(decisions, "utf8") : undefined,
    };
  } finally {
    cleanupDir(scratch);
  }
}

it.each([
  ["review_route", { EXACT: "yes" }, 40],
  ["parent_review_route", { APPROVED: "" }, 0],
])("%s publishes `no parent rulings` when no decisions.md exists", (name, env, status) => {
  const run = runState(name, env, 'case "$1" in rev-parse) echo tip;; *) exit 99;; esac');
  expect(run.status).toBe(status);
  expect(run.decisions).toBe("no parent rulings\n");
});

it("the routes leave a ruling the parent wrote untouched", () => {
  const seed = "## parent call\ndecision: keep me\nwhy: parent\n";
  const run = runState("review_route", { EXACT: "yes" }, "exit 99", seed);
  expect(run.status).toBe(40);
  expect(run.decisions).toBe(seed);
});

it("parent_edited_unreviewed appends the parent's ruling after the precheck and clears the key", () => {
  const run = runState("parent_edited_unreviewed", { RULING: ruling });
  expect(run.status).toBe(0);
  expect(run.decisions).toContain(`decision: ${ruling}`);
  expect(run.decisions).toContain("why: parent");
  expect(yamlStates.states.parent_edited_unreviewed.context_set?.parent_ruling).toBe("");
  const none = runState("parent_edited_unreviewed", { RULING: "" });
  expect(none.status).toBe(0);
  expect(none.decisions).toBeUndefined();
});

describe("every reviewer brief says the parent's rulings bind the verdict", () => {
  const binds = /rulings in `?\{\{context\.wt\}\}-logs\/decisions\.md`? bind your verdict/;
  const none = /`no parent rulings` there, or no file, is no finding/;
  const briefs: [string, string][] = [
    ["review prompt", yamlStates.states.review.prompt ?? ""],
    ["review_verify prompt", yamlStates.states.review_verify.prompt ?? ""],
    ["review_codex brief", yamlStates.states.review_codex.context_set?.codex_brief ?? ""],
    [
      "review_verify_codex brief",
      yamlStates.states.review_verify_codex.context_set?.codex_brief ?? "",
    ],
  ];
  it.each(briefs)("%s", (_name, text) => {
    const flat = text.replace(/\s+/g, " ");
    expect(flat).toMatch(binds);
    expect(flat).toMatch(none);
  });
  it("the Claude review prompt says it for the first reviewer and for a re-check", () => {
    const flat = (yamlStates.states.review.prompt ?? "").replace(/\s+/g, " ");
    expect(flat.match(new RegExp(binds.source, "g"))?.length).toBe(2);
  });
});

it("tells the next reviewer that the parent's ruling binds the verdict", async () => {
  await withTask([0, 0, 0, 0, 0], async t => {
    expect((await toParentFix(t)).currentStateName).toBe("fix_claude");
    // The round after the ruling: the reviewer brief of the next review visit.
    const state = await t.take("check");
    const brief = formatStatus(state).replace(/\s+/g, " ");
    expect(state.currentStateName).toBe("parent_review");
    expect(brief).toContain("decisions.md");
    expect(brief).toContain("no parent rulings");
  });
});
