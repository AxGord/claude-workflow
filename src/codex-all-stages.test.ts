import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordLimit } from "./codex.js";
import { UNKNOWN_RESET_WAIT_SEC, parseCodexArgs, waitPlan } from "./codex-cli.js";
import {
  CLAUDE_ONLY_STAGES,
  type LimitOf,
  applyModelTable,
  codexStagesLine,
  recordStagesUsed,
  withDefaultCodexRows,
} from "./model-table.js";
import { projectCodexWhenAllLimited } from "./project-settings.js";
import { parseQueue, planPick } from "./queue.js";
import { formatStatus } from "./tools.js";
import { cleanupDir, createTestEngine, isolatePoolDir } from "./test-helpers.js";
import type { ModelTable } from "./types.js";

// ENG-CODEX-ALL-STAGES: a task opted in to Codex runs EVERY stage of its workflow's model_table on Codex; settings
// `codex.when_all_limited: wait` holds a stage whose accounts are all limited until the earliest reset instead of
// running it on Claude, and admits no new Codex task meanwhile; a status line names the stages that ran on each.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const opus = (upto: number, effort: "medium" | "high" = "high") => ({
  upto,
  model: "opus",
  effort,
});

/** The anyparse slice-pipeline model_table: every stage on opus, stages beyond plan/execute/fix/review. */
const SLICE_PIPELINE: ModelTable = {
  stages: {
    recon: [opus(10, "medium")],
    split: [opus(10)],
    review: [opus(3), opus(6), opus(10)],
    review_verify: [opus(10)],
    plan: [opus(3), opus(6), opus(10)],
    execute: [opus(3), opus(6), opus(10)],
    fix: [opus(3), opus(6), opus(10)],
  },
};

const dirs: string[] = [];
let pool = { dir: "", restore: (): void => {} };
beforeEach(() => {
  pool = isolatePoolDir();
});
afterEach(() => {
  pool.restore();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

/** A throwaway project (a `.git` directory) with the given `settings.local.json`. */
function project(local?: object): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-all-stages-")));
  dirs.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
  if (local !== undefined)
    fs.writeFileSync(
      path.join(root, ".claude", "workflows", "settings.local.json"),
      JSON.stringify(local),
    );
  return root;
}

const ACCOUNTS = { w1: "~/.w1", w2: "~/.w2" };
const WAIT = { codex: { accounts: ACCOUNTS, when_all_limited: "wait" } };
const SOON = "2100-01-01T00:00:00.000Z";
const LATER = "2100-06-01T00:00:00.000Z";
const limit = (account: string, resets_at: string) =>
  recordLimit(pool.dir, { account, reason: "usage limit", resets_at, at: "2026-12-06T00:00:00Z" });

const opted = (extra: Record<string, unknown> = {}) => ({
  difficulty: 5,
  executor: "codex",
  ...extra,
});
const CHANGED = new Set(["difficulty", "executor"]);

describe("an opted-in task runs every model_table stage on Codex", () => {
  it("gives recon, split and review_verify a Codex model, not opus", () => {
    const table = withDefaultCodexRows(SLICE_PIPELINE, "codex-w1");
    const out = applyModelTable(opted(), table, {}, CHANGED)!.context;
    const ran = Object.fromEntries(
      Object.keys(SLICE_PIPELINE.stages!).map(s => [s, out[`model_${s}`]]),
    );
    expect(ran).toEqual(
      Object.fromEntries(
        Object.keys(SLICE_PIPELINE.stages!).map(s => [s, expect.stringMatching(/^codex:/)]),
      ),
    );
  });

  it("covers a stage name no engine list knows, with the difficulty bands and the table's row as fallback", () => {
    const t = withDefaultCodexRows(
      { stages: { execute: [opus(10)], triage_2: [opus(5), opus(10)] } },
      "a",
    );
    expect(t.stages!.triage_2.map(r => [r.upto, r.model, r.fallback?.model])).toEqual([
      [3, "codex:gpt-6.1-terra", "opus"],
      [5, "codex:gpt-6.2-sol", "opus"],
      [6, "codex:gpt-6.2-sol", "opus"],
      [10, "codex:gpt-6.2-astra", "opus"],
    ]);
    // no stage is Claude-only: a stage that cannot run as Codex would be named here with its reason
    expect([...CLAUDE_ONLY_STAGES]).toEqual([]);
  });

  it("covers every stage of the committed workflows' tables that have no Codex row of their own", () => {
    for (const file of fs
      .readdirSync(path.join(ROOT, "templates"))
      .filter(f => f.endsWith(".yaml"))) {
      const wf = parse(fs.readFileSync(path.join(ROOT, "templates", file), "utf8")) as {
        model_table?: ModelTable;
      };
      if (!wf.model_table?.stages) continue;
      const t = withDefaultCodexRows(wf.model_table, "a");
      for (const [name, rows] of Object.entries(t.stages!))
        expect(
          rows.every(r => r.model.startsWith("codex:")),
          `${file} ${name}`,
        ).toBe(true);
    }
  });
});

describe("codex.when_all_limited", () => {
  const table = withDefaultCodexRows(SLICE_PIPELINE, ["w1", "w2"]);
  const limited =
    (...names: string[]): LimitOf =>
    a =>
      names.includes(a) ? { resets_at: a === "w1" ? LATER : SOON } : undefined;

  it("is `claude` unless the settings say `wait`, and refuses another word", () => {
    expect(projectCodexWhenAllLimited(project())).toBe("claude");
    expect(projectCodexWhenAllLimited(project({ codex: { accounts: ACCOUNTS } }))).toBe("claude");
    expect(projectCodexWhenAllLimited(project(WAIT))).toBe("wait");
    expect(() =>
      projectCodexWhenAllLimited(
        project({ codex: { accounts: ACCOUNTS, when_all_limited: "later" } }),
      ),
    ).toThrow(/when_all_limited/);
  });

  it("claude mode: every account limited runs the Claude rows, as before", () => {
    const out = applyModelTable(opted(), table, {}, CHANGED, undefined, limited("w1", "w2"))!;
    for (const s of Object.keys(SLICE_PIPELINE.stages!)) {
      expect(out.context[`model_${s}`], s).toBe("opus");
      expect(out.context[`account_${s}`], s).toBeUndefined();
      expect(out.context[`wait_until_${s}`], s).toBeUndefined();
    }
    expect(out.context.wait_until).toBeUndefined();
  });

  it("wait mode: every account limited never yields a Claude row; the stage names the earliest reset", () => {
    const out = applyModelTable(
      opted(),
      table,
      {},
      CHANGED,
      undefined,
      limited("w1", "w2"),
      "wait",
    )!;
    for (const s of Object.keys(SLICE_PIPELINE.stages!)) {
      expect(out.context[`model_${s}`], s).toMatch(/^codex:/);
      expect(out.context[`account_${s}`], s).toBe("w2");
      expect(out.context[`accounts_${s}`], s).toBe("w1,w2");
      expect(out.context[`wait_until_${s}`], s).toBe(SOON);
    }
    expect(out.context.model).toMatch(/^codex:/);
    expect(out.context.wait_until).toBe(SOON);
    expect(out.note).toContain(`waits for Codex until ${SOON}`);
  });

  it("wait mode: one account still usable runs on it, with no wait key", () => {
    const out = applyModelTable(opted(), table, {}, CHANGED, undefined, limited("w1"), "wait")!;
    expect(out.context.account_recon).toBe("w2");
    expect(out.context.wait_until_recon).toBeUndefined();
  });

  it("wait mode resumes Codex on the first account once the reset has passed", () => {
    const waiting = applyModelTable(
      opted(),
      table,
      {},
      CHANGED,
      undefined,
      limited("w1", "w2"),
      "wait",
    )!.context;
    const after = applyModelTable(
      waiting,
      table,
      {},
      new Set(),
      undefined,
      limited(),
      "wait",
    )!.context;
    expect(after.account_split).toBe("w1");
    expect(after.model_split).toMatch(/^codex:/);
    expect(after.wait_until_split).toBeUndefined();
    expect(after.wait_until).toBeUndefined();
  });

  it("a task that did not opt in runs Claude in either mode", () => {
    const out = applyModelTable(
      { difficulty: 5 },
      table,
      {},
      new Set(["difficulty"]),
      undefined,
      limited("w1", "w2"),
      "wait",
    )!.context;
    expect(out.model_recon).toBe("opus");
    expect(out.wait_until_recon).toBeUndefined();
  });
});

describe("the dispatcher admits no new Codex task while every account is limited (wait)", () => {
  const queue = (dir: string) =>
    parseQueue(
      "batch_size: 5\ntasks:\n" +
        "  - {id: C, status: pending, difficulty: 3, executor: codex, touches: [a.ts], repo: /tmp/wf-repo}\n" +
        "  - {id: P, status: pending, difficulty: 3, touches: [b.ts], repo: /tmp/wf-repo}\n",
      path.join(dir, ".claude", "batch", "q.yaml"),
    );
  const ids = (dir: string) => planPick(queue(dir)).admitted.map(a => a.id);

  it("holds the Codex line, admits the Claude one, and admits again after the reset or in claude mode", () => {
    const dir = project(WAIT);
    expect(ids(dir)).toEqual(["C", "P"]);
    limit("w1", SOON);
    expect(ids(dir)).toEqual(["C", "P"]);
    limit("w2", LATER);
    const r = planPick(queue(dir));
    expect(r.admitted.map(a => a.id)).toEqual(["P"]);
    expect(r.reasons.find(x => x.id === "C")!.why).toContain(`until ${SOON}`);
    recordLimit(pool.dir, {
      account: "w2",
      reason: "usage limit",
      resets_at: "2000-01-01T00:00:00.000Z",
      at: "2000-01-01T00:00:00Z",
    });
    expect(ids(dir)).toEqual(["C", "P"]);
    const claude = project({ codex: { accounts: ACCOUNTS } });
    limit("w2", LATER);
    expect(ids(claude)).toEqual(["C", "P"]);
  });
});

describe("the status line of stages on Codex and on Claude", () => {
  it("names the stages of an opted-in task by where each ran", () => {
    const ctx = {
      executor: "codex",
      stages_first: {
        recon: { model: "codex:gpt-6.2-sol", effort: "high" },
        review_verify: { model: "opus", effort: "high" },
      },
    };
    expect(codexStagesLine(ctx)).toBe("CODEX STAGES: on Codex: recon; ON CLAUDE: review_verify");
    expect(codexStagesLine({ ...ctx, executor: "claude" })).toBeUndefined();
    expect(codexStagesLine({ executor: "codex" })).toBeUndefined();
  });

  it("a Claude run after a Codex run of the same stage shows, and so does an executor_fallback", () => {
    const codexRow = { model_review: "codex:gpt-6.2-sol", effort_review: "high" };
    const afterCodex = recordStagesUsed({ executor: "codex", ...codexRow }, ["review"])!;
    expect(codexStagesLine(afterCodex)).toBe("CODEX STAGES: on Codex: review; on Claude: none");
    // the fallback re-derived the row: the stage's next run is on Claude
    const afterClaude = recordStagesUsed(
      { ...afterCodex, model_review: "opus", executor_fallback: "codex w1 usage limit" },
      ["review"],
    )!;
    expect(codexStagesLine(afterClaude)).toBe(
      "CODEX STAGES: on Codex: review; ON CLAUDE: review (executor_fallback: codex w1 usage limit)",
    );
    // with the fallback set and no Claude run recorded yet it is still not "on Claude: none"
    expect(codexStagesLine({ ...afterCodex, executor_fallback: "w1 limit" })).toBe(
      "CODEX STAGES: on Codex: review; ON CLAUDE: every stage after the fallback (executor_fallback: w1 limit)",
    );
    // a second run on the same executor records nothing new
    expect(recordStagesUsed(afterClaude, ["review"])).toBeNull();
  });

  it("status prints it for the session's own context", async () => {
    const TASK = {
      initial: "claim",
      model_table: SLICE_PIPELINE,
      states: {
        claim: {
          prompt: "{{context.model_recon}} {{context.model_split}}",
          transitions: { go: "done" },
        },
        done: { terminal: true, outcome: "complete" },
      },
    };
    const dir = project({ codex: { accounts: { w1: "~/.w1" } } });
    const { engine } = createTestEngine({ task: TASK });
    const s = await engine.start("task", undefined, undefined, dir);
    await engine.setContext(s.sessionId, "executor", "codex");
    await engine.setContext(s.sessionId, "difficulty", 5);
    const status = engine.getStatus(s.sessionId);
    expect(status.codexStages).toBe("CODEX STAGES: on Codex: recon, split; on Claude: none");
    expect(formatStatus(status)).toContain("CODEX STAGES: on Codex: recon, split");
  });
});

describe("wf-codex waits for the earliest reset", () => {
  it("parses --limit-mode (no account) and --wait-reset with --max-wait", () => {
    expect(parseCodexArgs(["--limit-mode"], "/x").limitMode).toBe(true);
    const o = parseCodexArgs(["--wait-reset", "w1,w2", "--max-wait", "60"], "/x");
    expect(o).toMatchObject({ waitReset: true, accounts: ["w1", "w2"], maxWaitSec: 60 });
    expect(() => parseCodexArgs(["--max-wait", "60"], "/x")).toThrow(/--account/);
  });

  it("sleeps to the earliest reset of the chain in ONE call, however far, and --max-wait cuts it", () => {
    const now = Date.parse("2026-12-06T00:00:00Z");
    limit("w1", "2026-12-06T00:10:00.000Z");
    limit("w2", "2026-12-06T00:05:00.000Z");
    const p = waitPlan(pool.dir, ["w1", "w2"], undefined, now);
    expect(p.sleepSec).toBe(300);
    expect(p.line).toContain("w2 resets 2026-12-06T00:05:00.000Z");
    expect(waitPlan(pool.dir, ["w1", "w2"], 120, now).sleepSec).toBe(120);
    limit("w1", "2026-12-14T00:00:00.000Z");
    limit("w2", "2026-12-13T00:00:00.000Z");
    expect(waitPlan(pool.dir, ["w1", "w2"], undefined, now).sleepSec).toBe(7 * 24 * 3600);
  });

  it("an account with no active record has no known reset: the unknown-reset wait, or the sooner recorded one", () => {
    const now = Date.parse("2026-12-06T00:00:00Z");
    limit("w1", "2026-12-06T00:10:00.000Z");
    expect(waitPlan(pool.dir, ["w1", "w3"], undefined, now).sleepSec).toBe(600);
    limit("w1", "2026-12-06T05:00:00.000Z");
    expect(waitPlan(pool.dir, ["w1", "w3"], undefined, now).sleepSec).toBe(UNKNOWN_RESET_WAIT_SEC);
    expect(waitPlan(pool.dir, ["w3"], undefined, now).sleepSec).toBe(UNKNOWN_RESET_WAIT_SEC);
    expect(waitPlan(pool.dir, ["w3"], 60, now).sleepSec).toBe(60);
  });
});

describe("engine-task's limit route", () => {
  type State = {
    command?: string;
    cases?: Record<string, string>;
    default?: string;
    on_success?: string;
    on_error?: string;
    on_timeout?: string;
  };
  const states = (
    parse(fs.readFileSync(path.join(ROOT, ".claude/workflows/engine-task.yaml"), "utf8")) as {
      states: Record<string, State>;
    }
  ).states;

  /** A plugin root whose wf-codex answers `--limit-mode` with `mode`. */
  function run(mode: string): number | null {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-all-stages-plugin-")));
    dirs.push(root);
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(
      path.join(root, "scripts", "wf-codex"),
      `#!/bin/sh\n[ "$1" = --limit-mode ] && echo ${mode}\n`,
      { mode: 0o755 },
    );
    return spawnSync("sh", ["-c", states.codex_limit_mode.command!], {
      env: { PATH: process.env.PATH, WF_PLUGIN_ROOT: root, WT: root },
    }).status;
  }

  it("a limit of every account asks the mode: wait holds the stage, claude takes the fallback path", () => {
    expect(states.codex_result.cases!["76"]).toBe("codex_limit_mode");
    expect(run("wait")).toBe(10);
    expect(run("claude")).toBe(0);
    expect(states.codex_limit_mode.cases).toEqual({ "10": "codex_wait", "0": "codex_limited" });
    expect(states.codex_limit_mode.default).toBe("blocked");
    // the hold reruns the stage, never sets executor_fallback, and a lapsed wait holds again
    expect(states.codex_wait.on_success).toBe("codex_run_mode");
    expect(states.codex_wait.on_timeout).toBe("codex_wait");
    expect(states.codex_wait.command).not.toContain("executor_fallback");
  });
});

describe("engine-task: a hold costs a fixed number of transitions, review_verify has a Codex path", () => {
  type State = {
    type?: string;
    command?: string;
    prompt?: string;
    timeout?: number;
    transitions?: Record<string, string>;
    cases?: Record<string, string>;
    default?: string;
    on_success?: string;
    on_error?: string;
    on_timeout?: string;
    context_set?: Record<string, string>;
    env?: Record<string, string>;
  };
  const wf = parse(
    fs.readFileSync(path.join(ROOT, ".claude/workflows/engine-task.yaml"), "utf8"),
  ) as { max_transitions: number; states: Record<string, State> };
  const states = wf.states;

  it("the hold is one codex_wait visit whatever the distance: a weekly window fits its timeout and the transition cap", () => {
    const week = 7 * 24 * 3600 * 1000;
    expect(states.codex_wait.timeout!).toBeGreaterThan(week);
    expect(states.codex_wait.timeout!).toBeLessThan(2 ** 31);
    // codex_run -> codex_result -> codex_limit_mode -> codex_wait -> codex_run: a round, with the wait one visit of it
    const round = [
      "codex_run_mode",
      "codex_run_wait",
      "codex_result",
      "codex_limit_mode",
      "codex_wait",
    ];
    expect(states.codex_run_wait.on_success).toBe("codex_result");
    expect(states.codex_result.cases!["76"]).toBe("codex_limit_mode");
    expect(states.codex_limit_mode.cases!["10"]).toBe("codex_wait");
    expect(states.codex_wait.on_success).toBe("codex_run_mode");
    const now = Date.parse("2026-12-06T00:00:00Z");
    limit("w1", "2026-12-13T00:00:00.000Z");
    const plan = waitPlan(pool.dir, ["w1"], undefined, now);
    expect(Math.ceil((plan.sleepSec * 1000) / states.codex_wait.timeout!)).toBe(1);
    expect(round.length * 2).toBeLessThan(wf.max_transitions / 4);
  });

  it("a codex-model review_verify routes to an exec, never to the Agent tool", () => {
    expect(states.review_verify.transitions!.codex).toBe("review_verify_codex");
    expect(states.review_verify.prompt).toContain("starts with `codex:`");
    expect(states.review_verify.prompt).toMatch(/never as an Agent/);
    const start = states.review_verify_codex;
    expect(start.type).toBe("exec");
    expect(start.context_set).toMatchObject({
      codex_stage: "review_verify",
      codex_model: "{{context.model_review_verify}}",
      codex_effort: "{{context.effort_review_verify}}",
      codex_account: "{{context.accounts_review_verify}}",
    });
    expect(start.context_set!.codex_brief).toContain("{{context.review_text}}");
    expect(start.context_set!.codex_brief).toContain("{{context.verify_note}}");
    expect(start.on_success).toBe("codex_run_mode");
    // the stage's run is the read-only reviewer type
    expect(states.codex_run.command).toMatch(
      /review\|review_verify\) set -- --agent-type workflow:reviewer/,
    );
  });

  it("files its answer like a review and allows a Claude rerun only in claude mode", () => {
    const route = (name: string, env: Record<string, string>): number | null =>
      spawnSync("sh", ["-c", states[name].command!], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...env },
      }).status;
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-all-stages-runs-")));
    dirs.push(dir);
    const runs = path.join(dir, "runs.txt");
    fs.writeFileSync(runs, "review_verify codex:gpt-6.2-sol@w1 tokens=5 exit=0\n");
    expect(route("codex_result", { S: "review_verify", RUNS: runs })).toBe(12);
    expect(states.codex_result.cases!["12"]).toBe("review_codex_end");
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.writeFileSync(path.join(dir, "scripts", "wf-codex"), '#!/bin/sh\nprintf "%s\\n" "$MODE"\n', {
      mode: 0o755,
    });
    const env = { S: "review_verify", WF_PLUGIN_ROOT: dir, WT: dir };
    expect(route("codex_back", { ...env, MODE: "claude" })).toBe(13);
    expect(route("codex_back", { ...env, MODE: "wait" })).toBe(1);
    expect(states.codex_back.cases!["13"]).toBe("review_verify_claude");
    // the Claude rerun spawns on the stage's own (now Claude) row and files through review_filed
    expect(states.review_verify_claude.prompt).toContain("model {{context.model_review_verify}}");
    expect(states.review_verify_claude.transitions).toEqual({ filed: "review_filed" });
    // the end reader takes the stage's own last-message file
    expect(states.review_codex_end.env!.LAST).toContain("{{context.codex_stage}}");
    expect(states.review_codex_end.cases!["0"]).toBe("review_codex_lessons");
    expect(states.review_codex_lessons.on_success).toBe("review_filed");
  });
});
