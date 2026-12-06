import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withStageOverrides } from "./model-table.js";
import {
  projectCodexAccounts,
  projectDefaultPriority,
  projectLocalSettingsPath,
  projectModelTable,
} from "./project-settings.js";
import { cleanupDir, createTestEngine, isolatePoolDir } from "./test-helpers.js";
import type { ModelTable } from "./types.js";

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

/** A throwaway project (a `.git` directory) with the given `settings.json` and `settings.local.json` texts. */
function project(shared?: object | string, local?: object | string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-local-settings-")));
  dirs.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
  const put = (name: string, v: object | string | undefined): void => {
    if (v !== undefined)
      fs.writeFileSync(
        path.join(root, ".claude", "workflows", name),
        typeof v === "string" ? v : JSON.stringify(v),
      );
  };
  put("settings.json", shared);
  put("settings.local.json", local);
  return root;
}

const CODEX_ROW = {
  upto: 10,
  model: "codex:gpt-5",
  effort: "high",
  account: "w1",
  fallback: { model: "opus", effort: "high" },
} as const;

const TABLE: ModelTable = {
  stages: {
    plan: [{ upto: 10, model: "opus", effort: "high" }],
    execute: [
      { upto: 5, model: "sonnet", effort: "high" },
      { upto: 10, model: "opus", effort: "high" },
    ],
    review: [{ upto: 10, model: "opus", effort: "xhigh" }],
  },
  escalate: { work: 2 },
};

/** A task workflow whose states read the table's plan, execute and review stages. */
const TASK = {
  initial: "claim",
  model_table: TABLE,
  states: {
    claim: { prompt: "claim", transitions: { go: "work" } },
    work: {
      prompt: "{{context.model_plan}} {{context.model_execute}} {{context.model_review}}",
      transitions: { done: "done" },
    },
    done: { terminal: true, outcome: "complete" },
  },
};

describe("project settings: the local layer", () => {
  it("merges settings.local.json over settings.json: objects key by key, a scalar replaced", () => {
    const dir = project(
      { priority: "low", codex: { accounts: { a: "~/.a", b: "~/.b" } } },
      { priority: "urgent", codex: { accounts: { b: "~/.local-b", c: "~/.c" } } },
    );
    expect(projectDefaultPriority(dir)).toBe("urgent");
    expect(projectCodexAccounts(dir)).toEqual({ a: "~/.a", b: "~/.local-b", c: "~/.c" });
  });

  it("a local file alone works, and no local file leaves settings.json as it was", () => {
    const only = project(undefined, { codex: { accounts: { c: "~/.c" } } });
    expect(projectCodexAccounts(only)).toEqual({ c: "~/.c" });
    const shared = project({ priority: "high", codex: { accounts: { a: "~/.a" } } });
    expect(projectDefaultPriority(shared)).toBe("high");
    expect(projectCodexAccounts(shared)).toEqual({ a: "~/.a" });
    expect(projectDefaultPriority(project())).toBeUndefined();
  });

  it.each([
    ['{"priorty":"high"}', "priorty"],
    ['{"priority":"soon"}', "priority"],
    ['{"model_table":{"task":{"execute":[]}}}', "model_table"],
    [
      '{"model_table":{"task":{"Bad Stage":[{"upto":10,"model":"opus","effort":"high"}]}}}',
      "stage name",
    ],
    [
      '{"model_table":{"task":{"execute":[{"upto":10,"model":"opus","effort":"high","tier":1}]}}}',
      "tier",
    ],
    ["{not json", "JSON"],
  ])("refuses a local file %s, naming the file", (text, why) => {
    const dir = project({ priority: "low" }, text);
    expect(() => projectDefaultPriority(dir)).toThrow(projectLocalSettingsPath(dir));
    expect(() => projectDefaultPriority(dir)).toThrow(why);
  });
});

describe("project settings: model_table overrides", () => {
  it("withStageOverrides replaces a stage, adds one, and keeps escalate", () => {
    const merged = withStageOverrides(TABLE, {
      execute: [CODEX_ROW],
      fix: [{ upto: 10, model: "sonnet", effort: "low" }],
    });
    expect(merged.stages?.execute).toEqual([CODEX_ROW]);
    expect(merged.stages?.fix).toEqual([{ upto: 10, model: "sonnet", effort: "low" }]);
    expect(merged.stages?.plan).toEqual(TABLE.stages?.plan);
    expect(merged.escalate).toEqual({ work: 2 });
    expect(TABLE.stages?.execute).toHaveLength(2);
  });

  it("an execute override of a table that gives `rows` replaces the rows", () => {
    const rows: ModelTable = { rows: [{ upto: 10, model: "sonnet", effort: "low" }] };
    expect(withStageOverrides(rows, { execute: [CODEX_ROW] })).toEqual({ rows: [CODEX_ROW] });
    const added = withStageOverrides(rows, { plan: [CODEX_ROW] });
    expect(added.rows).toEqual(rows.rows);
    expect(added.stages).toEqual({ plan: [CODEX_ROW] });
  });

  it("projectModelTable overrides only the named workflow's named stages", () => {
    const dir = project(undefined, {
      model_table: { task: { review: [CODEX_ROW] }, other: { plan: [CODEX_ROW] } },
    });
    const table = projectModelTable(dir, "task", TABLE, TASK.states);
    expect(table.stages?.review).toEqual([CODEX_ROW]);
    expect(table.stages?.execute).toEqual(TABLE.stages?.execute);
    expect(projectModelTable(dir, "unnamed", TABLE, TASK.states)).toBe(TABLE);
    expect(projectModelTable(project(), "task", TABLE, TASK.states)).toBe(TABLE);
  });

  it("refuses an override the table checks refuse, naming the settings", () => {
    const noAccount = { upto: 10, model: "codex:gpt-5", effort: "high" };
    const dir = project(undefined, { model_table: { task: { review: [noAccount] } } });
    expect(() => projectModelTable(dir, "task", TABLE, TASK.states)).toThrow(
      /settings\.local\.json.*model_table\.task.*needs `account`/,
    );
    const short = project(undefined, {
      model_table: { task: { plan: [{ upto: 4, model: "opus", effort: "high" }] } },
    });
    expect(() => projectModelTable(short, "task", TABLE, TASK.states)).toThrow(/not 10/);
  });

  it("refuses a stage the table lacks and no state reads (a misspelled stage), naming the file the rows came from", () => {
    const rows = [{ upto: 10, model: "opus", effort: "high" }];
    const local = project(undefined, { model_table: { task: { reveiw: rows } } });
    expect(() => projectModelTable(local, "task", TABLE, TASK.states)).toThrow(
      /settings\.local\.json: model_table\.task: stage "reveiw" is not a stage/,
    );
    const shared = project({ model_table: { task: { reveiw: rows } } });
    const err = (() => {
      try {
        projectModelTable(shared, "task", TABLE, TASK.states);
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    })();
    expect(err).toContain(path.join(shared, ".claude", "workflows", "settings.json"));
    expect(err).not.toContain("settings.local.json");
    // a stage a state reads is a stage, even when the table lacks it
    const reads = {
      ...TASK.states,
      work: { ...TASK.states.work, prompt: "{{context.model_fix}}" },
    };
    expect(
      projectModelTable(
        project(undefined, { model_table: { task: { fix: rows } } }),
        "task",
        TABLE,
        reads,
      ).stages?.fix,
    ).toEqual(rows);
  });

  it("start refuses a settings model_table key that names no loaded workflow with a table", async () => {
    const rows = [{ upto: 10, model: "opus", effort: "high" }];
    const { engine, storage } = createTestEngine({
      task: TASK,
      plain: { initial: "a", states: { a: { terminal: true, outcome: "complete" } } },
    });
    for (const name of ["tsak", "plain"]) {
      const dir = project(undefined, { model_table: { [name]: { review: rows } } });
      await expect(engine.start("task", undefined, undefined, dir)).rejects.toThrow(
        new RegExp(
          `settings\\.local\\.json: model_table names "${name}", which is not a loaded workflow`,
        ),
      );
    }
    expect(storage.list()).toEqual([]);
  });

  it("a session runs the local rows: Claude by default, Codex when it opts in, the base table with no file", async () => {
    const dir = project(undefined, {
      model_table: {
        task: { review: [CODEX_ROW], plan: [{ upto: 10, model: "haiku", effort: "low" }] },
      },
    });
    const { engine, storage } = createTestEngine({ task: TASK });

    const local = await engine.start("task", undefined, undefined, dir);
    await engine.setContext(local.sessionId, "difficulty", 3);
    expect(storage.read(local.sessionId)!.context).toMatchObject({
      model_plan: "haiku",
      effort_plan: "low",
      model_execute: "sonnet",
      model_review: "opus",
      effort_review: "high",
    });
    expect(storage.read(local.sessionId)!.context.account_review).toBeUndefined();
    await engine.setContext(local.sessionId, "executor", "codex");
    expect(storage.read(local.sessionId)!.context).toMatchObject({
      model_review: "codex:gpt-5",
      account_review: "w1",
    });

    const plain = await engine.start("task", undefined, local.sessionId, project());
    await engine.setContext(plain.sessionId, "difficulty", 3);
    expect(storage.read(plain.sessionId)!.context).toMatchObject({
      model_plan: "opus",
      effort_plan: "high",
      model_review: "opus",
      effort_review: "xhigh",
    });
  });

  it("a local file that is wrong stops the session's start, with nothing stored", async () => {
    const dir = project(undefined, {
      model_table: { task: { review: [{ upto: 3, model: "opus", effort: "high" }] } },
    });
    const { engine, storage } = createTestEngine({ task: TASK });
    await expect(engine.start("task", undefined, undefined, dir)).rejects.toThrow(
      /settings\.local\.json.*model_table\.task/,
    );
    expect(storage.list()).toEqual([]);
  });
});
