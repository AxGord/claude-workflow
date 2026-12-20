import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The registered hooks start node only for a payload that can reach a guarded place; NTFS folds case, so
// the pre-filter of each hook must too. A stub stands in for the built gate: the test asks only whether
// the hook reached it.
const hooks = path.resolve(import.meta.dirname, "..", "hooks");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/**
 * The POSIX shell the hooks run in. Windows has none on the PATH of a test run: Git for Windows' own
 * `sh.exe` is used, with its `usr/bin` (`cat`, `tr`, `dirname`) in front of the PATH, as Git Bash has it.
 */
function posixShell(): { sh: string; env: NodeJS.ProcessEnv } {
  const env = { ...process.env };
  delete env.WORKFLOW_DIR;
  if (process.platform !== "win32") return { sh: "sh", env };
  const git = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
    .filter((d): d is string => d !== undefined && d !== "")
    .map(d => path.join(d, d === process.env.LOCALAPPDATA ? "Programs" : "", "Git"))
    .find(d => fs.existsSync(path.join(d, "usr", "bin", "sh.exe")));
  if (git === undefined) throw new Error("Git for Windows (its sh.exe) is needed to run the hooks");
  env.PATH = `${path.join(git, "usr", "bin")}${path.delimiter}${env.PATH ?? ""}`;
  return { sh: path.join(git, "usr", "bin", "sh.exe"), env };
}

/** The hook `name` copied beside a stub gate that prints `REACHED`; returns whether `payload` got there. */
function reaches(name: string, payload: unknown): boolean {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-hook-prefilter-"));
  dirs.push(root);
  fs.mkdirSync(path.join(root, "hooks"));
  fs.mkdirSync(path.join(root, "build"));
  fs.copyFileSync(path.join(hooks, `${name}.sh`), path.join(root, "hooks", `${name}.sh`));
  fs.writeFileSync(path.join(root, "build", `${name}-hook.js`), 'process.stdout.write("REACHED");');
  const { sh, env } = posixShell();
  // Forward slashes: the hook finds its build through `dirname "$0"`, which a backslash path defeats.
  const run = spawnSync(sh, [path.join(root, "hooks", `${name}.sh`).replaceAll("\\", "/")], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  expect(run.status).toBe(0);
  return run.stdout.includes("REACHED");
}

const write = (file_path: string) => ({ tool_name: "Write", tool_input: { file_path } });

describe("write-gate hooks: the pre-filter folds case", () => {
  it.each([
    "C:\\USERS\\BUILD\\.CLAUDE\\WORKFLOWS\\x.yaml",
    "c:\\users\\build\\.claude\\workflow-state\\TRUSTED-WORKFLOWS.json",
    "/c/Users/build/.claude/workflows/x.yaml",
  ])("trust hook reaches the gate for %s", file => {
    expect(reaches("trust-write-gate", write(file))).toBe(true);
  });

  it("trust hook still exits before node for a payload naming neither place", () => {
    expect(reaches("trust-write-gate", write("/tmp/x.txt"))).toBe(false);
  });

  it.each([
    "C:\\USERS\\BUILD\\.CLAUDE\\PROJECTS\\-p\\MEMORY\\new_note.md",
    "/c/Users/build/.claude/projects/-p/memory/new_note.MD",
  ])("knowledge hook reaches the gate for %s", file => {
    expect(reaches("knowledge-write-gate", write(file))).toBe(true);
  });

  it("knowledge hook still exits before node for a payload that names no memory", () => {
    expect(reaches("knowledge-write-gate", write("/tmp/x.md"))).toBe(false);
  });

  it.each(["q.Yaml", "Q.YML", "q.yaml"])("queue hook reaches the gate for %s", name => {
    expect(reaches("queue-write-gate", write(`C:\\proj\\.claude\\batch\\${name}`))).toBe(true);
  });

  it("queue hook still exits before node for a payload that names no yaml file", () => {
    expect(reaches("queue-write-gate", write("/tmp/x.md"))).toBe(false);
  });
});
