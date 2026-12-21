// The POSIX shell the engine runs its `sh -c` commands through (an exec state, `wf-run`'s measuring shell, a hold or
// a human wait's command). A POSIX host has `sh` on PATH. A Windows host has Git for Windows' `sh.exe`, which Claude
// Code needs and installs beside `git`, but whose `bin` directory is usually not on PATH (only `cmd` is): a spawn
// of the bare name `sh` died with ENOENT there. The lookup follows Claude Code's own for its bash.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The one line of a Windows host where no Git for Windows shell is found. */
export const SHELL_MISSING =
  "sh not found: Git for Windows' sh.exe is not in CLAUDE_CODE_GIT_BASH_PATH, on PATH, in a standard Git install folder or beside git; install Git for Windows or set CLAUDE_CODE_GIT_BASH_PATH to its bash.exe";

/** An environment variable by name, whatever the case: a copy of `process.env` on Windows has lost its case folding. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

/** The PATH directories of `env`. */
export function pathDirs(env: NodeJS.ProcessEnv): string[] {
  return (envValue(env, "PATH") ?? "").split(path.delimiter).filter(Boolean);
}

/** Git for Windows' default install folders (machine-wide and per-user): the directories that may hold its shell. */
export function standardGitDirs(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  const local = envValue(env, "LOCALAPPDATA");
  const roots = [
    envValue(env, "ProgramW6432"),
    envValue(env, "ProgramFiles"),
    envValue(env, "ProgramFiles(x86)"),
    local ? path.join(local, "Programs") : undefined,
  ];
  for (const root of roots) {
    if (root) found.push(path.join(root, "Git", "bin"), path.join(root, "Git", "usr", "bin"));
  }
  return found;
}

/** The directories beside the Git that `git --exec-path` reports (`<root>/mingw64/libexec/git-core` → `<root>/bin`). */
export function gitDerivedDirs(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  const exec = spawnSync("git", ["--exec-path"], {
    encoding: "utf8",
    env,
    timeout: 10_000,
    killSignal: "SIGKILL",
  }).stdout?.trim();
  for (
    let dir = exec ? path.resolve(exec) : "";
    dir && path.dirname(dir) !== dir;
    dir = path.dirname(dir)
  ) {
    found.push(path.join(dir, "bin"), path.join(dir, "usr", "bin"));
  }
  return found;
}

function holds(dir: string, file: string): boolean {
  return fs.existsSync(path.join(dir, file));
}

/**
 * The command that starts a POSIX shell: `sh` on a POSIX host (`/bin/sh` when `env.PATH` holds none); on Windows the first of the `sh.exe` beside
 * `CLAUDE_CODE_GIT_BASH_PATH` (that variable's own file when no `sh.exe` stands beside it), on PATH, in a standard
 * Git for Windows install folder, and beside the Git that `git --exec-path` names. `undefined` when none is found.
 * `windows` is a parameter so the lookup is the same code on every host; `cwd` is the working directory the shell
 * will start in (a relative PATH entry of a POSIX host is read from there).
 */
export function findShell(
  env: NodeJS.ProcessEnv = process.env,
  windows = process.platform === "win32",
  cwd: string = process.cwd(),
): string | undefined {
  if (!windows) {
    // `sh` by name unless the environment's PATH has none (a launcher that hands the server a bare PATH). The
    // child searches PATH from its own working directory: `./bin` and an empty entry are relative to `cwd`.
    const raw = envValue(env, "PATH");
    const dirs = raw === undefined ? [] : raw.split(path.delimiter).map(d => path.resolve(cwd, d));
    return dirs.some(d => holds(d, "sh")) || !fs.existsSync("/bin/sh") ? "sh" : "/bin/sh";
  }
  const bash = envValue(env, "CLAUDE_CODE_GIT_BASH_PATH");
  if (bash && fs.existsSync(bash)) {
    const dir = path.dirname(bash);
    return holds(dir, "sh.exe") ? path.join(dir, "sh.exe") : bash;
  }
  const lookups: (() => string[])[] = [
    () => pathDirs(env),
    () => standardGitDirs(env),
    () => gitDerivedDirs(env),
  ];
  for (const dirs of lookups) {
    const dir = dirs().find(d => holds(d, "sh.exe"));
    if (dir) return path.join(dir, "sh.exe");
  }
  return undefined;
}

/** `findShell`, or an Error of the one line `SHELL_MISSING`. */
export function shellCommand(
  env: NodeJS.ProcessEnv = process.env,
  windows = process.platform === "win32",
  cwd: string = process.cwd(),
): string {
  const found = findShell(env, windows, cwd);
  if (found === undefined) throw new Error(SHELL_MISSING);
  return found;
}
