import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ClaudeFolderTrust } from "./claude-trust.js";
import { browserInstalled } from "./site-browser-helpers.js";
import { projectDefaultPriority } from "./project-settings.js";

it("does not resolve a main checkout's local settings while running tests in a linked worktree", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-settings-isolation-"));
  try {
    const main = path.join(root, "main");
    const worktree = path.join(root, "worktree");
    const settings = path.join(main, ".claude", "workflows");
    fs.mkdirSync(settings, { recursive: true });
    fs.mkdirSync(path.join(main, ".git", "worktrees", "test"), { recursive: true });
    fs.mkdirSync(worktree);
    fs.writeFileSync(
      path.join(worktree, ".git"),
      `gitdir: ${path.join(main, ".git", "worktrees", "test")}\n`,
    );
    fs.writeFileSync(
      path.join(settings, "settings.local.json"),
      JSON.stringify({ priority: "urgent" }),
    );

    expect(projectDefaultPriority(worktree)).toBeUndefined();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("reads fixture settings when the temporary directory is reached through a symlink", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-settings-symlink-"));
  try {
    const project = path.join(root, "project");
    const settings = path.join(project, ".claude", "workflows");
    fs.mkdirSync(path.join(project, ".git"), { recursive: true });
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(path.join(settings, "settings.json"), JSON.stringify({ priority: "high" }));
    const alias = path.join(root, "alias");
    fs.symlinkSync(project, alias);
    expect(projectDefaultPriority(alias)).toBe("high");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("ignores a hostile checkout in the system temporary directory", () => {
  const root = fs.mkdtempSync(
    path.join(path.dirname(process.env.WF_TEST_FIXTURES_ROOT!), "hostile-checkout-"),
  );
  try {
    fs.mkdirSync(path.join(root, ".git"));
    const settings = path.join(root, ".claude", "workflows");
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(
      path.join(settings, "settings.local.json"),
      JSON.stringify({ priority: "urgent" }),
    );
    expect(projectDefaultPriority(root)).toBeUndefined();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("isolates inherited Claude config and preserves browser discovery", () => {
  const hostile = fs.mkdtempSync(path.join(os.tmpdir(), "hostile-config-"));
  try {
    const project = path.join(hostile, "project");
    fs.mkdirSync(project);
    fs.writeFileSync(
      path.join(hostile, ".claude.json"),
      JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: true } } }),
    );
    const cacheBase =
      process.platform === "darwin"
        ? path.join(hostile, "Library", "Caches")
        : process.platform === "win32"
          ? path.join(hostile, "AppData", "Local")
          : path.join(hostile, ".cache");
    const cache = path.join(
      cacheBase,
      "ms-playwright",
      "chromium_headless_shell-999999",
      "chrome-mac",
    );
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, "chrome-headless-shell"), "");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: hostile,
      CLAUDE_CONFIG_DIR: hostile,
      WF_PROBE_PROJECT: project,
    };
    delete env.PLAYWRIGHT_BROWSERS_PATH;
    delete env.XDG_CACHE_HOME;
    delete env.LOCALAPPDATA;
    execFileSync(
      process.execPath,
      [
        "node_modules/vitest/vitest.mjs",
        "run",
        "src/local-settings-isolation.test.ts",
        "-t",
        "environment probe",
        "--configLoader",
        "runner",
        "--no-cache",
        "--maxWorkers",
        "1",
      ],
      { env, stdio: "pipe" },
    );
  } finally {
    fs.rmSync(hostile, { recursive: true, force: true });
  }
});

it("environment probe", () => {
  if (!process.env.WF_PROBE_PROJECT) return;
  expect(new ClaudeFolderTrust().trusted(process.env.WF_PROBE_PROJECT)).toBe(false);
  expect(browserInstalled()).toBe(true);
});
