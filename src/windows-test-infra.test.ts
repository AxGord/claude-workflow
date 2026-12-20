import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { barePath, ensurePosixShells } from "./test-posix-shell.js";

// ENG-WIN-CI: on Windows a test that spawns `sh` or `bash` by name dies with `spawnSync sh ENOENT`, because the
// test (not the product) assumes a POSIX shell on PATH. This runs those test files in a child vitest whose PATH
// holds only node and git, the shape of a Windows host, and requires that no test fails on a missing sh or bash.
const files = [
  "src/engine-task-fix-budget.test.ts",
  "src/blocked-routes-back-to-codex-fix.test.ts",
  "src/queue-write-wakes-reported-dispatcher.test.ts",
  "src/pickup-new-conversation.test.ts",
  "src/pickup-wake-only-interrupted-turn.test.ts",
];

const bin = fs.mkdtempSync(path.join(os.tmpdir(), "wf-no-sh-"));
afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

function which(name: string): string {
  const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  if (!found) throw new Error(`${name} not found`);
  return found;
}

describe("test files that spawn a POSIX shell by name", () => {
  it("run on a host whose PATH has no sh and no bash", () => {
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
    fs.symlinkSync(which("git"), path.join(bin, "git"));
    const run = spawnSync(
      process.execPath,
      [path.resolve("node_modules/vitest/vitest.mjs"), "run", "--reporter=json", ...files],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: bin },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 240_000,
      },
    );
    const report = JSON.parse(run.stdout.slice(run.stdout.indexOf("{"))) as {
      testResults: {
        name: string;
        assertionResults: { status: string; failureMessages: string[] }[];
      }[];
    };
    const missingShell = report.testResults.flatMap(file =>
      file.assertionResults
        .filter(
          t =>
            t.status === "failed" &&
            t.failureMessages.some(m => /spawnSync (sh|bash) ENOENT/.test(m)),
        )
        .map(() => path.basename(file.name)),
    );
    expect(missingShell).toEqual([]);
  }, 300_000);
});

describe("the setup that finds a POSIX shell", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });
  const scratch = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-shell-find-"));
    roots.push(dir);
    return dir;
  };

  it("appends the Git for Windows directory that holds sh and bash, after the PATH it was given", () => {
    const programFiles = scratch();
    const gitBin = path.join(programFiles, "Git", "bin");
    fs.mkdirSync(gitBin, { recursive: true });
    for (const name of ["sh.exe", "bash.exe"]) fs.writeFileSync(path.join(gitBin, name), "");
    const env: NodeJS.ProcessEnv = {
      PATH: "C:\\Windows" + path.delimiter + "D:\\tools",
      ProgramFiles: programFiles,
    };
    expect(ensurePosixShells(env, true)).toEqual([gitBin]);
    expect(env.PATH).toBe(["C:\\Windows", "D:\\tools", gitBin].join(path.delimiter));
  });

  it("leaves a PATH that already has both shells as it was", () => {
    const bin = scratch();
    for (const name of ["sh", "bash"]) fs.writeFileSync(path.join(bin, name), "");
    const env: NodeJS.ProcessEnv = { PATH: bin };
    expect(ensurePosixShells(env, false)).toEqual([]);
    expect(env.PATH).toBe(bin);
  });

  it("names no directory when no Git install is there, and leaves PATH alone", () => {
    const env: NodeJS.ProcessEnv = { PATH: scratch(), ProgramFiles: scratch() };
    const before = env.PATH;
    expect(ensurePosixShells(env, true)).toEqual([]);
    expect(env.PATH).toBe(before);
  });

  it("builds a bare PATH from the stub directory first", () => {
    const stub = scratch();
    expect(barePath(stub).split(path.delimiter)[0]).toBe(stub);
  });
});

describe("test files that name a path only a POSIX host has", () => {
  const tests = fs
    .readdirSync("src")
    .filter(name => name.endsWith(".test.ts") && name !== "windows-test-infra.test.ts");
  const offenders = (pattern: RegExp): string[] =>
    tests.filter(name => pattern.test(fs.readFileSync(path.join("src", name), "utf8")));

  it("build a PATH with barePath(), never a `:/usr/bin:/bin` string that Windows reads as a drive letter", () => {
    expect(offenders(/[:`"']\/usr\/bin:\/bin/)).toEqual([]);
  });

  it("start a child vitest through process.execPath, never `npx` or a `.bin` shim that Windows cannot start", () => {
    // two files name them as TEXT: worker-browser-install-isolated runs `npx playwright` itself, through a shell on
    // Windows, and pool-gate-engine-repo feeds command lines to the gate
    const own = offenders(
      /(spawnChild|spawnSync|execFileSync)\(\s*["'`]npx["'`]|node_modules[/",\s]+\.bin[/",\s]+vitest/,
    );
    expect(
      own.filter(
        n => !/^(worker-browser-install-isolated|pool-gate-engine-repo)\.test\.ts$/.test(n),
      ),
    ).toEqual([]);
  });

  it("start a wf-* shell shim through a shell, never as the file itself (an extensionless script has no Windows launcher)", () => {
    expect(offenders(/(spawnSync|execFileSync)\(\s*path\.join\([^)]*"scripts",\s*"wf-/)).toEqual(
      [],
    );
  });

  it("turn import.meta.url into a path with fileURLToPath, never `.pathname` (Windows gets /C:/...)", () => {
    expect(offenders(/new URL\(import\.meta\.url\)\.pathname/)).toEqual([]);
  });

  it("make a scratch directory under os.tmpdir(), never a literal /tmp (Windows resolves it to C:\\tmp)", () => {
    expect(offenders(/(mkdtempSync|mkdirSync|writeFileSync)\(\s*["'`]\/tmp/)).toEqual([]);
  });
});
