import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = path.resolve(import.meta.dirname, "..");
const temporaryPaths: string[] = [];

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0)) {
    fs.rmSync(temporaryPath, { force: true, recursive: true });
  }
});

function hookFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-width-hook-"));
  temporaryPaths.push(dir);
  const env = { ...process.env, CLAUDE_SKILLS_DIR: path.join(dir, "no-live-skills") };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") || key === "WF_ENGINE_USER_COMMIT") delete env[key];
  }
  const repo = path.join(dir, "repo");
  const worktree = path.join(dir, "worktree");
  execFileSync("git", ["clone", "--quiet", "--no-hardlinks", ROOT, repo], { env });
  execFileSync("git", ["-C", repo, "worktree", "add", "--quiet", "--detach", worktree], { env });
  for (const file of [
    "pre-commit.sh",
    "check-commit-scope.sh",
    "check-docs-width.mjs",
    "check-skill-sync.sh",
  ]) {
    fs.copyFileSync(path.join(ROOT, "scripts", file), path.join(worktree, "scripts", file));
  }
  return { worktree, env: { ...env, GIT_INDEX_FILE: path.join(dir, "index") } };
}

describe("the pre-commit hook", () => {
  it("allows a staged README deletion", () => {
    const { worktree, env } = hookFixture();
    execFileSync("git", ["read-tree", "HEAD"], { cwd: worktree, env });
    execFileSync("git", ["update-index", "--force-remove", "README.md"], { cwd: worktree, env });
    const result = spawnSync("sh", ["scripts/pre-commit.sh"], {
      cwd: worktree,
      env,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("README.md");
  });
  it("refuses a staged README prose line over 120 characters", () => {
    const { worktree, env } = hookFixture();
    execFileSync("git", ["read-tree", "HEAD"], { cwd: worktree, env });

    const prose = "x".repeat(121);
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: worktree,
      env,
      input: `# README\n${prose}\n`,
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},README.md`], {
      cwd: worktree,
      env,
    });

    const result = spawnSync("sh", ["scripts/pre-commit.sh"], {
      cwd: worktree,
      env,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("README.md:2 is 121 chars (max 120)");
  });
});

describe("engine-task gate diagnostics", () => {
  it("retains early width diagnostics in the gate output", () => {
    const workflow = parse(
      fs.readFileSync(path.join(ROOT, ".claude/workflows/engine-task.yaml"), "utf8"),
    ) as {
      states: Record<string, { command: string; prompt: string }>;
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-width-gate-"));
    temporaryPaths.push(dir);
    fs.writeFileSync(
      path.join(dir, "git"),
      '#!/bin/sh\ncase "$1" in rev-list) echo 1;; status) :;; esac\n',
      { mode: 0o755 },
    );
    const check = path.join(dir, "check");
    fs.writeFileSync(
      check,
      `#!/bin/sh\necho 'README.md:4 is 121 chars (max 120)'\ni=0; while [ "$i" -lt 100 ]; do echo noise; i=$((i+1)); done\nexit 1\n`,
      { mode: 0o755 },
    );
    const result = spawnSync("sh", ["-c", workflow.states.project_gate.command], {
      cwd: dir,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        CHECK: check,
        KEEP: path.join(ROOT, "scripts/keep-gate-output.mjs"),
        QUEUE: path.join(dir, "batch/queue.yaml"),
        TASK: "WIDTH",
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("README.md:4 is 121 chars (max 120)");
  });

  it("asks for width diagnostics verbatim in the blocked note", () => {
    const workflow = parse(
      fs.readFileSync(path.join(ROOT, ".claude/workflows/engine-task.yaml"), "utf8"),
    ) as {
      states: Record<string, { prompt: string }>;
    };
    expect(workflow.states.blocked.prompt).toMatch(/width diagnostics[\s\S]*quote each/i);
  });
});

describe("the documentation width checker", () => {
  it("prints every overlong prose line and exits 1", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "docs-width-cli-")), "guide.md");
    temporaryPaths.push(path.dirname(file));
    fs.writeFileSync(file, `# Guide\n${"x".repeat(121)}\n`);

    const result = spawnSync("node", ["scripts/check-docs-width.mjs", file], {
      cwd: ROOT,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toBe(`${file}:2 is 121 chars (max 120)\n`);
  });

  it("passes clean prose", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "docs-width-cli-")), "guide.md");
    temporaryPaths.push(path.dirname(file));
    fs.writeFileSync(file, "# Guide\nShort prose.\n");

    const result = spawnSync("node", ["scripts/check-docs-width.mjs", file], {
      cwd: ROOT,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });
});
