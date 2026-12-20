import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Executor } from "./executor.js";
import { findShell, SHELL_MISSING, shellCommand } from "./posix-shell.js";
import { cleanupDir } from "./test-helpers.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) cleanupDir(root);
});

const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-posix-shell-"));
  roots.push(dir);
  return dir;
};

/** A directory holding empty files of these names. */
function dirWith(...names: string[]): string {
  const dir = scratch();
  for (const name of names) fs.writeFileSync(path.join(dir, name), "");
  return dir;
}

describe("the shell an exec runs through, on a Windows host (ENG-WIN-EXEC-SH)", () => {
  it("takes the sh.exe beside CLAUDE_CODE_GIT_BASH_PATH first, before PATH and the install folders", () => {
    const bin = dirWith("bash.exe", "sh.exe");
    const other = dirWith("sh.exe");
    const env = {
      CLAUDE_CODE_GIT_BASH_PATH: path.join(bin, "bash.exe"),
      PATH: other,
      ProgramFiles: scratch(),
    };
    expect(findShell(env, true)).toBe(path.join(bin, "sh.exe"));
  });

  it("takes the bash that variable names when no sh.exe stands beside it, and ignores a path that is no file", () => {
    const bin = dirWith("bash.exe");
    expect(findShell({ CLAUDE_CODE_GIT_BASH_PATH: path.join(bin, "bash.exe") }, true)).toBe(
      path.join(bin, "bash.exe"),
    );
    const onPath = dirWith("sh.exe");
    expect(
      findShell(
        { CLAUDE_CODE_GIT_BASH_PATH: path.join(scratch(), "none.exe"), PATH: onPath },
        true,
      ),
    ).toBe(path.join(onPath, "sh.exe"));
  });

  it("finds sh.exe on PATH, whatever the case of the variable's name", () => {
    const bin = dirWith("sh.exe");
    expect(findShell({ Path: [scratch(), bin].join(path.delimiter) }, true)).toBe(
      path.join(bin, "sh.exe"),
    );
  });

  it("finds the standard Git for Windows install when PATH has no sh: Program Files, then the per-user install", () => {
    const programFiles = scratch();
    fs.mkdirSync(path.join(programFiles, "Git", "bin"), { recursive: true });
    fs.writeFileSync(path.join(programFiles, "Git", "bin", "sh.exe"), "");
    expect(findShell({ PATH: scratch(), ProgramFiles: programFiles }, true)).toBe(
      path.join(programFiles, "Git", "bin", "sh.exe"),
    );
    const local = scratch();
    fs.mkdirSync(path.join(local, "Programs", "Git", "usr", "bin"), { recursive: true });
    fs.writeFileSync(path.join(local, "Programs", "Git", "usr", "bin", "sh.exe"), "");
    expect(findShell({ PATH: scratch(), LOCALAPPDATA: local }, true)).toBe(
      path.join(local, "Programs", "Git", "usr", "bin", "sh.exe"),
    );
  });

  // A `git` script stands in for git.exe; a Windows host has none that its own spawn would run.
  it.skipIf(process.platform === "win32")(
    "derives the shell from the Git that PATH names (`git --exec-path`), for an install in no standard folder",
    () => {
      const root = scratch();
      fs.mkdirSync(path.join(root, "bin"), { recursive: true });
      fs.writeFileSync(path.join(root, "bin", "sh.exe"), "");
      const stub = scratch();
      const core = path.join(root, "mingw64", "libexec", "git-core");
      fs.writeFileSync(path.join(stub, "git"), `#!/bin/sh\necho '${core}'\n`, { mode: 0o755 });
      expect(findShell({ PATH: stub }, true)).toBe(path.join(root, "bin", "sh.exe"));
    },
  );

  it("fails with ONE line that names what is missing and the variable that fixes it", () => {
    const env = { PATH: scratch(), ProgramFiles: scratch() };
    expect(findShell(env, true)).toBeUndefined();
    let message = "";
    try {
      shellCommand(env, true);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(SHELL_MISSING);
    expect(message).not.toContain("\n");
    expect(message).toContain("Git for Windows");
    expect(message).toContain("CLAUDE_CODE_GIT_BASH_PATH");
  });
});

describe("the shell an exec runs through, on a POSIX host", () => {
  it.skipIf(!fs.existsSync("/bin/sh"))(
    "is plain `sh` when PATH holds one, and /bin/sh when PATH holds none",
    () => {
      expect(findShell({ PATH: dirWith("sh") }, false)).toBe("sh");
      expect(findShell({ PATH: scratch() }, false)).toBe("/bin/sh");
      expect(findShell({}, false)).toBe("/bin/sh");
    },
  );
});

describe("an exec state with sh off its PATH", () => {
  it("runs: the executor finds the shell itself instead of dying with ENOENT", async () => {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env))
      if (key.toLowerCase() !== "path") env[key] = value;
    // the wrapper's `mv` is the one tool it needs from PATH (on Windows Git's `sh` puts its own tools there)
    const stub = scratch();
    const mv = ["/bin/mv", "/usr/bin/mv"].find(p => fs.existsSync(p));
    if (process.platform !== "win32" && mv) fs.symlinkSync(mv, path.join(stub, "mv"));
    env.PATH = stub;
    const result = await new Executor().execute(
      { type: "exec", command: "echo wf-sh-off-path" },
      {},
      { sessionId: "s", rootSessionId: "s", env },
    );
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(result.stdout).toContain("wf-sh-off-path");
  });

  // The child searches a relative PATH entry from its own working directory, not the server's.
  it.skipIf(process.platform === "win32")(
    "a relative PATH entry is read from the exec's cwd: the project's own bin/sh is the shell",
    async () => {
      const project = scratch();
      const bin = path.join(project, "bin");
      fs.mkdirSync(bin);
      const marker = path.join(project, "used");
      fs.writeFileSync(
        path.join(bin, "sh"),
        `#!/bin/sh\necho used >> '${marker}'\nexec /bin/sh "$@"\n`,
        {
          mode: 0o755,
        },
      );
      const mv = ["/bin/mv", "/usr/bin/mv"].find(p => fs.existsSync(p));
      if (mv) fs.symlinkSync(mv, path.join(bin, "mv"));
      expect(findShell({ PATH: "./bin" }, false, project)).toBe("sh");
      expect(findShell({ PATH: "./bin" }, false, scratch())).toBe("/bin/sh");
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: "./bin" };
      const result = await new Executor().execute(
        { type: "exec", command: "echo wf-relative-path", cwd: project },
        {},
        { sessionId: "s", rootSessionId: "s", env },
      );
      expect(result.error).toBeUndefined();
      expect(result.stdout).toContain("wf-relative-path");
      expect(fs.existsSync(marker)).toBe(true);
    },
  );
});

describe("the product code never spawns a bare `sh`", () => {
  it("every `sh -c` of src/ goes through shellCommand()", () => {
    const offenders = fs
      .readdirSync("src")
      .filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter(name =>
        /spawn(?:Sync)?\(\s*["']sh["']/.test(fs.readFileSync(path.join("src", name), "utf8")),
      );
    expect(offenders).toEqual([]);
  });
});
