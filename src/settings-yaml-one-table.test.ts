import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { Loader } from "./loader.js";
import { chooseStages } from "./model-table.js";
import { Modifier } from "./modifier.js";
import {
  projectCodexAccounts,
  projectCodexDefaults,
  projectCodexWhenAllLimited,
  projectModelTable,
} from "./project-settings.js";
import { createTestEngine, InMemoryStorage, SIMPLE_WORKFLOW } from "./test-helpers.js";
import { TrustStore } from "./trust.js";
import { ModelTableObjectSchema } from "./types.js";
import { runValidate } from "./validate-cli.js";

const TABLE = ModelTableObjectSchema.parse({
  stages: { execute: { "1-10": "sonnet high" }, fix: { "1-10": "opus high" } },
});
const ACCOUNTS = { "codex-w1": "~/.codex-w1", "codex-w2": "~/.codex-w2" };
const DEFAULT_ACCOUNT = ["codex-w1", "codex-w2"];
const CONVERT = "--convert-model-table";

function fixture() {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-settings-yaml-")));
  const dir = path.join(cwd, ".claude", "workflows");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(cwd, ".git"));
  const file = (name: string) => path.join(dir, name);
  const write = (name: string, value: string | object) =>
    fs.writeFileSync(file(name), typeof value === "string" ? value : JSON.stringify(value));
  return { cwd, dir, file, write };
}

it("selects the same account, model and effort at every difficulty as the equivalent old JSON", () => {
  const yaml = fixture();
  yaml.write(
    "settings.yaml",
    `codex:
  accounts:
    codex-w1: ~/.codex-w1
    codex-w2: ~/.codex-w2
  default_account: [codex-w1, codex-w2]
  default_bands:
    1-4: terra high
    5-6: sol high
    7-10: { model: gpt-6.2-astra, effort: xhigh, account: [codex-w1, codex-w2] }
`,
  );
  const old = fixture();
  const choices = [
    { upto: 4, model: "terra", effort: "high" },
    { upto: 6, model: "sol", effort: "high" },
    { upto: 10, model: "gpt-6.2-astra", effort: "xhigh" },
  ];
  const bands = choices.map(({ upto, ...choice }) => ({
    upto,
    chain: DEFAULT_ACCOUNT.map(account => ({ account, ...choice })),
  }));
  old.write("settings.json", { codex: { accounts: ACCOUNTS, default_bands: bands } });
  expect(runValidate([CONVERT, old.file("settings.json")]).code).toBe(0);
  const authored = projectCodexDefaults(yaml.cwd, TABLE).table;
  const converted = projectCodexDefaults(old.cwd, TABLE).table;
  for (let difficulty = 1; difficulty <= 10; difficulty++) {
    const pick = (table: typeof TABLE) => chooseStages(table, difficulty, {}, true).execute;
    expect(pick(authored)).toEqual(pick(converted));
    const band = bands.find(({ upto }) => difficulty <= upto);
    expect(pick(authored).accountChain).toEqual(band?.chain);
  }
});

it("refuses legacy settings at start and in a wf-run command even with an explicit priority", async () => {
  const { cwd, file, write } = fixture();
  const { engine } = createTestEngine({ task: SIMPLE_WORKFLOW });
  write("settings.yaml", "priority: normal\n");
  write("settings.json", { priority: "low" });
  write("settings.local.json", { priority: "high" });
  const diagnostic = /settings\.json.*settings\.local\.json.*wf-validate --convert-model-table/;
  await expect(engine.start("task", "test", undefined, cwd, "urgent")).rejects.toThrow(diagnostic);
  const cli = path.join(cwd, "wf-run.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("./wf-run.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: cli,
    logLevel: "silent",
  });
  const result = spawnSync(
    process.execPath,
    [cli, "--priority", "0", "--fail-open", "--", "/usr/bin/true"],
    { cwd, env: { ...process.env, WF_POOL_DIR: path.join(cwd, "pool") }, encoding: "utf8" },
  );
  expect(result.status).toBe(64);
  expect(result.stderr).toMatch(diagnostic);
  expect(fs.existsSync(file("settings.json"))).toBe(true);
});

it.each([
  ["1-4: terra high\n    6-10: sol high", /without gaps/],
  ["1-5: terra high\n    5-10: sol high", /overlaps/],
  ["2-10: sol high\n    1: terra high", /out of order/],
])("rejects invalid Codex ranges in source order: %s", (ranges, error) => {
  const { cwd, write } = fixture();
  for (const [prefix, indent] of [
    ["default_bands:", "    "],
    ["stage_bands:\n    execute:", "      "],
  ]) {
    write(
      "settings.yaml",
      `codex:\n  ${prefix}\n${indent}${ranges.replaceAll("\n    ", `\n${indent}`)}\n`,
    );
    expect(() => projectCodexDefaults(cwd, TABLE)).toThrow(error);
  }
});

it("converts both settings layers and preserves mixed chains and declared stage overrides", () => {
  const { cwd, file, write } = fixture();
  const mixed = [
    { account: "codex-w2", model: "terra" },
    { account: "codex-w1", model: "sol", effort: "ultra" },
  ];
  const uniform = DEFAULT_ACCOUNT.map(account => ({ account, model: "astra", effort: "xhigh" }));
  write("settings.json", {
    codex: {
      accounts: ACCOUNTS,
      default_account: DEFAULT_ACCOUNT,
      on_failure: "wait",
      default_bands: [{ upto: 10, chain: mixed }],
      stage_bands: { fix: [{ upto: 10, chain: uniform }] },
    },
    model_table: { task: { execute: [{ upto: 10, model: "sonnet", effort: "medium" }] } },
  });
  write("settings.local.json", {
    codex: {
      accounts: { "codex-w2": "~/.codex-local" },
      stage_bands: { execute: [{ upto: 10, chain: mixed }] },
    },
    model_table: { task: { execute: [{ upto: 10, model: "opus", effort: "xhigh" }] } },
  });
  fs.chmodSync(file("settings.local.json"), 0o600);
  const inputs = ["settings.json", "settings.local.json"].map(file);
  const outputs = ["settings.yaml", "settings.local.yaml"].map(file);
  const convert = () => runValidate([CONVERT, ...inputs]);
  expect(convert()).toEqual({
    code: 0,
    lines: inputs.map((source, i) => `converted ${source} -> ${outputs[i]}`),
  });
  for (const input of inputs) expect(fs.existsSync(input)).toBe(false);
  expect(fs.statSync(outputs[1]).mode & 0o777).toBe(0o600);
  const contents = () => outputs.map(output => fs.readFileSync(output, "utf8"));
  const before = contents();
  expect(convert()).toEqual({ code: 0, lines: outputs.map(file => `unchanged ${file}`) });
  expect(contents()).toEqual(before);
  expect(parse(before[0])).toMatchObject({
    codex: { default_account: DEFAULT_ACCOUNT, default_bands: { "1-10": mixed } },
    model_table: { task: { execute: { "1-10": "sonnet medium" } } },
  });
  expect(projectCodexAccounts(cwd)).toEqual({ ...ACCOUNTS, "codex-w2": "~/.codex-local" });
  expect(projectCodexWhenAllLimited(cwd)).toBe("wait");
  const overridden = projectModelTable(cwd, "task", TABLE, { initial: "s", states: {} });
  expect(chooseStages(overridden, 10, {}).execute).toMatchObject({
    model: "opus",
    effort: "xhigh",
  });
  const { table } = projectCodexDefaults(cwd, overridden, true);
  const stages = chooseStages(table, 10, {}, true);
  expect(stages.execute.accountChain).toEqual(mixed);
  expect(stages.fix.accountChain).toEqual(uniform);
});

it("keeps conflicting YAML and can finish a conversion that already published its output", () => {
  const { cwd, file, write } = fixture();
  write("settings.local.json", { priority: "low" });
  write("settings.local.yaml", "priority: high\n");
  const convert = () => runValidate([CONVERT, ".claude/workflows/settings.local.json"], {}, cwd);
  expect(convert()).toMatchObject({
    code: 1,
    lines: [expect.stringContaining("destination already exists")],
  });
  expect(fs.readFileSync(file("settings.local.yaml"), "utf8")).toBe("priority: high\n");
  expect(fs.readFileSync(file("settings.local.json"), "utf8")).toBe('{"priority":"low"}');
  write("settings.local.yaml", "priority: low\n");
  expect(convert().code).toBe(0);
  expect(fs.existsSync(file("settings.local.json"))).toBe(false);
});

it("reserves settings YAML paths from workflow loading, creation and deletion", async () => {
  const { cwd, dir, file, write } = fixture();
  const global = path.join(cwd, "global");
  const source = { name: "settings", ...SIMPLE_WORKFLOW };
  write("settings.yaml", source);
  const projectLoader = new Loader(null, global, dir, TrustStore.describeOnly());
  expect(projectLoader.get("settings")).toBeUndefined();
  expect(runValidate([], { WORKFLOW_DIR: global }, cwd)).toEqual({
    code: 0,
    lines: [`note: no workflow files in ${dir}`],
  });
  const modifier = new Modifier(new InMemoryStorage(), projectLoader);
  await expect(modifier.create("settings", SIMPLE_WORKFLOW, "project")).rejects.toThrow("reserved");
  expect(() => projectLoader.delete("settings", "project")).toThrow("not found");
  expect(JSON.parse(fs.readFileSync(file("settings.yaml"), "utf8"))).toEqual(source);
});

it("loads and validates settings.yaml in the global workflow directory", () => {
  const project = fixture();
  const global = fixture();
  const env = { WORKFLOW_DIR: global.dir };
  global.write("settings.yaml", { name: "settings", ...SIMPLE_WORKFLOW });
  const loader = new Loader(null, global.dir, project.dir, TrustStore.describeOnly());
  expect.soft(loader.get("settings")?.initial).toBe(SIMPLE_WORKFLOW.initial);
  for (const target of [global.dir, global.file("settings.yaml")])
    expect
      .soft(runValidate([target], env, project.cwd))
      .toEqual({ code: 0, lines: ["ok settings"] });
  global.write("settings.local.yaml", "name: [unclosed\n");
  expect(runValidate([global.file("settings.local.yaml")], env, project.cwd)).toEqual({
    code: 1,
    lines: [expect.stringContaining(`fail ${global.file("settings.local.yaml")}:`)],
  });
});

it.each(["global", undefined] as const)(
  "creates a global workflow named settings and deletes it with scope %s",
  async scope => {
    const project = fixture();
    const global = fixture();
    const loader = new Loader(null, global.dir, project.dir, TrustStore.describeOnly());
    const modifier = new Modifier(new InMemoryStorage(), loader);
    project.write("settings.yaml", "priority: high\n");
    await expect(modifier.create("settings", SIMPLE_WORKFLOW, "global")).resolves.toBe(
      global.file("settings.yaml"),
    );
    expect(loader.delete("settings", scope)).toBe(global.file("settings.yaml"));
    expect(fs.existsSync(global.file("settings.yaml"))).toBe(false);
    expect(fs.readFileSync(project.file("settings.yaml"), "utf8")).toBe("priority: high\n");
  },
);

it.each(["settings.json", ".claude/workflows/settings.json"])(
  "converts a JSON workflow named %s in place",
  relative => {
    const { cwd } = fixture();
    const source = path.join(cwd, relative);
    fs.writeFileSync(
      source,
      JSON.stringify({
        name: "settings",
        ...SIMPLE_WORKFLOW,
        model_table: { rows: [{ upto: 10, model: "sonnet", effort: "high" }] },
      }),
    );
    const convert = () => runValidate([CONVERT, relative], {}, cwd);
    expect(convert()).toEqual({ code: 0, lines: [`converted ${source}`] });
    expect(JSON.parse(fs.readFileSync(source, "utf8"))).toEqual({
      name: "settings",
      ...SIMPLE_WORKFLOW,
      model_table: { stages: { execute: { "1-10": "sonnet high" } } },
    });
    expect(fs.existsSync(source.replace(/\.json$/, ".yaml"))).toBe(false);
    expect(convert()).toEqual({ code: 0, lines: [`unchanged ${source}`] });
  },
);

it.each(["standalone", "global"])(
  "converts and validates a %s YAML workflow named settings.yaml",
  scope => {
    const { cwd, dir } = fixture();
    const env = scope === "global" ? { WORKFLOW_DIR: dir } : {};
    const source = path.join(scope === "global" ? dir : cwd, "settings.yaml");
    fs.writeFileSync(
      source,
      stringify({
        name: "settings",
        ...SIMPLE_WORKFLOW,
        model_table: { rows: [{ upto: 10, model: "sonnet", effort: "high" }] },
      }),
    );
    expect(runValidate([CONVERT, source], env, cwd)).toEqual({
      code: 0,
      lines: [`converted ${source}`],
    });
    expect(runValidate([source], env, cwd)).toEqual({ code: 0, lines: ["ok settings"] });
  },
);
