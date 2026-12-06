import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_ONLY_STAGES,
  DEFAULT_CODEX_BANDS,
  chooseModel,
  chooseStages,
  defaultCodexStagesOf,
  hasCodexRows,
  modelTableErrors,
  withDefaultCodexRows,
} from "./model-table.js";
import { projectCodexDefaults, projectDefaultCodexAccounts } from "./project-settings.js";
import { cleanupDir, createTestEngine, isolatePoolDir } from "./test-helpers.js";
import type { ModelTable } from "./types.js";

// ENG-ENGINE-TASK-CODEX-ROWS, ENG-CODEX-ALL-STAGES: the engine ships a default Codex table (by difficulty band, over
// EVERY stage of the workflow's table) for a task that opted in with `executor: codex` whose workflow's table has no Codex row
// of its own. The account is never a default: settings name it, and without one the stages run their Claude rows.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BATCH = (
  parse(fs.readFileSync(path.join(ROOT, "templates", "batch-task.yaml"), "utf8")) as {
    model_table: ModelTable;
  }
).model_table;
const STAGES = ["plan", "execute", "fix", "review", "review_verify"] as const;
const DIFFICULTIES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

// The engine reads a Codex account's usage limit from the pool: never the machine's real one.
let restorePool = (): void => {};
beforeEach(() => {
  restorePool = isolatePoolDir().restore;
});
afterEach(() => restorePool());

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

/** A throwaway project (a `.git` directory) with the given `settings.local.json`. */
function project(local?: object): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-default-codex-")));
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

const ACCOUNT = { codex: { accounts: { "codex-w1": "~/.codex-w1" } } };

describe("the engine's default Codex rows", () => {
  it("lays Codex rows by band over every stage, the table's own row as each fallback", () => {
    const t = withDefaultCodexRows(BATCH, "codex-w1");
    expect(t.stages!.execute).toEqual([
      {
        upto: 3,
        model: "codex:gpt-6.1-terra",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "sonnet", effort: "high" },
      },
      {
        upto: 6,
        model: "codex:gpt-6.2-sol",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "sonnet", effort: "high" },
      },
      {
        upto: 8,
        model: "codex:gpt-6.2-astra",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "opus", effort: "high" },
      },
      {
        upto: 10,
        model: "codex:gpt-6.2-astra",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "opus", effort: "xhigh" },
      },
    ]);
    // `escalate` and the review classes stay the table's: a class entry is a Claude choice
    expect(Object.keys(t.stages!)).toEqual(Object.keys(BATCH.stages!));
    expect(t.escalate).toEqual(BATCH.escalate);
    expect(t.review).toEqual(BATCH.review);
    expect(modelTableErrors(t, new Set(["work"]))).toEqual([]);
    expect(DEFAULT_CODEX_BANDS.map(b => b.model)).toEqual([
      "codex:gpt-6.1-terra",
      "codex:gpt-6.2-sol",
      "codex:gpt-6.2-astra",
    ]);
  });

  it("takes the Codex model of the band as Codex, and the SAME Claude row as the plain table without the opt-in", () => {
    const over = withDefaultCodexRows(BATCH, "codex-w1");
    const expected: Record<number, string> = { 2: "terra", 5: "sol", 7: "astra", 9: "astra" };
    for (const d of [2, 5, 7, 9]) {
      const codex = chooseStages(over, d, {}, true);
      for (const s of STAGES) {
        expect(codex[s].model).toContain(expected[d]);
        expect(codex[s].account).toBe("codex-w1");
      }
      expect(chooseModel(over, d, {}, true).model).toContain(expected[d]);
    }
    for (const d of DIFFICULTIES) {
      const plain = chooseStages(BATCH, d, {});
      const fell = chooseStages(over, d, {}, false);
      for (const s of STAGES)
        expect(fell[s], `${s} d${d}`).toMatchObject({
          model: plain[s].model,
          effort: plain[s].effort,
        });
      expect(chooseModel(over, d, {}, false)).toMatchObject({
        model: chooseModel(BATCH, d, {}).model,
        effort: chooseModel(BATCH, d, {}).effort,
      });
    }
  });

  it("gives a table of plain `rows` its execute rows, and leaves a table with a Codex row of its own alone", () => {
    const plain: ModelTable = {
      rows: [
        { upto: 5, model: "sonnet", effort: "high" },
        { upto: 10, model: "opus", effort: "high" },
      ],
    };
    expect(defaultCodexStagesOf(plain)).toEqual(["execute"]);
    expect(withDefaultCodexRows(plain, "a").rows!.map(r => [r.upto, r.model])).toEqual([
      [3, "codex:gpt-6.1-terra"],
      [5, "codex:gpt-6.2-sol"],
      [6, "codex:gpt-6.2-sol"],
      [10, "codex:gpt-6.2-astra"],
    ]);
    const own = withDefaultCodexRows(BATCH, "a");
    expect(hasCodexRows(own)).toBe(true);
    expect(withDefaultCodexRows(own, "b")).toBe(own);
    // a stage name no engine list knows gets its Codex row too; no stage is Claude-only
    expect(
      defaultCodexStagesOf({ stages: { recon: [{ upto: 10, model: "opus", effort: "high" }] } }),
    ).toEqual(["recon"]);
    expect(CLAUDE_ONLY_STAGES.size).toBe(0);
  });

  it("names the default account: `codex.default_account`, else the only account, else none", () => {
    expect(projectDefaultCodexAccounts(project())).toBeUndefined();
    expect(projectDefaultCodexAccounts(project(ACCOUNT))).toEqual(["codex-w1"]);
    const two = { codex: { accounts: { a: "~/.a", b: "~/.b" } } };
    expect(projectDefaultCodexAccounts(project(two))).toBeUndefined();
    expect(
      projectDefaultCodexAccounts(project({ codex: { ...two.codex, default_account: "b" } })),
    ).toEqual(["b"]);
    expect(() =>
      projectDefaultCodexAccounts(project({ codex: { ...two.codex, default_account: "c" } })),
    ).toThrow(/default_account "c" is not in codex\.accounts \(a, b\)/);
  });

  it("projectCodexDefaults: Codex rows with an account, Claude and a notice without one", () => {
    expect(hasCodexRows(projectCodexDefaults(project(ACCOUNT), BATCH).table)).toBe(true);
    const bare = projectCodexDefaults(project(), BATCH);
    expect(bare.table).toBe(BATCH);
    expect(bare.notice).toMatch(/no Codex account/);
    const own = withDefaultCodexRows(BATCH, "x");
    expect(projectCodexDefaults(project(), own)).toEqual({ table: own });
  });
});

// A task workflow with the real batch-task table, whose first state reads every stage.
const TASK = {
  initial: "claim",
  model_table: BATCH,
  states: {
    claim: {
      prompt:
        "{{context.model}} {{context.model_plan}} {{context.model_execute}} {{context.model_fix}} {{context.model_review}} {{context.model_review_verify}}",
      transitions: { go: "work" },
    },
    work: { prompt: "work", transitions: { done: "done" } },
    done: { terminal: true, outcome: "complete" },
  },
};

/** The `model_<stage>` / `account_<stage>` of every stage of a session at difficulty `d`. */
async function resolved(dir: string, d: number, set: Record<string, unknown> = {}) {
  const { engine, storage } = createTestEngine({ task: TASK });
  const s = await engine.start("task", undefined, undefined, dir);
  await engine.setContext(s.sessionId, "difficulty", d);
  for (const [k, v] of Object.entries(set)) await engine.setContext(s.sessionId, k, v);
  const session = storage.read(s.sessionId)!;
  const c = session.context;
  return {
    rows: Object.fromEntries(
      [...STAGES, "review_verify"].map(st => {
        const account = c[`account_${st}`];
        return [
          st,
          `${String(c[`model_${st}`])}/${String(c[`effort_${st}`])}${typeof account === "string" ? `@${account}` : ""}`,
        ];
      }),
    ),
    history: session.history.filter(h => h.event === "model").map(h => h.detail),
  };
}

describe("a session under the default Codex rows", () => {
  it("a task that did not opt in runs the table's Claude rows, with or without the local file", async () => {
    for (const d of DIFFICULTIES) {
      const without = await resolved(project(), d);
      const withFile = await resolved(project(ACCOUNT), d);
      expect(withFile.rows).toEqual(without.rows);
      expect(without.rows.execute).toBe(
        `${chooseModel(BATCH, d, {}).model}/${chooseModel(BATCH, d, {}).effort}`,
      );
    }
  });

  it("an opted-in task with the account in settings.local.json runs the default Codex rows by band", async () => {
    const dir = project(ACCOUNT);
    expect((await resolved(dir, 2, { executor: "codex" })).rows).toEqual({
      plan: "codex:gpt-6.1-terra/high@codex-w1",
      execute: "codex:gpt-6.1-terra/high@codex-w1",
      fix: "codex:gpt-6.1-terra/high@codex-w1",
      review: "codex:gpt-6.1-terra/high@codex-w1",
      review_verify: "codex:gpt-6.1-terra/high@codex-w1",
    });
    expect((await resolved(dir, 5, { executor: "codex" })).rows.execute).toBe(
      "codex:gpt-6.2-sol/high@codex-w1",
    );
    expect((await resolved(dir, 9, { executor: "codex" })).rows.review).toBe(
      "codex:gpt-6.2-astra/high@codex-w1",
    );
  });

  it("an opted-in task with no account runs the Claude rows and the history line says why", async () => {
    const plain = await resolved(project(), 5);
    const r = await resolved(project(), 5, { executor: "codex" });
    expect(r.rows).toEqual(plain.rows);
    expect(r.history.join("\n")).toMatch(/executor codex .*no Codex account/);
  });

  it("a usage-limit fallback puts the rows back on the table's own Claude rows", async () => {
    const dir = project(ACCOUNT);
    const plain = await resolved(dir, 5);
    const r = await resolved(dir, 5, {
      executor: "codex",
      executor_fallback: "codex w1 usage limit",
    });
    expect(r.rows).toEqual(plain.rows);
  });

  it("the local model_table is laid over the default: a stage it names runs its own rows", async () => {
    const dir = project({
      ...ACCOUNT,
      model_table: { task: { review: [{ upto: 10, model: "opus", effort: "high" }] } },
    });
    const r = await resolved(dir, 5, { executor: "codex" });
    expect(r.rows.review).toBe("opus/high");
    expect(r.rows.execute).toBe("codex:gpt-6.2-sol/high@codex-w1");
  });

  it("a workflow with Codex rows of its own is never given the default", async () => {
    const own = {
      ...TASK,
      model_table: {
        ...BATCH,
        stages: {
          ...BATCH.stages,
          execute: [
            {
              upto: 10,
              model: "codex:gpt-9",
              effort: "high",
              account: "x",
              fallback: { model: "opus", effort: "high" },
            },
          ],
        },
      },
    };
    const { engine, storage } = createTestEngine({ task: own });
    const s = await engine.start("task", undefined, undefined, project(ACCOUNT));
    await engine.setContext(s.sessionId, "difficulty", 5);
    await engine.setContext(s.sessionId, "executor", "codex");
    const c = storage.read(s.sessionId)!.context;
    expect(c.model_execute).toBe("codex:gpt-9");
    expect(c.account_execute).toBe("x");
  });
});
