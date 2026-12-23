import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import {
  applyModelTable,
  CLAUDE_ONLY_STAGES,
  DEFAULT_CODEX_BANDS,
  chooseModel,
  chooseStages,
  codexStagesLine,
  defaultCodexStagesOf,
  hasCodexRows,
  modelTableErrors,
  withDefaultCodexRows,
} from "./model-table.js";
import { projectCodexDefaults, projectDefaultCodexAccounts } from "./project-settings.js";
import { cleanupDir, createTestEngine, isolatePoolDir, withCodexRoutes } from "./test-helpers.js";
import { ModelTableObjectSchema } from "./types.js";
import { runValidate } from "./validate-cli.js";

// ENG-ENGINE-TASK-CODEX-ROWS, ENG-CODEX-ALL-STAGES: the engine ships a default Codex table (by difficulty band, over
// EVERY stage of the workflow's table) for a task that opted in with `executor: codex` whose workflow's table has no Codex row
// of its own. The account is never a default: settings name it, and without one the stages run their Claude rows.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { model_table: SOURCE } = parse(
  fs.readFileSync(path.join(ROOT, "templates", "batch-task.yaml"), "utf8"),
) as { model_table: { stages: Record<string, Record<string, string>> } };
const BATCH = ModelTableObjectSchema.parse(SOURCE);
const STAGES = ["plan", "execute", "fix", "review", "review_verify"] as const;
const DIFFICULTIES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

// Use an isolated test pool.
let restorePool = (): void => {};
beforeEach(() => {
  restorePool = isolatePoolDir().restore;
});
afterEach(() => restorePool());

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

/** A throwaway project (a `.git` directory) with the given `settings.local.yaml`. */
function project(local?: object): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-default-codex-")));
  dirs.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
  if (local !== undefined)
    fs.writeFileSync(
      path.join(root, ".claude", "workflows", "settings.local.yaml"),
      JSON.stringify(local),
    );
  return root;
}

const ACCOUNT = { codex: { accounts: { "codex-w1": "~/.codex-w1" } } };

describe("configured Codex difficulty bands", () => {
  const personal = { account: "personal", model: "personal-model" };
  const worker = { account: "worker", model: "work-model", effort: "medium" };
  const expert = { account: "worker", model: "expert-model", effort: "ultra" };
  const bands = {
    "1-3": [personal, worker],
    "4-6": [worker],
    "7-10": [expert],
  };
  const homes = { personal: "/fixtures/personal", worker: "/fixtures/worker" };

  it("uses the merged settings bands and selects a chain by difficulty for every default stage", () => {
    const root = project({ codex: { default_bands: bands, default_account: "worker" } });
    fs.writeFileSync(
      path.join(root, ".claude", "workflows", "settings.yaml"),
      JSON.stringify({
        codex: {
          accounts: homes,
          default_bands: { "1-10": [worker] },
        },
      }),
    );
    const { table } = projectCodexDefaults(root, BATCH);
    for (const [d, picked, chain] of [
      [3, personal, bands["1-3"]],
      [4, worker, bands["4-6"]],
      [6, worker, bands["4-6"]],
      [7, expert, bands["7-10"]],
      [10, expert, bands["7-10"]],
    ] as const) {
      const { context } = applyModelTable(
        { difficulty: d, executor: "codex" },
        table,
        {},
        new Set(["difficulty"]),
      )!;
      for (const suffix of ["", ...STAGES.map(stage => `_${stage}`)]) {
        expect(context[`model${suffix}`]).toBe(`codex:${picked.model}`);
        expect(context[`account${suffix}`]).toBe(picked.account);
        expect(context[`codex_account_chain${suffix}`]).toBe(JSON.stringify(chain));
      }
    }
    const choose = (d: number) => chooseModel(table, d, {}, true);
    expect(choose(3).effort).toBe("high");
    expect(choose(6).effort).toBe("medium");
    expect(choose(7).effort).toBe("ultra");
    expect(chooseModel(table, 3, {}).model).toBe("sonnet");
  });

  it("parses service tiers in Codex rows and settings bands and shows them in status", () => {
    const row = {
      model: "codex:expert-model",
      effort: "high",
      account: "worker",
      service_tier: "priority",
    };
    const explicit = ModelTableObjectSchema.parse({
      stages: { execute: { "1-10": { ...row, fallback: "sonnet high" } } },
    });
    const root = project({
      codex: {
        accounts: homes,
        default_bands: { "1-10": row },
        stage_bands: { review: { "1-10": [{ ...expert, service_tier: "priority" }] } },
      },
    });
    const { table } = projectCodexDefaults(root, BATCH);
    for (const candidate of [explicit, table]) {
      const { context } = applyModelTable(
        { difficulty: 4, executor: "codex" },
        candidate,
        {},
        new Set(["difficulty"]),
      )!;
      expect(JSON.parse(String(context.codex_account_chain))).toEqual(
        candidate === explicit ? { explicit_row: [row] } : [row],
      );
      expect(codexStagesLine(context)).toContain("execute (worker=priority)");
      const fallback = applyModelTable(
        { ...context, executor: "claude" },
        candidate,
        {},
        new Set(["executor"]),
      )!;
      expect(fallback.context.codex_account_chain).toBeUndefined();
    }
    expect(chooseStages(table, 4, {}, true).review.accountChain?.[0].service_tier).toBe("priority");
    expect(
      ModelTableObjectSchema.safeParse({
        stages: {
          execute: { "1-10": { model: "sonnet", effort: "high", service_tier: "priority" } },
        },
      }).error?.issues[0]?.message,
    ).toContain("service_tier belongs to a Codex row");
  });

  it.each(["claude", "wait"])(
    "uses a stage's chain and keeps defaults elsewhere in %s mode",
    async on_failure => {
      const dir = project({
        codex: {
          accounts: homes,
          default_bands: bands,
          stage_bands: { review: { "1-10": [expert, personal] } },
          on_failure,
        },
      });
      const result = await resolved(dir, 3, { executor: "codex" });
      expect(result.rows.review).toBe("codex:expert-model/ultra@worker");
      expect(result.chains.review).toBe(JSON.stringify([expert, personal]));
      for (const stage of STAGES.filter(stage => stage !== "review")) {
        expect(result.rows[stage]).toBe("codex:personal-model/high@personal");
        expect(result.chains[stage]).toBe(JSON.stringify(bands["1-3"]));
      }
    },
  );

  it("refuses an unknown stage-band name when starting a task", async () => {
    const dir = project({
      codex: { accounts: homes, stage_bands: { reveiw: bands } },
    });
    const { engine } = createTestEngine({ task: TASK });
    await expect(engine.start("task", undefined, undefined, dir)).rejects.toThrow(
      /settings.local.yaml: codex.stage_bands.reveiw is not a stage/,
    );
  });

  it("refuses a stage-band typo repeated in another loaded workflow's overrides", async () => {
    const dir = project({
      codex: { accounts: homes, stage_bands: { reveiw: bands } },
      model_table: { other: { reveiw: { "1-10": "sonnet high" } } },
    });
    const { engine, storage } = createTestEngine({ task: TASK, other: TASK });
    await expect(engine.start("task", undefined, undefined, dir)).rejects.toThrow(
      /settings.local.yaml: codex.stage_bands.reveiw is not a stage/,
    );
    expect(storage.list()).toEqual([]);
  });

  it("refuses an execute gap only in the project that overrides the global table", async () => {
    const server = project();
    const workflows = path.join(server, ".claude", "workflows");
    const settings = path.join(workflows, "settings.yaml");
    fs.writeFileSync(
      settings,
      JSON.stringify({ model_table: { task: { execute: { "1-3": "haiku low" } } } }),
    );
    const { loader, executor, storage, dir: global } = createTestEngine({ task: TASK });
    dirs.push(global);
    const serverLoader = loader.forProject(workflows);
    const engine = new Engine(storage, serverLoader, executor);
    const foreign = project();
    fs.rmdirSync(path.join(foreign, ".claude", "workflows"));

    const task = await engine.start("task", undefined, undefined, foreign, undefined, {
      difficulty: "5",
    });
    expect(task.context).toMatchObject({ model_execute: "sonnet", effort_execute: "high" });
    await expect(engine.start("task", undefined, task.sessionId, server)).rejects.toThrow(
      `${settings}: model_table.task: model_table stage "execute": difficulty ranges must cover 1..10 without gaps`,
    );
    expect(serverLoader.names()).toEqual(["task"]);
    expect(serverLoader.broken()).toEqual([]);
    expect(storage.list()).toEqual([task.sessionId]);
  });

  it("keeps a global heir of a server project workflow visible in another project", async () => {
    const server = project();
    const foreign = project();
    const workflows = path.join(server, ".claude", "workflows");
    fs.writeFileSync(path.join(workflows, "base.yaml"), stringify({ name: "base", ...TASK }));
    fs.writeFileSync(
      path.join(foreign, ".claude", "workflows", "foreign.yaml"),
      stringify({ name: "foreign", initial: "work", states: TASK.states }),
    );
    const { loader, executor, storage, dir: global } = createTestEngine({});
    dirs.push(global);
    fs.writeFileSync(path.join(global, "heir.yaml"), "name: heir\nextends: base\n");
    const engine = new Engine(storage, loader.forProject(workflows), executor);

    const file = path.join(global, "heir.yaml");
    const env = { WORKFLOW_DIR: global };
    expect(runValidate([file], env, server)).toEqual({ code: 0, lines: ["ok heir"] });
    expect(runValidate(["--project", foreign, file], env, server)).toEqual({
      code: 0,
      lines: ["ok heir"],
    });
    const root = await engine.start("foreign", undefined, undefined, foreign);
    const heir = await engine.start("heir", undefined, root.sessionId, foreign, undefined, {
      difficulty: "5",
    });
    expect(heir).toMatchObject({ currentWorkflow: "heir", currentStateName: "claim" });
    expect(heir.context).toMatchObject({ model_execute: "sonnet", effort_execute: "high" });
  });

  it("validates band order, coverage and mappings while warning about a readable cache mismatch", () => {
    const bad = [
      { default_bands: { "4-6": bands["4-6"], ...bands }, match: /out of order/ },
      { default_bands: { "1-3": bands["1-3"] }, match: /without gaps/ },
      { default_bands: { "1-10": [worker, worker] }, match: /appears once/ },
      {
        default_bands: { "1-10": [{ ...worker, account: "missing" }] },
        match: /account "missing".*codex.accounts/,
      },
    ];
    for (const { default_bands, match } of bad) {
      const root = project({ codex: { accounts: homes, default_bands } });
      expect(() => projectCodexDefaults(root, BATCH)).toThrow(match);
      const stageRoot = project({
        codex: { accounts: homes, stage_bands: { review: default_bands } },
      });
      expect(() => projectCodexDefaults(stageRoot, BATCH)).toThrow(match);
    }
    const cache = project();
    fs.writeFileSync(
      path.join(cache, "models_cache.json"),
      JSON.stringify({ models: [{ slug: "other-model" }] }),
    );
    const root = project({
      codex: { accounts: { ...homes, personal: cache }, default_bands: bands },
    });
    const warning = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(chooseModel(projectCodexDefaults(root, BATCH).table, 3, {}, true).account).toBe(
        "personal",
      );
      expect(warning).toHaveBeenCalledWith(
        expect.stringMatching(/account "personal" model "personal-model".*models_cache.json/),
      );
    } finally {
      warning.mockRestore();
    }
  });

  it.each(["personal", ["personal", "worker"]])(
    "keeps the built-in bands for default_account %j",
    default_account => {
      const root = project({ codex: { accounts: homes, default_account } });
      const { table } = projectCodexDefaults(root, BATCH);
      const choice = chooseModel(table, 3, {}, true);
      expect(choice.model).toBe(DEFAULT_CODEX_BANDS[0].model);
      expect(choice.account).toBe("personal");
      expect(choice.accounts).toEqual(
        typeof default_account === "string" ? [default_account] : default_account,
      );
      expect(choice.accountChain).toBeUndefined();
    },
  );
});

describe("the engine's default Codex rows", () => {
  it("lays Codex rows by band over every stage, the table's own row as each fallback", () => {
    const t = withDefaultCodexRows(BATCH, "codex-w1");
    expect(t.stages.execute).toEqual([
      {
        from: 1,
        upto: 3,
        model: "codex:gpt-6.1-terra",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "sonnet", effort: "high" },
      },
      {
        from: 4,
        upto: 6,
        model: "codex:gpt-6.2-sol",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "sonnet", effort: "high" },
      },
      {
        from: 7,
        upto: 8,
        model: "codex:gpt-6.2-astra",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "opus", effort: "high" },
      },
      {
        from: 9,
        upto: 10,
        model: "codex:gpt-6.2-astra",
        effort: "high",
        account: "codex-w1",
        fallback: { model: "opus", effort: "xhigh" },
      },
    ]);
    // `escalate` and the review classes stay the table's: a class entry is a Claude choice
    expect(Object.keys(t.stages)).toEqual(Object.keys(BATCH.stages));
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

  it("gives an execute-only table its Codex rows and keeps a table with Codex rows of its own", () => {
    const plain = ModelTableObjectSchema.parse({
      stages: { execute: { "1-5": "sonnet high", "6-10": "opus high" } },
    });
    expect(defaultCodexStagesOf(plain)).toEqual(["execute"]);
    expect(withDefaultCodexRows(plain, "a").stages.execute.map(r => [r.upto, r.model])).toEqual([
      [3, "codex:gpt-6.1-terra"],
      [5, "codex:gpt-6.2-sol"],
      [6, "codex:gpt-6.2-sol"],
      [10, "codex:gpt-6.2-astra"],
    ]);
    const own = withDefaultCodexRows(BATCH, "a");
    expect(hasCodexRows(own)).toBe(true);
    expect(withDefaultCodexRows(own, "b")).toBe(own);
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
  model_table: SOURCE,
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
    chains: Object.fromEntries(STAGES.map(stage => [stage, c[`codex_account_chain_${stage}`]])),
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

  it("an opted-in task with the account in settings.local.yaml runs the default Codex rows by band", async () => {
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
      model_table: { task: { review: { "1-10": "opus high" } } },
    });
    const r = await resolved(dir, 5, { executor: "codex" });
    expect(r.rows.review).toBe("opus/high");
    expect(r.rows.execute).toBe("codex:gpt-6.2-sol/high@codex-w1");
  });

  it("a workflow with Codex rows of its own is never given the default", async () => {
    const own = {
      ...TASK,
      states: withCodexRoutes(TASK, "execute"),
      model_table: {
        ...SOURCE,
        stages: {
          ...SOURCE.stages,
          execute: {
            "1-10": {
              model: "codex:gpt-9",
              effort: "high",
              account: "x",
              fallback: "opus high",
            },
          },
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
