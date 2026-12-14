import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { expect, it } from "vitest";

it("classifies pane-only and server lands using scratch repository history", () => {
  const workflow = parse(readFileSync(".claude/workflows/engine-task.yaml", "utf8")) as {
    states: { project_land: { command: string } };
  };
  const command = workflow.states.project_land.command;
  const end = command.indexOf('\necho "landed ');
  const start = command.lastIndexOf('rm -f "$mark"\n', end);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const decision = command.slice(start + 'rm -f "$mark"\n'.length, end);
  const repo = mkdtempSync(path.join(os.tmpdir(), "wf-restart-scope-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    mkdirSync(path.join(repo, "src"));
    writeFileSync(path.join(repo, "src/index.ts"), 'import "./server.js";\n');
    writeFileSync(path.join(repo, "src/server.ts"), "export const server = 1;\n");
    writeFileSync(path.join(repo, "src/pane.ts"), "export const pane = 1;\n");
    git("add", "src");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(path.join(repo, "src/pane.ts"), "export const pane = 2;\n");
    git("commit", "-qam", "pane");
    const pane = git("rev-parse", "HEAD");
    writeFileSync(path.join(repo, "src/server.ts"), "export const server = 2;\n");
    git("commit", "-qam", "server");
    const server = git("rev-parse", "HEAD");
    symlinkSync(path.resolve("build"), path.join(repo, "build"));
    const run = (from: string, merged: string) =>
      execFileSync("sh", ["-c", decision], {
        cwd: repo,
        env: { ...process.env, from, merged },
        encoding: "utf8",
      });
    expect(run(base, pane)).toMatch(/^no restart needed \(/);
    expect(run(pane, server)).toMatch(/^RESTART Claude/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
