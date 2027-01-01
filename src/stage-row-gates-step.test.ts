import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { changedRows, stagePicks } from "./curator-tuning.js";
import { Engine } from "./engine.js";
import { Loader } from "./loader.js";
import { chooseModel, chooseStages, withDefaultCodexRows } from "./model-table.js";
import { parseWorkflowSource } from "./model-table-source.js";
import { projectModelTable } from "./project-settings.js";
import { cleanupDir, createTestEngine, withCodexRoutes } from "./test-helpers.js";
import { WorkflowFileSchema } from "./types.js";
import { runValidate } from "./validate-cli.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const TEMPLATES = path.join(ROOT, "templates");

const TABLE = `model_table:
  stages:
    plan:
      7-8: opus xhigh
      9-10: fable xhigh
    execute:
      1-3: { model: codex:gpt-6.1-terra, effort: high, account: [codex-w1, codex-w2], fallback: sonnet high }
      4-8: opus high
      9-10: fable high
`;

const STATES = `initial: claim
states:
  claim:
    prompt: Claim
    transitions: { next: plan }
  plan:
    prompt: "Plan with {{context.model_plan}}/{{context.effort_plan}}"
    on_skip: work
    transitions: { next: work }
  work:
    prompt: "Work with {{context.model_execute}}/{{context.effort_execute}}"
    transitions: { done: end }
  end:
    terminal: true
`;

/** A Codex path for the stages a fixture's `codex:` rows name: the load refuses such a row on a stage without one. */
function routed(source: string): string {
  if (!source.includes("codex:")) return source;
  const workflow = parse(source) as Parameters<typeof withCodexRoutes>[0];
  return stringify({
    ...workflow,
    states: withCodexRoutes(workflow, "plan", "execute", "review"),
  });
}

/** TABLE without its Codex row, for a project-tier file: an exec route there would need the project's trust. */
const CLAUDE_TABLE = TABLE.replace(/1-3: \{.*\}/, "1-3: sonnet high");

const WIZARD = `model_table:
  stages:
    execute: { 1-10: opus high }
initial: work
states:
  work:
    prompt: "Work with {{context.model_wizard}}"
    transitions: { done: end }
  end: { terminal: true }
`;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

function fixture(sources: Record<string, string> = { task: TABLE + STATES }) {
  const instance = createTestEngine({});
  dirs.push(instance.dir);
  for (const [name, source] of Object.entries(sources))
    fs.writeFileSync(path.join(instance.dir, `${name}.yaml`), `name: ${name}\n${routed(source)}`);
  instance.loader.reload();
  return instance;
}

function readTable(text: string) {
  return WorkflowFileSchema.parse(parseWorkflowSource(text)).model_table!;
}

function projectWorkflow(global: string, source = WIZARD) {
  const cwd = path.join(global, "project");
  const workflows = path.join(cwd, ".claude", "workflows");
  const file = path.join(workflows, "task.yaml");
  fs.mkdirSync(workflows, { recursive: true });
  fs.writeFileSync(file, `name: task\n${source}`);
  return { cwd, workflows, file, env: { WORKFLOW_DIR: global } };
}

describe("stage validation by workflow tier", () => {
  it("rejects a project file reading an undeclared stage in both the loader and wf-validate", () => {
    const { loader, dir: global } = fixture({});
    const { cwd, workflows, file, env } = projectWorkflow(global);
    const projectLoader = loader.forProject(workflows);
    expect(projectLoader.get("task")).toBeUndefined();
    const [broken] = projectLoader.broken();
    expect(broken.file).toBe(file);
    expect(broken.reason).toContain('reads the stage "wizard"');
    expect(runValidate([], env, cwd)).toEqual({
      code: 1,
      lines: [`fail ${file}: ${broken.reason}`],
    });
  });

  it("starts the global workflow when the same-name project file reads an undeclared stage", async () => {
    const { loader, dir: global, storage, executor } = fixture({ task: TABLE + STATES });
    const { cwd, workflows } = projectWorkflow(global);
    const engine = new Engine(storage, loader.forProject(workflows), executor);
    const session = await engine.start("task", undefined, undefined, cwd);
    expect(session).toMatchObject({ currentStateName: "claim", prompt: "Claim" });
  });

  it("rejects a YAML execute gap even when the owning project's settings would fill it", () => {
    const { loader, dir: global } = fixture({});
    const source = CLAUDE_TABLE.replace("4-8: opus", "5-8: opus") + STATES;
    const { cwd, workflows, file, env } = projectWorkflow(global, source);
    fs.writeFileSync(
      path.join(workflows, "settings.yaml"),
      JSON.stringify({ model_table: { task: { execute: { "1-10": "opus high" } } } }),
    );
    const projectLoader = loader.forProject(workflows);
    expect(projectLoader.get("task")).toBeUndefined();
    const reason = projectLoader.broken()[0].reason;
    expect(reason).toMatch(/stage "execute".*without gaps/);
    for (const args of [[file], ["--project", cwd, file]])
      expect(runValidate(args, env, cwd)).toEqual({ code: 1, lines: [`fail ${file}: ${reason}`] });
  });

  it("rejects an override for a workflow without a YAML model_table in wf-validate and start", async () => {
    const { engine, storage, dir } = fixture({
      plain:
        "initial: work\nstates:\n  work: { prompt: Work, transitions: { done: end } }\n  end: { terminal: true }\n",
    });
    const cwd = path.join(dir, "project");
    const workflows = path.join(cwd, ".claude", "workflows");
    fs.mkdirSync(workflows, { recursive: true });
    const settings = path.join(workflows, "settings.yaml");
    fs.writeFileSync(
      settings,
      JSON.stringify({ model_table: { plain: { plan: { "1-10": "opus high" } } } }),
    );
    const file = path.join(dir, "plain.yaml");
    const env = { WORKFLOW_DIR: dir };
    expect(runValidate([file], env, cwd)).toEqual({ code: 0, lines: ["ok plain"] });
    const diagnostic = `${settings}: model_table.plain: stage "plan" is not a stage of the workflow's model_table`;
    const checked = runValidate(["--project", cwd, file], env, cwd);
    expect.soft(checked.code).toBe(1);
    expect.soft(checked.lines[0]).toContain(diagnostic);
    await expect(engine.start("plain", undefined, undefined, cwd, "high")).rejects.toThrow(
      diagnostic,
    );
    expect(storage.list()).toEqual([]);
    expect((await engine.start("plain", undefined, undefined, dir)).currentStateName).toBe("work");
  });

  it.each([
    ["wizard", "1-10", /stage "wizard".*not a stage/],
    ["execute", "1-4", /stage "execute".*without gaps/],
    ["plan", "7-10", /needs on_skip: stage plan/],
  ] as const)(
    "checks the %s override only in the starting or explicitly selected project",
    async (stage, range, diagnostic) => {
      const { loader, storage, executor, dir: global } = fixture({});
      const source =
        CLAUDE_TABLE.replace(/7-8: opus xhigh\s+9-10: fable xhigh/, "1-10: opus xhigh") +
        STATES.replace("    on_skip: work\n", "");
      const { cwd, workflows, file, env } = projectWorkflow(global, source);
      const settings = path.join(workflows, "settings.local.yaml");
      fs.writeFileSync(
        settings,
        JSON.stringify({ model_table: { task: { [stage]: { [range]: "haiku low" } } } }),
      );
      const serverLoader = loader.forProject(workflows);
      const engine = new Engine(storage, serverLoader, executor);
      expect(serverLoader.broken()).toEqual([]);
      expect(runValidate([file], env, cwd)).toEqual({ code: 0, lines: ["ok task"] });
      const checked = runValidate(["--project", cwd, file], env, global);
      expect(checked.code).toBe(1);
      expect(checked.lines[0]).toContain(`${settings}: model_table.task`);
      expect(checked.lines[0]).toMatch(diagnostic);
      await expect(engine.start("task", undefined, undefined, cwd)).rejects.toThrow(
        checked.lines[0].slice(`fail ${file}: `.length),
      );
      expect(storage.list()).toEqual([]);
      const foreign = path.join(global, "foreign");
      fs.mkdirSync(path.join(foreign, ".git"), { recursive: true });
      const started = await engine.start("task", undefined, undefined, foreign, undefined, {
        difficulty: 5,
      });
      expect(started.context.model_execute).toBe("opus");
      expect(runValidate(["--project", foreign], env, cwd)).toEqual({
        code: 0,
        lines: ["ok task"],
      });
    },
  );
});

describe("stage difficulty ranges", () => {
  it("skips planning at 5, resolves the Codex chain and fallback at 2, and plans at 8", async () => {
    const { engine, dir, storage } = fixture();
    const root = await engine.start("task", undefined, undefined, dir, undefined, {
      difficulty: "5",
    });
    const five = await engine.transition(root.sessionId, "next");
    expect(five).toMatchObject({ currentStateName: "work", prompt: "Work with opus/high" });
    expect(five.history).toContainEqual(
      expect.objectContaining({
        event: "skip",
        detail: "skipped plan: stage plan has no model for difficulty 5",
      }),
    );
    expect(five.stack[0].state_visits).not.toHaveProperty("plan");
    expect(storage.read(root.sessionId)?.global_state_visits).not.toHaveProperty("task:plan");
    expect(five.context.stages_first).not.toHaveProperty("plan");
    expect(five.context).not.toHaveProperty("model_plan");
    expect(five.context).not.toHaveProperty("effort_plan");

    const next = async (difficulty: number, executor?: string) => {
      const session = await engine.start("task", undefined, root.sessionId, dir, undefined, {
        difficulty: String(difficulty),
        ...(executor ? { executor } : {}),
      });
      return engine.transition(session.sessionId, "next");
    };
    const codex = await next(2, "codex");
    expect(codex.context).toMatchObject({
      model_execute: "codex:gpt-6.1-terra",
      effort_execute: "high",
      account_execute: "codex-w1",
      accounts_execute: "codex-w1,codex-w2",
    });
    const claude = await next(2);
    expect(claude.context).toMatchObject({ model_execute: "sonnet", effort_execute: "high" });
    expect(claude.context).not.toHaveProperty("account_execute");
    const eight = await next(8);
    expect(eight).toMatchObject({ currentStateName: "plan", prompt: "Plan with opus/xhigh" });
    expect(eight.history.some(h => h.event === "skip")).toBe(false);
  });

  it("runs a state with any covered model or no difficulty and clears a previous stage choice on rescore", async () => {
    const source = TABLE.replace(
      "7-8: opus xhigh",
      "7-8: { model: codex:plan, effort: ultra, account: w1, fallback: opus xhigh }",
    );
    const both = STATES.replace("{{context.effort_plan}}", "{{context.model_execute}}");
    const { engine, dir } = fixture({ task: source + STATES, both: source + both });
    const root = await engine.start("task", undefined, undefined, dir);
    expect(await engine.transition(root.sessionId, "next")).toMatchObject({
      currentStateName: "plan",
    });
    const mixed = await engine.start("both", undefined, root.sessionId, dir, undefined, {
      difficulty: "5",
    });
    expect(await engine.transition(mixed.sessionId, "next")).toMatchObject({
      currentStateName: "plan",
    });
    const rescored = await engine.start("task", undefined, root.sessionId, dir, undefined, {
      difficulty: "8",
      executor: "codex",
    });
    expect(rescored.context.account_plan).toBe("w1");
    const five = await engine.transition(rescored.sessionId, "next", undefined, { difficulty: 5 });
    expect(five.currentStateName).toBe("work");
    for (const key of [
      "model_plan",
      "effort_plan",
      "account_plan",
      "accounts_plan",
      "codex_account_chain_plan",
    ])
      expect(five.context).not.toHaveProperty(key);
  });

  it("uses skips for initial, pushed, returned, skill and automatic action routes", async () => {
    const actions =
      TABLE +
      `initial: run
states:
  run:
    type: exec
    command: echo 5
    context_set: { difficulty: "{{stdout}}" }
    on_success: optional
    on_error: end
    success_prompt: Wrong route
  optional:
    type: exec
    command: echo {{context.model_plan}}
    on_success: end
    on_error: end
    on_skip: work
  work: { prompt: Routed, transitions: { done: end } }
  end: { terminal: true }
`;
    const initial = TABLE + STATES.replace("initial: claim", "initial: plan");
    const sub =
      TABLE +
      `initial: child
states:
  child: { sub_workflow: child, on_complete: plan, on_fail: end }
  plan:
    prompt: "Plan {{context.model_plan}}"
    on_skip: work
    transitions: { done: end }
  work: { prompt: "Work {{context.model_execute}}", transitions: { done: end } }
  end: { terminal: true }
`;
    const child =
      TABLE.replace("4-8: opus high", "4-8: sonnet high") +
      `initial: plan
states:
  plan:
    prompt: "Child plan {{context.model_plan}}"
    on_skip: work
    transitions: { done: end }
  work: { prompt: "Child work {{context.model_execute}}", transitions: { done: end } }
  end: { terminal: true }
`;
    const skill =
      TABLE +
      STATES.replace(
        "    transitions: { next: plan }",
        `    skills: [loaded]
    transitions: { next: gate }
  gate:
    skills: [loaded]
    transitions: { next: plan }`,
      );
    const { engine, dir, executor } = fixture({ task: initial, sub, child, actions, skill });
    const root = await engine.start("task", undefined, undefined, dir, undefined, {
      difficulty: "5",
    });
    expect(root.currentStateName).toBe("work");
    expect(root.stack[0].state_visits).toEqual({ work: 1 });
    const nested = await engine.start("sub", undefined, root.sessionId, dir, undefined, {
      difficulty: "5",
    });
    expect(nested.prompt).toBe("Child work sonnet");
    const popped = await engine.transition(nested.sessionId, "done");
    expect(popped).toMatchObject({ currentWorkflow: "sub", currentStateName: "work" });
    expect(popped.prompt).toContain("Work opus");
    expect(popped.history.filter(h => h.event === "skip").map(h => h.frame)).toEqual([1, 0]);

    const automatic = vi
      .spyOn(executor, "execute")
      .mockResolvedValue({ type: "exec", success: true, stdout: "5", exit_code: 0 });
    const routed = await engine.start("actions", undefined, root.sessionId, dir, undefined, {
      difficulty: "8",
    });
    expect(automatic).toHaveBeenCalledTimes(1);
    expect(routed).toMatchObject({ currentStateName: "work", prompt: "Routed" });
    expect(routed.history).toContainEqual(
      expect.objectContaining({
        detail: "skipped optional: stage plan has no model for difficulty 5",
      }),
    );

    const gate = await engine.start("skill", undefined, root.sessionId, dir);
    const read = await engine.transition(gate.sessionId, "next", undefined, {
      difficulty: 5,
      skills_loaded: "loaded",
    });
    expect(read.currentStateName).toBe("work");
    expect(read.history).toContainEqual(
      expect.objectContaining({ event: "skill_gate", from: "gate", to: "work" }),
    );
  });

  it("allows a skip to close the session at the transition cap", async () => {
    const source =
      TABLE +
      STATES.replace("initial: claim", "initial: claim\nmax_transitions: 1")
        .replace("next: plan", "next: plan, again: claim")
        .replace("on_skip: work", "on_skip: end")
        .replace("transitions: { next: work }", "transitions: { next: claim }");
    const { engine, dir, storage } = fixture({ task: source });
    const start = await engine.start("task", undefined, undefined, dir, undefined, {
      difficulty: "5",
    });
    await engine.transition(start.sessionId, "again");
    await engine.transition(start.sessionId, "next");
    expect(storage.read(start.sessionId)?.outcome).toBe("completed");
  });

  it("parses review class choices with the same Codex rules as stage ranges", async () => {
    const source =
      TABLE +
      `    review: { 1-10: fable high }
  review:
    light: { model: codex:review, effort: ultra, account: reviewer, fallback: sonnet medium }
` +
      STATES;
    const { engine, dir, storage } = fixture({ task: source });
    const start = await engine.start("task", undefined, undefined, dir, undefined, {
      difficulty: "5",
    });
    await engine.setContext(start.sessionId, "review_class", "light");
    expect(storage.read(start.sessionId)?.context).toMatchObject({
      review_model: "sonnet",
      review_effort: "medium",
      model_review: "sonnet",
    });
    await engine.setContext(start.sessionId, "executor", "codex");
    expect(storage.read(start.sessionId)?.context).toMatchObject({
      review_model: "codex:review",
      review_effort: "ultra",
      account_review: "reviewer",
    });
  });

  it.each([true, false])(
    "resolves review class accounts with only execute ranges (class first: %s)",
    async classFirst => {
      const { engine, dir, storage } = fixture({
        task: `model_table:
  stages:
    execute: { 1-10: opus high }
  review:
    light: { model: codex:review, effort: ultra, account: [one, two], fallback: sonnet medium }
initial: claim
states:
  claim:
    prompt: "Review with {{context.review_model}}/{{context.review_effort}}"
    transitions: { done: end }
  end: { terminal: true }
`,
      });
      const start = await engine.start("task", undefined, undefined, dir, undefined, {
        difficulty: "5",
        ...(classFirst ? {} : { executor: "codex" }),
      });
      await engine.setContext(start.sessionId, "review_class", "light");
      if (classFirst) {
        expect(storage.read(start.sessionId)?.context).toMatchObject({
          review_model: "sonnet",
          review_effort: "medium",
        });
        await engine.setContext(start.sessionId, "executor", "codex");
      }
      expect(storage.read(start.sessionId)?.context).toMatchObject({
        review_model: "codex:review",
        review_effort: "ultra",
        account_review: "one",
        accounts_review: "one,two",
      });
      await engine.setContext(start.sessionId, "executor_fallback", "Codex unavailable");
      const fallback = storage.read(start.sessionId)?.context;
      expect(fallback).toMatchObject({ review_model: "sonnet", review_effort: "medium" });
      expect(fallback).not.toHaveProperty("account_review");
      expect(fallback).not.toHaveProperty("accounts_review");
    },
  );

  it("rejects a skip cycle without writing a move", async () => {
    const { engine, dir, storage } = fixture({
      task: TABLE + STATES.replace("on_skip: work", "on_skip: plan"),
    });
    const start = await engine.start("task", undefined, undefined, dir, undefined, {
      difficulty: "5",
    });
    const before = storage.read(start.sessionId);
    await expect(engine.transition(start.sessionId, "next")).rejects.toThrow(/on_skip.*loop/);
    expect(storage.read(start.sessionId)).toBe(before);
  });

  it.each([
    [
      "old standalone rows",
      "model_table:\n  rows: [{ upto: 10, model: opus, effort: high }]\n",
      /wf-validate --convert-model-table/,
    ],
    [
      "old stage rows",
      TABLE.replace(
        "7-8: opus xhigh\n      9-10: fable xhigh",
        "- { upto: 10, model: opus, effort: high }",
      ),
      /wf-validate --convert-model-table/,
    ],
    ["overlap", TABLE.replace("9-10: fable", "8-10: fable"), /overlaps/],
    [
      "order",
      TABLE.replace(
        "7-8: opus xhigh\n      9-10: fable xhigh",
        "9-10: fable xhigh\n      7-8: opus xhigh",
      ),
      /out of order/,
    ],
    ["execute gap", TABLE.replace("4-8: opus", "5-8: opus"), /execute.*without gaps/],
    ["fix gap", TABLE + "    fix: { 1-9: opus high }\n", /fix.*without gaps/],
    ["missing effort", TABLE.replace("7-8: opus xhigh", "7-8: opus"), /expected <model> <effort>/],
    [
      "Claude fallback",
      TABLE.replace(
        "7-8: opus xhigh",
        "7-8: { model: opus, effort: xhigh, fallback: sonnet high }",
      ),
      /belong to a Codex row/,
    ],
    ["backwards bounds", TABLE.replace("7-8: opus", "8-7: opus"), /invalid difficulty range/],
  ])("rejects %s at load", (_name, table, diagnostic) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { loader } = fixture({ task: table + STATES });
    expect(loader.get("task")).toBeUndefined();
    expect(loader.broken()[0].reason).toMatch(diagnostic);
  });

  it("requires a real on_skip target when the state can skip", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { loader } = fixture({
      absent: TABLE + STATES.replace("    on_skip: work\n", ""),
      typo: TABLE + STATES.replace("on_skip: work", "on_skip: nowhere"),
    });
    expect(loader.names()).toEqual([]);
    expect(loader.broken().map(file => file.reason)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('state "plan" needs on_skip'),
        expect.stringContaining('on_skip → unknown state "nowhere"'),
      ]),
    );
  });

  it("honors singleton source order, escalates only execute and fix, and keeps gaps under Codex defaults", () => {
    const source =
      TABLE.replace("7-8: opus xhigh", "7-8: opus xhigh\n      9: fable high")
        .replace("9-10: fable xhigh", "10: fable xhigh")
        .replace(
          "1-3: { model: codex:gpt-6.1-terra, effort: high, account: [codex-w1, codex-w2], fallback: sonnet high }",
          "1-3: sonnet high",
        ) +
      `    fix: { 1-6: sonnet high, 7-10: opus xhigh }
  escalate: { work: 1, claim: 2 }
`;
    const table = readTable(`name: task\n${source}${STATES}`);
    const visits = { work: 1, claim: 2 };
    expect(chooseStages(table, 9, visits).plan).toMatchObject({
      model: "fable",
      effort: "high",
      escalations: 0,
    });
    expect(chooseStages(table, 2, visits)).toMatchObject({
      execute: { model: "fable", escalations: 2 },
      fix: { model: "opus", escalations: 1 },
    });
    expect(chooseStages(withDefaultCodexRows(table, "w1"), 5, {}, true)).not.toHaveProperty("plan");
    expect(
      chooseStages(withDefaultCodexRows(table, "w1", true), 5, {}, true, true),
    ).not.toHaveProperty("plan");
    const { loader } = fixture({
      task:
        source.replace(
          "7-8: opus xhigh\n      9: fable high",
          "9: fable high\n      7-8: opus xhigh",
        ) + STATES,
    });
    expect(loader.broken()[0].reason).toMatch(/out of order/);
  });
});

describe("model table migration", () => {
  it("converts every bundled table and preserves its resolved choices at all ten difficulties", () => {
    const fixturePath = path.join(
      ROOT,
      "src",
      "fixtures",
      "bundled-model-tables-before-ranges.yaml",
    );
    const legacy = parse(fs.readFileSync(fixturePath, "utf8")) as Record<
      string,
      {
        model_table: { stages: Record<string, { upto: number; model: string; effort: string }[]> };
      }
    >;
    const { dir } = fixture({});
    const loader = new Loader(TEMPLATES, dir, null);
    expect(loader.broken()).toEqual([]);
    // research-task was written with ranges: it has no older form to convert from.
    const bundled = [...loader.getAll()].filter(
      ([name, def]) => def.model_table !== undefined && name !== "research-task",
    );
    expect(bundled.map(([name]) => `${name}.yaml`).sort()).toEqual(Object.keys(legacy).sort());
    for (const [file, { model_table: before }] of Object.entries(legacy)) {
      const bundledText = fs.readFileSync(path.join(TEMPLATES, file), "utf8");
      const { model_table: originalTable } = parse(bundledText) as {
        model_table: { stages: Record<string, unknown> };
      };
      // A stage declared with no range (an off switch a project's settings turn on) has no old-format rows.
      const declaredOff = Object.keys(originalTable.stages).filter(
        stage => Object.keys(originalTable.stages[stage] as object).length === 0,
      );
      const start = bundledText.indexOf("\nmodel_table:") + 1;
      const statesBoundary = bundledText.indexOf("\n\n", start);
      const previous =
        bundledText.slice(0, start) +
        stringify({ model_table: before }).trimEnd() +
        bundledText.slice(statesBoundary);
      fs.writeFileSync(path.join(dir, file), previous);
      expect(runValidate(["--convert-model-table", file], {}, dir)).toMatchObject({
        code: 0,
        lines: [expect.stringContaining("converted ")],
      });
      const migrated = fs.readFileSync(path.join(dir, file), "utf8");
      const expectedTable = structuredClone(originalTable);
      for (const stage of declaredOff) delete expectedTable.stages[stage];
      expect(parse(migrated)).toMatchObject({ model_table: expectedTable });
      expect(
        changedRows(stagePicks({ model_table: before }), stagePicks(parseWorkflowSource(migrated))),
      ).toEqual([]);
      const table = readTable(migrated);
      for (let d = 1; d <= 10; d++) {
        const choices = chooseStages(table, d, {});
        for (const [stage, rows] of Object.entries(before.stages)) {
          const expected = rows.find(row => d <= row.upto)!;
          expect(choices[stage], `${file} ${stage} difficulty ${d}`).toMatchObject({
            model: expected.model,
            effort: expected.effort,
          });
          expect(choices[stage].account).toBeUndefined();
        }
        expect(chooseModel(table, d, {})).toEqual(choices.execute);
      }
      expect(runValidate(["--convert-model-table", file], {}, dir)).toMatchObject({
        code: 0,
        lines: [expect.stringContaining("unchanged ")],
      });
    }
  });

  it("migrates settings JSON to YAML and honors a local replacement range", () => {
    const { dir, loader } = fixture();
    const project = path.join(dir, "project");
    const settings = path.join(project, ".claude", "workflows");
    fs.mkdirSync(settings, { recursive: true });
    fs.mkdirSync(path.join(project, ".git"));
    const legacy = path.join(settings, "settings.json");
    const shared = path.join(settings, "settings.yaml");
    const local = path.join(settings, "settings.local.yaml");
    const old = `{
  "priority" : "high",
  "model_table": {"task":{"execute":[{"upto":8,"model":"opus","effort":"high"},{"upto":10,"model":"fable","effort":"xhigh"}],"plan":[{"upto":10,"model":"sonnet","effort":"high"}]}},
  "agents" : {"max_live": 3}
}
`;
    fs.writeFileSync(legacy, old);
    const wf = loader.get("task")!;
    expect(() => projectModelTable(project, "task", wf.model_table!, wf)).toThrow(
      /settings\.json.*wf-validate --convert-model-table/,
    );
    expect(runValidate(["--convert-model-table", legacy], {}, dir).code).toBe(0);
    const migrated = fs.readFileSync(shared, "utf8");
    expect(fs.existsSync(legacy)).toBe(false);
    expect(parse(migrated)).toMatchObject({
      priority: "high",
      agents: { max_live: 3 },
      model_table: {
        task: {
          execute: { "1-8": "opus high", "9-10": "fable xhigh" },
          plan: { "1-10": "sonnet high" },
        },
      },
    });
    expect(runValidate(["--convert-model-table", shared], {}, dir).lines[0]).toContain("unchanged");
    expect(fs.readFileSync(shared, "utf8")).toBe(migrated);
    fs.writeFileSync(
      local,
      '{"model_table":{"task":{"plan":{"7-8":"opus xhigh","10":"fable high"}}}}\n',
    );
    const over = projectModelTable(project, "task", wf.model_table!, wf);
    expect(chooseStages(over, 5, {})).not.toHaveProperty("plan");
    expect(chooseStages(over, 10, {}).plan).toMatchObject({ model: "fable", effort: "high" });
  });

  it("preserves YAML comments and unrelated text when moving old rows to execute", () => {
    const { dir } = fixture({});
    const file = path.join(dir, "legacy.yaml");
    const old = `name: legacy  # same
model_table: # table
    rows:
      # first row
      - upto: 3 # upper bound
        model: codex:test
        effort: ultra
        account: [one, two]
        fallback: { model: sonnet, effort: high } # fallback
      - { upto: 10, model: opus, effort: high } # last row
    # stages header
    stages:
      plan: { 1-10: opus high }
    review:
      light: { model: sonnet, effort: medium }
# same after
initial: claim
states:
  claim: { terminal: true }
`;
    fs.writeFileSync(file, old);
    expect(runValidate(["--convert-model-table", file], {}, dir).code).toBe(0);
    const migrated = fs.readFileSync(file, "utf8");
    expect(migrated).toMatch(/^name: legacy {2}# same\nmodel_table:/);
    expect(migrated).toContain(old.slice(old.indexOf("# same after")));
    for (const comment of [
      "# table",
      "# first row",
      "# upper bound",
      "# fallback",
      "# last row",
      "# stages header",
    ])
      expect(migrated).toContain(comment);
    const t = readTable(migrated);
    expect(chooseModel(t, 3, {}, true)).toMatchObject({
      model: "codex:test",
      effort: "ultra",
      account: "one",
      accounts: ["one", "two"],
    });
    expect(chooseModel(t, 3, {})).toMatchObject({ model: "sonnet", effort: "high" });
    expect(t.review?.light).toEqual({ model: "sonnet", effort: "medium" });
  });

  it("preserves the fallback header and child comments when compacting a YAML choice", () => {
    const { dir } = fixture({});
    const file = path.join(dir, "legacy.yaml");
    fs.writeFileSync(
      file,
      `name: legacy
model_table:
  rows:
    - upto: 10
      model: codex:test
      effort: high
      account: one
      fallback: # use Claude if Codex is unavailable
        model: sonnet # keep this model
        effort: medium
initial: claim
states:
  claim: { terminal: true }
`,
    );
    expect(runValidate(["--convert-model-table", file], {}, dir).code).toBe(0);
    const migrated = fs.readFileSync(file, "utf8");
    expect(migrated).toContain("# use Claude if Codex is unavailable");
    expect(migrated).toContain("# keep this model");
    expect(chooseModel(readTable(migrated), 5, {})).toMatchObject({
      model: "sonnet",
      effort: "medium",
    });
  });
});
