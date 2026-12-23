import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

// ENG-ENTRY-ALIAS-NOTES-IN-START-REPLY: what the old entry name does to a project must reach the
// caller in the tool reply; the server's stderr is never shown to a user.

const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const dirs: string[] = [];

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "wf-entry-reply-"));
  dirs.push(d);
  return d;
}

/** A project's own entry file: it adds a preflight state and starts there. */
const heir = (name: string) => ({
  name,
  extends: name,
  initial: "project_preflight",
  states: { project_preflight: { prompt: "PROJECT PREFLIGHT", transitions: { go: "route" } } },
});

function write(dir: string, files: Record<string, object>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, def] of Object.entries(files))
    fs.writeFileSync(path.join(dir, file), YAML.stringify(def));
}

/** The MCP tools of one server whose project tier holds `files`. */
function mount(files: Record<string, object>, globalFiles: Record<string, object> = {}) {
  const root = tmp();
  const project = path.join(root, "proj", ".claude", "workflows");
  const global = path.join(root, "global");
  write(project, files);
  write(global, globalFiles);
  const storage = new Storage(tmp(), { eventLog: false });
  const loader = new Loader(TEMPLATES, global, project);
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
    return { isError: r.isError ?? false, text: r.content[0].text };
  };
  return { call, project };
}

const notes = (text: string): string[] =>
  text.split("\n").filter(l => l.startsWith("NOTE:") && l.includes("master.yaml"));

beforeEach(() => {
  resetEntryAliasReports();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

describe("a project master.yaml", () => {
  const expectRenameNote = (text: string) => {
    expect(notes(text)).toHaveLength(1);
    for (const part of ["entry.yaml", "name: entry", "extends: entry"])
      expect(notes(text)[0]).toContain(part);
  };

  it("is named with the rename to do in the start() reply, once per server", async () => {
    const { call } = mount({ "master.yaml": heir("master") });
    const first = await call("start", {});
    expect(first.isError).toBe(false);
    expect(first.text).toContain("PROJECT PREFLIGHT");
    expectRenameNote(first.text);
    const second = await call("start", { force: "a second start in one server" });
    expect(second.isError).toBe(false);
    expect(notes(second.text)).toEqual([]);
  });

  it("is named with the rename to do in the list reply", async () => {
    const { call } = mount({ "master.yaml": heir("master") });
    expectRenameNote((await call("list", {})).text);
  });
});

describe("the project of start()'s cwd, not the server's own", () => {
  const other = (files: Record<string, object>): string => {
    const cwd = tmp();
    write(path.join(cwd, ".claude", "workflows"), files);
    return cwd;
  };

  it("has its master.yaml named in the reply", async () => {
    const { call } = mount({});
    const cwd = other({ "master.yaml": heir("master") });
    expect(notes((await call("start", { cwd })).text)).toHaveLength(1);
  });

  it("has its clash refused", async () => {
    const { call } = mount({});
    const cwd = other({ "master.yaml": heir("master"), "entry.yaml": heir("entry") });
    const r = await call("start", { cwd });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("defined twice");
  });
});

describe("an ambiguous global entry", () => {
  const twice = { "master.yaml": heir("master"), "entry.yaml": heir("entry") };

  it("refuses start()", async () => {
    const { call } = mount({}, twice);
    expect((await call("start", {})).isError).toBe(true);
  });

  it("is overridden by the project's own entry file", async () => {
    const { call } = mount({ "entry.yaml": heir("entry") }, twice);
    const r = await call("start", {});
    expect(r.isError).toBe(false);
    expect(r.text).toContain("PROJECT PREFLIGHT");
  });
});

describe("a project file that only points at the old name", () => {
  it("is named with just the edits it needs", async () => {
    const { call } = mount({
      "other.yaml": {
        name: "other",
        initial: "go",
        states: { go: { sub_workflow: "master", on_complete: "z" }, z: { terminal: true } },
      },
    });
    const [note] = (await call("list", {})).text.split("\n").filter(l => l.startsWith("NOTE:"));
    expect(note).toContain("other.yaml");
    expect(note).toContain("sub_workflow: entry");
    expect(note).not.toContain("extends:");
    expect(note).not.toContain("rename the file");
  });
});

describe("a project name two files define", () => {
  const files = { "a.yaml": heir("coding"), "b.yaml": heir("coding") };

  it("refuses start() of it, naming both files, and list says so", async () => {
    const { call, project } = mount(files);
    const r = await call("start", { workflow: "coding" });
    expect(r.isError).toBe(true);
    const listed = (await call("list", {})).text;
    for (const text of [r.text, listed]) {
      expect(text).toContain("defined twice");
      expect(text).toContain("keep one of them");
      expect(text).toContain(path.join(project, "a.yaml"));
      expect(text).toContain(path.join(project, "b.yaml"));
    }
  });

  it("leaves a start of another workflow alone", async () => {
    const { call } = mount(files);
    expect((await call("start", {})).isError).toBe(false);
  });
});

describe("a project with both entry.yaml and master.yaml", () => {
  for (const args of [{}, { workflow: "entry" }, { workflow: "master" }]) {
    it(`refuses start(${JSON.stringify(args)}) naming both files`, async () => {
      const { call, project } = mount({
        "master.yaml": heir("master"),
        "entry.yaml": heir("entry"),
      });
      const r = await call("start", args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("defined twice");
      expect(r.text).toContain("keep one of them");
      expect(r.text).toContain(path.join(project, "entry.yaml"));
      expect(r.text).toContain(path.join(project, "master.yaml"));
    });
  }
});
