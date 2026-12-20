import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// The Windows host seen from any OS: node:path is win32, the home is C:\Users\build, no path exists on
// disk (so canon falls back to the lexical form), and the platform reports win32. On a real Windows host
// the same forms run natively.
const WIN_HOME = "C:\\Users\\build";
vi.mock("node:path", async importOriginal => {
  const actual = await importOriginal<typeof import("node:path")>();
  return { ...actual, default: actual.win32, ...actual.win32 };
});
vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof import("node:os")>();
  const tmpdir = () => "C:\\Users\\build\\AppData\\Local\\Temp";
  return {
    ...actual,
    default: { ...actual, homedir: () => WIN_HOME, tmpdir },
    homedir: () => WIN_HOME,
    tmpdir,
  };
});
// The opt-in of the knowledge gate is a settings file of the project: here it is on.
vi.mock("./project-settings.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./project-settings.js")>();
  return { ...actual, projectMemoryWriteGate: () => "deny" as const };
});
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realpathSync = Object.assign(
    () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    {
      native: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    },
  );
  return { ...actual, default: { ...actual, realpathSync }, realpathSync };
});

import { decideKnowledgeWrite } from "./knowledge-write-gate.js";
import { decideQueueWrite } from "./queue-write-gate.js";
import { redirectsToFile, writeToolReason } from "./read-only-gate.js";
import { decideTrustWrite } from "./trust-write-gate.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeAll(() => Object.defineProperty(process, "platform", { value: "win32" }));
afterAll(() => Object.defineProperty(process, "platform", platform));

const MSYS_HOME = "/c/Users/build";
const env = (home: string) => ({ HOME: home }) as NodeJS.ProcessEnv;
const cwd = "C:\\Users\\build\\proj";
const write = (file: string) =>
  decideTrustWrite({ tool_name: "Write", cwd, tool_input: { file_path: file } }, env(WIN_HOME))
    ?.permissionDecision;
const bash = (command: string, home = WIN_HOME) =>
  decideTrustWrite({ tool_name: "Bash", cwd, tool_input: { command } }, env(home))
    ?.permissionDecision;

describe("trust-write-gate: Windows path forms of the trust record and the global workflows directory", () => {
  it.each([
    ["backslash, as Claude Code gives it", "C:\\Users\\build\\.claude\\workflows\\x.yaml"],
    ["forward slash", "C:/Users/build/.claude/workflows/x.yaml"],
    ["lower-case drive letter", "c:\\Users\\build\\.claude\\workflows\\x.yaml"],
    ["NTFS case folding", "C:\\USERS\\BUILD\\.CLAUDE\\WORKFLOWS\\x.yaml"],
    ["MSYS /c/ form", "/c/Users/build/.claude/workflows/x.yaml"],
    ["trust record, MSYS form", "/c/Users/build/.claude/workflow-state/trusted-workflows.json"],
    [
      "trust record, folded case",
      "c:\\USERS\\build\\.claude\\workflow-state\\TRUSTED-WORKFLOWS.json",
    ],
  ])("Write, %s, asks", (_n, file) => {
    expect(write(file)).toBe("deny");
  });

  it.each([
    ["C:/ redirect", "echo x > C:/Users/build/.claude/workflows/x.yaml", WIN_HOME],
    [
      "quoted backslash redirect",
      'echo x > "C:\\Users\\build\\.claude\\workflows\\x.yaml"',
      WIN_HOME,
    ],
    ["MSYS redirect", "echo x > /c/Users/build/.claude/workflows/x.yaml", WIN_HOME],
    [
      "rm of the trust record, MSYS",
      "rm /c/Users/build/.claude/workflow-state/trusted-workflows.json",
      WIN_HOME,
    ],
    ["~ with an MSYS HOME", "echo x > ~/.claude/workflows/x.yaml", MSYS_HOME],
    ["$HOME with an MSYS HOME", "echo x > $HOME/.claude/workflows/x.yaml", MSYS_HOME],
    ["~ with a Windows HOME", "echo x > ~/.claude/workflows/x.yaml", WIN_HOME],
  ])("Bash, %s, asks", (_n, command, home) => {
    expect(bash(command, home)).toBe("deny");
  });
});

const queue = (tool: string, input: Record<string, unknown>, env = WIN_HOME) =>
  decideQueueWrite({ tool_name: tool, cwd, tool_input: input }, { HOME: env })?.permissionDecision;
const memory = (tool: string, input: Record<string, unknown>, home = WIN_HOME) =>
  decideKnowledgeWrite({ tool_name: tool, cwd, tool_input: input }, { HOME: home })
    ?.permissionDecision;

describe("path forms of a Windows host: one canonicaliser for every gate", () => {
  it.each([
    ["backslash", "C:\\Users\\build\\proj\\.claude\\batch\\queue.yaml"],
    ["forward slash", "C:/Users/build/proj/.claude/batch/queue.yaml"],
    ["MSYS /c/ form", "/c/Users/build/proj/.claude/batch/queue.yaml"],
    ["folded case", "c:\\USERS\\build\\PROJ\\.CLAUDE\\BATCH\\Queue.YAML"],
  ])("queue gate, Write, %s, denies", (_n, file) => {
    expect(queue("Write", { file_path: file })).toBe("deny");
  });

  it.each([
    "echo x > /c/Users/build/proj/.claude/batch/queue.yaml",
    "cd /c/Users/build/proj/.claude/batch && echo x > queue.yaml",
    "rm C:/Users/build/proj/.claude/batch/queue.yaml",
  ])("queue gate, Bash, %s, denies", command => {
    expect(queue("Bash", { command })).toBe("deny");
  });

  it("queue gate: a yaml file outside .claude/batch is no queue", () => {
    expect(queue("Write", { file_path: "/c/Users/build/proj/notes.yaml" })).toBeUndefined();
  });

  const NEW = "-p/memory/new_note.md";
  it.each([
    ["backslash", `C:\\Users\\build\\.claude\\projects\\${NEW.replaceAll("/", "\\")}`],
    ["MSYS /c/ form", `/c/Users/build/.claude/projects/${NEW}`],
    ["folded case", `C:\\USERS\\BUILD\\.CLAUDE\\PROJECTS\\-p\\MEMORY\\new_note.md`],
  ])("knowledge gate, Write of a new memory file, %s, denies", (_n, file) => {
    expect(memory("Write", { file_path: file, content: "no frontmatter" })).toBe("deny");
  });

  it("knowledge gate: the extension is compared in any case too", () => {
    const file = "C:\\Users\\build\\.claude\\projects\\-p\\memory\\new_note.MD";
    expect(memory("Write", { file_path: file, content: "no frontmatter" })).toBe("deny");
  });

  it("knowledge gate: an index file, in any case, and an MSYS HOME", () => {
    for (const file of [
      "C:\\Users\\build\\.claude\\projects\\-p\\memory\\MEMORY.md",
      "C:\\USERS\\BUILD\\.CLAUDE\\PROJECTS\\-p\\MEMORY\\MEMORY.md",
    ])
      expect(memory("Write", { file_path: file, content: "x" })).toBeUndefined();
    expect(
      memory("Bash", { command: "echo x > ~/.claude/projects/-p/memory/new_note.md" }, MSYS_HOME),
    ).toBe("deny");
  });

  it("read-only gate: a report in the temp directory, in every spelling, is allowed", () => {
    for (const file of [
      "C:\\Users\\build\\AppData\\Local\\Temp\\wf-T.log\\r.md",
      "C:/Users/build/AppData/Local/Temp/wf-T-logs/r.md",
      "/c/Users/build/AppData/Local/Temp/wf-T.log/r.md",
      "c:\\users\\BUILD\\appdata\\local\\temp\\wf-T.log\\r.md",
    ])
      expect(writeToolReason(file)).toBeUndefined();
  });

  it("read-only gate: a path outside the report directories, or relative, is refused", () => {
    for (const file of [
      "C:\\Users\\build\\proj\\wf-T.log\\r.md",
      "/c/Users/build/proj/src/x.ts",
      "C:\\Users\\build\\AppData\\Local\\Temp\\other\\r.md",
      "C:\\Users\\build\\AppData\\Local\\Temp\\wf-T.log\\..\\x.md",
      "wf-T.log/r.md",
    ])
      expect(writeToolReason(file)).toBeTypeOf("string");
  });

  it("read-only gate: a redirect into the temp directory passes, one anywhere else writes", () => {
    expect(redirectsToFile("echo x > /c/Users/build/AppData/Local/Temp/a.txt")).toBeUndefined();
    // Git Bash mounts its /tmp on the temp directory, and /dev/null is no file.
    expect(redirectsToFile("echo x > /tmp/out.txt")).toBeUndefined();
    expect(redirectsToFile("ls > /dev/null 2>&1")).toBeUndefined();
    expect(redirectsToFile("echo x > C:/Users/build/proj/a.txt")).toMatch(/writes/);
    expect(redirectsToFile("echo x > /c/Users/build/proj/a.txt")).toMatch(/writes/);
  });
});
