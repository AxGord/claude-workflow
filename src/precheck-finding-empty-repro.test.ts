import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTools } from "./tools.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, trustStoreFor } from "./test-helpers.js";

// ENG-PARENT-EDITED-PRECHECK: `parent_edited` from `blocked` ran the gate at once. A parent's "the worker will rebase, amend,
// then the gate runs" taken before the worker was done sent the line to gate_failed (exit 3, red mark) instead of back to
// `blocked`. The REAL engine runs the REAL engine-task.yaml and the REAL gate command; only the leased check is a stub.
const root = resolve(__dirname, "..");
const WORKFLOW = join(root, ".claude/workflows/engine-task.yaml");
vi.spyOn(os, "uptime").mockReturnValue(1000);
let seq = 0;

const git = (cwd: string, ...a: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      ...a,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Def = {
  states: Record<string, { command?: string; env?: Record<string, string>; resource?: unknown }>;
};

/** A session of engine-task parked in `blocked` with one committed branch commit; `gateRuns()` counts runs of the check stub. */
async function sandbox(gateFails = false) {
  const TASK = `T-PEP-${process.pid}-${++seq}`;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-pep-")));
  dirs.push(base);
  const main = join(base, "main");
  const WT = join(base, ".wt", "main", TASK);
  mkdirSync(main);
  git(main, "init", "-q", "-b", "master");
  // Workflow commands run Git separately from the helper and inherit this repository config.
  git(main, "config", "commit.gpgsign", "false");
  git(main, "config", "tag.gpgsign", "false");
  writeFileSync(join(main, "CHANGELOG.md"), "## Unreleased\n");
  mkdirSync(join(main, "src"));
  mkdirSync(join(main, "scripts"));
  writeFileSync(
    join(main, "scripts/keep-gate-output.mjs"),
    readFileSync(join(root, "scripts/keep-gate-output.mjs")),
  );
  writeFileSync(join(main, "src/y.ts"), "const l1 = 1;\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "base");
  mkdirSync(join(base, "batch"));
  const queue = join(base, "batch", "queue.yaml");
  writeFileSync(queue, `  - id: ${TASK}\n    kind: feature\n`);

  const counter = join(base, "runs");
  const stub = join(base, "check-stub.sh");
  writeFileSync(
    stub,
    `#!/bin/sh\necho x >> "${counter}"\necho "GATE_SENTINEL: failing check"\nexit ${gateFails ? 1 : 0}\n`,
  );
  chmodSync(stub, 0o755);

  const def = parse(readFileSync(WORKFLOW, "utf8")) as Def;
  for (const s of ["project_gate", "project_gate_rebased", "parent_edited_gate", "regate_gate"]) {
    def.states[s].env = { ...def.states[s].env, CHECK: stub };
    delete def.states[s].resource;
  }
  def.states.project_land.command = `echo 'stub: would land'; exit 9`;
  delete def.states.project_land.resource;
  const project = join(base, "project-workflows");
  mkdirSync(project);
  writeFileSync(join(project, "engine-task.yaml"), stringify(def));
  const loader = new Loader(
    join(root, "templates"),
    join(base, "global"),
    project,
    trustStoreFor(join(project, "engine-task.yaml")),
  );
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, loader, new Executor());
  const first = await engine.start("engine-task", undefined, undefined, main, undefined, {
    task: TASK,
    queue_file: queue,
  });
  const id = first.sessionId;
  const to = (t: string) => engine.transition(id, t);
  await to("prepare");
  writeFileSync(join(WT, "src/y.ts"), "const l1 = 11;\n");
  writeFileSync(join(WT, "CHANGELOG.md"), "## Unreleased\n- slice\n");
  git(WT, "add", ".");
  git(WT, "commit", "-q", "-m", "the change");
  await to("blocked");
  const gateRuns = () =>
    existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").length : 0;
  const precheckOut = () => String(storage.read(id)!.context.precheck_out);
  const handlers = new Map<
    string,
    (args: object) => Promise<{ content: Array<{ text: string }> }>
  >();
  registerTools(
    {
      registerTool: (name: string, _schema: unknown, handler: never) => handlers.set(name, handler),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const reply = async () =>
    (await handlers.get("transition")!({ session_id: id, transition: "parent_edited" })).content[0]
      .text;
  const status = async () => (await handlers.get("status")!({ session_id: id })).content[0].text;
  return { to, gateRuns, main, WT, precheckOut, reply, status };
}

describe("precheck and gate findings reach the transition reply", () => {
  it("reports the moved master in the blocked prompt and transition reply", async () => {
    const { main, WT, reply, precheckOut } = await sandbox();
    writeFileSync(join(main, "other.txt"), "master moved\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "master moved");
    const master = git(main, "rev-parse", "--short", "master");
    const head = git(WT, "rev-parse", "--short", "HEAD");
    const text = await reply();
    for (const result of [precheckOut(), text]) {
      expect(result).toContain(`not rebased onto master ${master}; branch HEAD ${head}`);
    }
  }, 60000);

  it("reports the failing gate output in its transition reply", async () => {
    const { reply, status, to } = await sandbox(true);
    const text = await reply();
    const current = await status();
    for (const result of [current, text]) {
      expect(result).toContain("GATE_SENTINEL: failing check");
      expect(result).toContain("Retained gate output:");
    }
    await to("close");
    const again = await reply();
    expect(again).toContain("GATE_SENTINEL: failing check");
    expect(again).toContain("Retained gate output:");
  }, 60000);
});
