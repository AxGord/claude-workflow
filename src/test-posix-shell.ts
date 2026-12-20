// Vitest setup file (vitest.config.ts `setupFiles`): every test finds `sh` and `bash` by name, on a host whose PATH
// has neither. On Windows the shell comes with Git for Windows, which puts `git` on PATH (its `cmd` directory) but
// not `sh` or `bash` (its `bin` directory), so a test that spawns `sh` died with `spawnSync sh ENOENT` for a reason
// of the test host, not of the product (ENG-WIN-CI). The directory that holds the missing shell is appended to
// PATH, after everything else: it must never shadow a tool the host already has (Git's `usr/bin` would take
// `find` and `sort` from Windows). Git's own `sh` adds its POSIX tools (grep, sed, awk) to the PATH it hands on.
import fs from "node:fs";
import path from "node:path";
import { gitDerivedDirs, standardGitDirs } from "./posix-shell.js";

const SHELLS = ["sh", "bash"];

/** Whether `name` (with the host's executable suffix) is a file in one of the PATH directories. */
function onPath(name: string, dirs: string[], exts: string[]): boolean {
  return dirs.some(dir => exts.some(ext => fs.existsSync(path.join(dir, name + ext))));
}

/** The directories that may hold Git's shell: beside the one `git --exec-path` lives under, and the default install. */
function candidateDirs(env: NodeJS.ProcessEnv, windows: boolean): string[] {
  if (!windows) return ["/bin", "/usr/bin"];
  return [...gitDerivedDirs(env), ...standardGitDirs(env)];
}

/**
 * Appends to `env.PATH` the directory of each shell it lacks, when one is found. Returns the directories it added.
 * `windows` is a parameter so the lookup is the same code on every host.
 */
export function ensurePosixShells(
  env: NodeJS.ProcessEnv,
  windows = process.platform === "win32",
): string[] {
  const exts = windows ? [".exe", ".cmd"] : [""];
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const added: string[] = [];
  for (const shell of SHELLS) {
    if (onPath(shell, [...dirs, ...added], exts)) continue;
    const dir = candidateDirs(env, windows).find(candidate => onPath(shell, [candidate], exts));
    if (dir) added.push(dir);
  }
  if (added.length > 0) env.PATH = [...dirs, ...added].join(path.delimiter);
  return added;
}

ensurePosixShells(process.env);

/**
 * The PATH of a test that must not see the caller's tools: `first` (a stub directory), then the system tools. On a
 * POSIX host that is `/usr/bin:/bin`, joined with `:`. On Windows neither directory exists and `:` is part of a
 * drive letter, so it is the directories of the shells, git and node the host resolved, joined with `;`.
 */
export function barePath(...first: string[]): string {
  if (process.platform !== "win32") return [...first, "/usr/bin", "/bin"].join(path.delimiter);
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const exts = [".exe", ".cmd"];
  const system = [...SHELLS, "git"].flatMap(name => {
    const dir = dirs.find(d => exts.some(ext => fs.existsSync(path.join(d, name + ext))));
    return dir ? [dir] : [];
  });
  return [...new Set([...first, ...system, path.dirname(process.execPath)])].join(path.delimiter);
}

/**
 * The absolute path of a shell, for a test that spawns it with a PATH of its own that does not hold it (Node looks
 * the command up in the PATH it hands the child). `/bin/sh` on a POSIX host.
 */
export function shellPath(name: "sh" | "bash" = "sh"): string {
  if (process.platform !== "win32") return `/bin/${name}`;
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const found = path.join(dir, `${name}.exe`);
    if (fs.existsSync(found)) return found;
  }
  return name;
}

/**
 * A host path in the form Git for Windows' `sh` takes and `pwd -W` prints: `C:\Users\x` is `C:/Users/x` (backslashes
 * are escapes to a shell). The path itself on a POSIX host. A command that names a path writes this form, and a test
 * that compares what such a command printed with a path it built compares this form.
 */
export function shellForm(p: string): string {
  return process.platform === "win32" ? p.replaceAll("\\", "/") : p;
}

/**
 * The command that prints the physical working directory as `shellForm` spells it. Git's `pwd -P` prints an MSYS
 * mount (`/tmp`, `/c/Users/x`), which no test can derive from the host path.
 */
export const PWD = process.platform === "win32" ? "pwd -W" : "pwd -P";

/**
 * The vitest entry point of a checkout. A test that starts a child vitest runs `process.execPath` on it: `npx` and
 * `node_modules/.bin/vitest` are shims (`.cmd` or a shell script) that Windows cannot start directly.
 */
export function vitestEntry(root: string): string {
  return path.join(root, "node_modules", "vitest", "vitest.mjs");
}
