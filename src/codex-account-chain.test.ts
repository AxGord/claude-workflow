import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyModelTable, chooseStages } from "./model-table.js";
import {
  projectCodexDefaults,
  projectDefaultCodexAccounts,
  projectModelTable,
} from "./project-settings.js";
import { cleanupDir, createTestEngine, isolatePoolDir, withCodexRoutes } from "./test-helpers.js";
import { ModelTableObjectSchema, accountChain, type ModelTable } from "./types.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, ".claude/workflows/engine-task.yaml");

const dirs: string[] = [];
let pool = { dir: "", restore: (): void => {} };
beforeEach(() => {
  pool = isolatePoolDir();
});
afterEach(() => {
  pool.restore();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const CHAIN_ROW = {
  model: "codex:gpt-6.1-terra",
  effort: "high",
  account: ["w1", "w2"],
  fallback: "opus high",
} as const;
const SOURCE = {
  stages: {
    execute: { "1-10": { ...CHAIN_ROW, account: [...CHAIN_ROW.account] } },
    review: { "1-10": "opus high" },
  },
};
const TABLE = ModelTableObjectSchema.parse(SOURCE);
/** A throwaway project with the given `settings.local.yaml`. */
function project(local?: object): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-account-chain-")));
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
const ACCOUNTS = { w1: "~/.w1", w2: "~/.w2", main: "~/.main" };

describe("an account chain in the settings and the rows", () => {
  it("a row's `account` is a name or a non-empty list without a repeat", () => {
    const row = (account: unknown) =>
      ModelTableObjectSchema.safeParse({
        stages: { execute: { "1-10": { ...CHAIN_ROW, account } } },
      }).success;
    expect(row("w1")).toBe(true);
    expect(row(["w1", "w2"])).toBe(true);
    expect(row([])).toBe(false);
    expect(row(["w1", "w1"])).toBe(false);
    expect(row(["w1", "bad name"])).toBe(false);
    expect(accountChain("w1")).toEqual(["w1"]);
    expect(accountChain(["w1", "w2"])).toEqual(["w1", "w2"]);
  });

  it("`codex.default_account` is a name or a list, each name one `codex.accounts` maps, the missing one named", () => {
    const codex = (default_account?: unknown) => ({
      codex: { accounts: ACCOUNTS, ...(default_account !== undefined ? { default_account } : {}) },
    });
    expect(projectDefaultCodexAccounts(project(codex("main")))).toEqual(["main"]);
    expect(projectDefaultCodexAccounts(project(codex(["w1", "w2", "main"])))).toEqual([
      "w1",
      "w2",
      "main",
    ]);
    expect(() => projectDefaultCodexAccounts(project(codex(["w1", "nope"])))).toThrow(
      'codex.default_account "nope" is not in codex.accounts (w1, w2, main)',
    );
    expect(() => projectDefaultCodexAccounts(project(codex([])))).toThrow(/default_account/);
    expect(() => projectDefaultCodexAccounts(project(codex(["w1", "w1"])))).toThrow(
      /an account appears once/,
    );
  });

  it("the local file's string replaces the shared file's list, and the default rows carry the chain", () => {
    const root = project({ codex: { accounts: ACCOUNTS, default_account: ["w1", "main"] } });
    fs.writeFileSync(
      path.join(root, ".claude", "workflows", "settings.yaml"),
      JSON.stringify({ codex: { accounts: ACCOUNTS, default_account: "w2" } }),
    );
    expect(projectDefaultCodexAccounts(root)).toEqual(["w1", "main"]);
    const base: ModelTable = {
      stages: { execute: [{ from: 1, upto: 10, model: "sonnet", effort: "high" }] },
    };
    expect(projectCodexDefaults(root, base).table.stages.execute[0].account).toEqual([
      "w1",
      "main",
    ]);
    const one = project({ codex: { accounts: ACCOUNTS, default_account: "w2" } });
    expect(projectCodexDefaults(one, base).table.stages.execute[0].account).toBe("w2");
  });

  it("a settings row with an account list loads like a workflow's own", () => {
    const root = project({
      model_table: { task: { execute: SOURCE.stages.execute } },
    });
    const merged = projectModelTable(
      root,
      "task",
      { stages: { execute: [{ from: 1, upto: 10, model: "sonnet", effort: "high" }] } },
      {
        initial: "s",
        states: withCodexRoutes(
          { initial: "s", states: { s: { prompt: "{{context.model_execute}}" } } },
          "execute",
        ),
      },
    );
    expect(merged.stages.execute[0].account).toEqual(["w1", "w2"]);
  });
});

describe("the account a stage runs on", () => {
  it("picks the first configured account for Codex or the fallback for Claude", () => {
    expect(chooseStages(TABLE, 5, {}, true).execute).toMatchObject({
      account: "w1",
      accounts: ["w1", "w2"],
    });
    expect(chooseStages(TABLE, 5, {}).execute).toMatchObject({ model: "opus" });
  });
});

describe("the derived account keys", () => {
  const base = (): Record<string, unknown> =>
    applyModelTable({ difficulty: 5, executor: "codex" }, TABLE, {}, new Set(["difficulty"]))!
      .context;

  it("writes the account and the whole chain, comma-joined, of a stage taken as Codex", () => {
    expect(base()).toMatchObject({
      account: "w1",
      accounts: "w1,w2",
      account_execute: "w1",
      accounts_execute: "w1,w2",
      model_execute: "codex:gpt-6.1-terra",
    });
    expect(applyModelTable(base(), TABLE, {}, new Set())).toBeNull();
  });

  it("a review_class entry keeps the review stage Claude and causes no refresh by itself", () => {
    const t: ModelTable = {
      stages: {
        execute: TABLE.stages.execute,
        review: [{ ...CHAIN_ROW, account: ["w1", "w2"] }],
      },
      review: { light: { model: "sonnet", effort: "medium" } },
    };
    const ctx = applyModelTable(
      { difficulty: 5, executor: "codex", review_class: "light" },
      t,
      {},
      new Set(["difficulty", "review_class"]),
    )!.context;
    expect(ctx.account_review).toBeUndefined();
    expect(applyModelTable(ctx, t, {}, new Set())).toBeNull();
  });
});

describe("the engine resolves each stage independently of past limits", () => {
  it("a past limit never changes the next stage's choice", async () => {
    const { engine, storage, dir } = createTestEngine({
      task: {
        initial: "work",
        model_table: SOURCE,
        states: withCodexRoutes(
          {
            initial: "work",
            states: {
              work: { prompt: "{{context.account_execute}}", transitions: { next: "again" } },
              again: { prompt: "{{context.account_execute}}", transitions: { next: "last" } },
              last: { prompt: "{{context.account_execute}}", transitions: { done: "end" } },
              end: { terminal: true, outcome: "complete" },
            },
          },
          "execute",
        ),
      },
    });
    dirs.push(dir);
    const s = await engine.start("task", undefined, undefined, dir);
    await engine.setContext(s.sessionId, "difficulty", 5);
    await engine.setContext(s.sessionId, "executor", "codex");
    const ctx = () => storage.read(s.sessionId)!.context;
    expect(ctx().account_execute).toBe("w1");
    const legacy = path.join(pool.dir, "codex");
    fs.mkdirSync(legacy);
    fs.writeFileSync(
      path.join(legacy, "w1.limit.json"),
      JSON.stringify({
        account: "w1",
        reason: "hit",
        resets_at: "2100-01-01T00:00:00.000Z",
      }),
    );
    await engine.transition(s.sessionId, "next");
    expect(ctx().account_execute).toBe("w1");
  });
});

// engine-task's wiring: the chain goes to wf-codex whole, the run line names the account that ran, a limit of the whole
// chain sets no task-wide fallback.
type State = {
  command?: string;
  cases?: Record<string, string>;
  default?: string;
  on_success?: string;
  context_set?: Record<string, string>;
  env?: Record<string, string>;
};
const states = (parse(fs.readFileSync(FILE, "utf8")) as { states: Record<string, State> }).states;
function sh(name: string, env: Record<string, string>): { status: number | null; out: string } {
  const r = spawnSync("sh", ["-c", states[name].command!], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  return { status: r.status, out: r.stdout };
}

describe("engine-task on an account chain", () => {
  it("hands every Codex run its stage's whole chain", () => {
    for (const name of ["repro_codex", "work_codex"]) {
      expect(states[name].context_set!.codex_account, name).toBe("{{context.accounts}}");
      expect(states[name].context_set!.codex_chain, name).toBe("{{context.codex_account_chain}}");
    }
    expect(states.fix_codex.context_set!.codex_account).toBe("{{context.accounts_fix}}");
    expect(states.fix_codex.context_set!.codex_chain).toBe("{{context.codex_account_chain_fix}}");
    expect(states.review_codex.context_set!.codex_account).toBe("{{context.accounts_review}}");
    expect(states.review_codex.context_set!.codex_chain).toBe(
      "{{context.codex_account_chain_review}}",
    );
    expect(states.review_verify_codex.context_set!.codex_chain).toBe(
      "{{context.codex_account_chain_review_verify}}",
    );
  });

  it("the run line and outputs name the account and model wf-codex ran, from its result file", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-chain-run-")));
    dirs.push(base);
    const root = path.join(base, "plugin");
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts", "wf-codex"),
      `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in --last-message) f=$2;; --result) r=$2;; esac; shift; done
printf 'DONE\\n' > "$f"; printf '{"account":"w2","model":"codex:gpt-y","tokens":{"total":7}}' > "$r"; echo 7
`,
      { mode: 0o755 },
    );
    const wt = path.join(base, "wt");
    fs.mkdirSync(wt);
    const env = {
      WF_PLUGIN_ROOT: root,
      A: "w1,w2",
      M: "codex:gpt-x",
      E: "high",
      S: "execute",
      WT: wt,
      RUNS: `${wt}-logs/codex-runs-s1.txt`,
      BRIEF: "b",
    };
    expect(sh("codex_run", env).out).toBe("7\nw2\ncodex:gpt-y\n\n\n");
    expect(fs.readFileSync(env.RUNS, "utf8")).toBe("execute codex:gpt-y@w2 tokens=7 exit=0\n");
  });

  it("a limit of the whole chain reruns only the affected stage on Claude", () => {
    expect(states.codex_limited.context_set).not.toHaveProperty("executor_fallback");
    expect(states.codex_limited.on_success).toBe("codex_back");
    expect(states.codex_fallback.context_set!.executor_fallback).toBe("{{stdout}}");
  });
});
