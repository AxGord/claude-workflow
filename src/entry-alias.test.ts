import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { Engine } from "./engine.js";
import { resetEntryAliasReports } from "./entry-alias.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Storage } from "./storage.js";
import { registerTools } from "./tools.js";
import { cleanupDir } from "./test-helpers.js";

// ENG-ENTRY-WORKFLOW-RENAME: the bundled entry workflow is `entry`; `master` is its deprecated alias.

const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const dirs: string[] = [];
let errors: MockInstance<typeof console.error>;

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wf-entry-alias-"));
  dirs.push(d);
  return d;
}

const flow = (text: string) => ({
  initial: "a",
  states: { a: { prompt: text, transitions: { go: "z" } }, z: { terminal: true } },
});

/** A project tier directory holding one file per `[file name, definition]`. */
function projectTier(files: Record<string, object>): { global: string; project: string } {
  const root = tmp();
  const project = path.join(root, "proj", ".claude", "workflows");
  fs.mkdirSync(project, { recursive: true });
  for (const [file, def] of Object.entries(files))
    fs.writeFileSync(path.join(project, file), YAML.stringify(def));
  return { global: path.join(root, "global"), project };
}

const deprecations = (): string[] =>
  errors.mock.calls.map(c => String(c[0])).filter(l => l.startsWith("Deprecated:"));

beforeEach(() => {
  resetEntryAliasReports();
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

describe("the bundled entry workflow", () => {
  it("is named entry, and master is no workflow of its own", () => {
    const t = projectTier({});
    const loader = new Loader(TEMPLATES, t.global, t.project);
    expect(loader.names()).toContain("entry");
    expect(loader.names()).not.toContain("master");
    expect(loader.get("entry")?.name).toBe("entry");
    expect(fs.existsSync(path.join(TEMPLATES, "master.yaml"))).toBe(false);
  });

  it("is what start() opens by name, and the old name opens the same workflow", async () => {
    const t = projectTier({});
    const engine = new Engine(
      new Storage(tmp(), { eventLog: false }),
      new Loader(TEMPLATES, t.global, t.project),
      new Executor(),
    );
    const status = await engine.start("master");
    expect(status.currentWorkflow).toBe("entry");
    expect(deprecations()).toHaveLength(1);
    expect(deprecations()[0]).toContain('"entry"');
  });
});

describe("the deprecated name master", () => {
  it("logs one line per source and process, not one per call", () => {
    const t = projectTier({});
    const loader = new Loader(TEMPLATES, t.global, t.project);
    for (let i = 0; i < 3; i++) expect(loader.get("master")).toBeDefined();
    expect(deprecations()).toHaveLength(1);
  });

  it("resolves for `extends: master` of a project heir", () => {
    const t = projectTier({
      "mine.yaml": { name: "mine", extends: "master", description: "heir of the entry workflow" },
    });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    const heir = loader.get("mine");
    expect(heir?.description).toBe("heir of the entry workflow");
    expect(heir?.initial).toBe(loader.get("entry")?.initial);
    expect(Object.keys(heir?.states ?? {})).toEqual(Object.keys(loader.get("entry")!.states));
    expect(deprecations().some(l => l.includes("extends in"))).toBe(true);
  });

  it("makes a project master.yaml an override of entry: extends: entry inherits the bundled one", () => {
    const t = projectTier({
      "master.yaml": {
        name: "master",
        extends: "entry",
        description: "the project's own entry",
        states: { project_extra: { prompt: "extra", transitions: { back: "route" } } },
      },
    });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    const entry = loader.get("entry");
    expect(entry?.description).toBe("the project's own entry");
    expect(entry?.states.project_extra).toBeDefined();
    expect(entry?.states.route).toBeDefined();
    expect(loader.names()).not.toContain("master");
    expect([...loader.projectWorkflows().keys()]).toEqual(["entry"]);
    expect(deprecations().some(l => l.includes("master.yaml"))).toBe(true);
  });

  it("makes a project entry.yaml an override of entry, with no deprecation line", () => {
    const t = projectTier({
      "entry.yaml": { name: "entry", extends: "entry", description: "the project's own entry" },
    });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    expect(loader.get("entry")?.description).toBe("the project's own entry");
    expect(deprecations()).toEqual([]);
  });

  it("resolves for sub_workflow: master", () => {
    const t = projectTier({
      "wrap.yaml": {
        name: "wrap",
        initial: "go",
        states: { go: { sub_workflow: "master", on_complete: "z" }, z: { terminal: true } },
      },
    });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    expect(loader.validateReferences()).toEqual([]);
  });

  it("entry.yaml and master.yaml in one directory is one error naming both files; the bundled entry stays", () => {
    const t = projectTier({
      "entry.yaml": { name: "entry", ...flow("PROJECT ENTRY") },
      "master.yaml": { name: "master", ...flow("PROJECT MASTER") },
    });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    const broken = loader.broken().filter(b => b.name === "entry");
    expect(broken).toHaveLength(1);
    expect(broken[0].reason).toContain("entry.yaml");
    expect(broken[0].reason).toContain("master.yaml");
    expect(loader.brokenNote("master")).toContain("master.yaml");
    expect(loader.get("entry")?.description).not.toContain("PROJECT");
    expect(loader.get("entry")?.states.a).toBeUndefined();
    expect(loader.get("entry")?.states.route).toBeDefined();
  });

  it("the files NAMED entry.yaml and master.yaml clash whatever names they declare, with one diagnostic", () => {
    const t = projectTier({
      "entry.yaml": { name: "one", ...flow("ONE") },
      "master.yaml": { name: "two", ...flow("TWO") },
    });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    const broken = loader.broken();
    expect(broken).toHaveLength(1);
    expect(broken[0].reason).toContain("entry.yaml");
    expect(broken[0].reason).toContain("master.yaml");
    expect(loader.get("one")).toBeUndefined();
    expect(loader.get("two")).toBeUndefined();
  });

  it("two files of one stem (master.yaml, master.yml) are no entry clash", () => {
    const t = projectTier({
      "master.yaml": { name: "one", ...flow("ONE") },
      "master.yml": { name: "two", ...flow("TWO") },
    });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    expect(loader.broken()).toEqual([]);
    expect(loader.get("one")).toBeDefined();
    expect(loader.get("two")).toBeDefined();
  });

  it("delete of entry leaves a master.yaml that declares another workflow alone", () => {
    const t = projectTier({ "master.yaml": { name: "custom", ...flow("CUSTOM") } });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    expect(() => loader.delete("entry", "project")).toThrow(/not found/);
    expect(fs.existsSync(path.join(t.project, "master.yaml"))).toBe(true);
  });

  it("deletes a legacy master.yaml asked for as master or entry", () => {
    const t = projectTier({ "master.yaml": { name: "master", ...flow("LEGACY") } });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    const file = path.join(t.project, "master.yaml");
    expect(loader.delete("entry", "project")).toBe(file);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("resumes a saved session whose stack says master, as entry", async () => {
    const t = projectTier({});
    const stateDir = tmp();
    const first = new Engine(
      new Storage(stateDir, { eventLog: false }),
      new Loader(TEMPLATES, t.global, t.project),
      new Executor(),
    );
    const started = await first.start("entry");
    // the file as an earlier release wrote it
    const file = path.join(stateDir, `${started.sessionId}.json`);
    const saved = JSON.parse(fs.readFileSync(file, "utf-8")) as { stack: { workflow: string }[] };
    saved.stack[0].workflow = "master";
    fs.writeFileSync(file, JSON.stringify(saved));

    const storage = new Storage(stateDir, { eventLog: false });
    expect(storage.read(started.sessionId)?.stack[0].workflow).toBe("entry");
    const resumed = new Engine(storage, new Loader(TEMPLATES, t.global, t.project), new Executor());
    const status = resumed.getStatus(started.sessionId);
    expect(status.currentWorkflow).toBe("entry");
    expect(status.currentStateName).toBe(started.currentStateName);
    expect(deprecations().some(l => l.includes("saved session"))).toBe(true);
  });

  it("a session paused at master @ sub_state returns from its child by the overrides saved under master", async () => {
    const t = projectTier({ "child.yaml": { name: "child", ...flow("CHILD") } });
    const stateDir = tmp();
    const first = new Engine(
      new Storage(stateDir, { eventLog: false }),
      new Loader(TEMPLATES, t.global, t.project),
      new Executor(),
    );
    const started = await first.start("entry");
    const file = path.join(stateDir, `${started.sessionId}.json`);
    const saved = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown> & {
      stack: Record<string, unknown>[];
    };
    const frame = (workflow: string, state: string) => ({
      workflow,
      current_state: state,
      state_visits: {},
      total_transitions: 0,
    });
    saved.stack = [frame("master", "sub_state"), frame("child", "a")];
    saved.active_frame = 1;
    saved.overrides = {
      master: {
        add_states: {
          sub_state: { prompt: "paused", sub_workflow: "child", on_complete: "route" },
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(saved));

    const resumed = new Engine(
      new Storage(stateDir, { eventLog: false }),
      new Loader(TEMPLATES, t.global, t.project),
      new Executor(),
    );
    await resumed.transition(started.sessionId, "go");
    const after = new Storage(stateDir, { eventLog: false }).read(started.sessionId);
    expect(after?.pending_pop).toBeUndefined();
    expect(after?.stack.map(f => f.workflow)).toEqual(["entry"]);
    expect(after?.stack[0].current_state).toBe("route");
  });
});

describe("the tools with the deprecated name", () => {
  function mount(files: Record<string, object>) {
    const t = projectTier(files);
    const storage = new Storage(tmp(), { eventLog: false });
    const loader = new Loader(TEMPLATES, t.global, t.project);
    const engine = new Engine(storage, loader, new Executor());
    const handlers = new Map<
      string,
      (args: object) => Promise<{ isError?: boolean; content: { text: string }[] }>
    >();
    const server = {
      registerTool: (name: string, _cfg: unknown, h: never) => handlers.set(name, h),
    };
    registerTools(server as never, engine, {} as never, loader, storage);
    const call = async (name: string, args: object) => {
      const r = await handlers.get(name)!(args);
      return { isError: r.isError, text: r.content[0].text };
    };
    return { call, t, storage };
  }

  it("start({ workflow: master }) logs one deprecation line", async () => {
    const { call } = mount({});
    const r = await call("start", { workflow: "master", reply: "id" });
    expect(r.isError).toBeUndefined();
    expect(deprecations()).toHaveLength(1);
  });

  it("delete({ name: master }) is refused while an active session runs entry, and the file stays", async () => {
    const { call, t } = mount({ "master.yaml": { name: "master", ...flow("LEGACY") } });
    await call("start", { workflow: "entry", reply: "id" });
    const r = await call("delete", { name: "master", scope: "project" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("active session");
    expect(fs.existsSync(path.join(t.project, "master.yaml"))).toBe(true);
  });
});
