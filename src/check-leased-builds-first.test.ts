import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { shellForm, shellPath } from "./test-posix-shell.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// A fresh worktree has no build/. The tests of the check exec build/queue-cli.js, so a check run there
// reports false failures until `npm run build`. The fixture's package.json keeps the real script names
// (build, check:static, check:tests); check:tests fails the way those tests do when build/queue-cli.js is absent,
// and build counts its runs in builds.log.
// With `ownLauncher` the fixture carries the real scripts/wf-run, which execs build/wf-run.js: a file that only the
// fixture's build creates (a stand-in that runs the command after `--`).
function fixture(ownLauncher = false): string {
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), "wf-check-leased-build-"));
  dirs.push(tree);
  fs.mkdirSync(path.join(tree, "scripts"));
  fs.mkdirSync(path.join(tree, "src"));
  fs.copyFileSync(
    path.join(root, "scripts/check-leased.sh"),
    path.join(tree, "scripts/check-leased.sh"),
  );
  // A lease stand-in: runs the command after `--`, as wf-run does once it has the grant.
  if (ownLauncher) {
    fs.copyFileSync(path.join(root, "scripts/wf-run"), path.join(tree, "scripts/wf-run"));
    fs.chmodSync(path.join(tree, "scripts/wf-run"), 0o755);
    fs.writeFileSync(
      path.join(tree, "scripts/launcher.js"),
      // Through a shell: on Windows `npm` is `npm.cmd`, which spawnSync cannot start by name.
      'const i = process.argv.indexOf("--");\n' +
        'const r = require("node:child_process").spawnSync(process.argv.slice(i + 1).join(" "), { shell: true, stdio: "inherit" });\n' +
        "process.exit(r.status ?? 1);\n",
    );
  } else {
    fs.writeFileSync(
      path.join(tree, "scripts/wf-run"),
      '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
      { mode: 0o755 },
    );
  }
  // The fixture's npm scripts are POSIX commands; npm runs them under cmd.exe on Windows unless told otherwise.
  fs.writeFileSync(path.join(tree, ".npmrc"), `script-shell=${shellForm(shellPath())}\n`);
  fs.writeFileSync(
    path.join(tree, "package.json"),
    JSON.stringify({
      name: "fixture",
      scripts: {
        build:
          "mkdir -p build && echo ok > build/queue-cli.js && echo built >> builds.log" +
          (ownLauncher ? " && cp scripts/launcher.js build/wf-run.js" : ""),
        "check:static": "true",
        "check:tests":
          "test -f build/queue-cli.js || { echo 'Cannot find module build/queue-cli.js'; exit 1; }",
        check: "npm run check:static && npm run check:tests",
      },
    }),
  );
  fs.writeFileSync(path.join(tree, "src/a.ts"), "export {};\n");
  return tree;
}

function check(tree: string, extra: NodeJS.ProcessEnv = {}, defaultLauncher = false) {
  const env = { ...process.env };
  delete env.WF_THREADS;
  delete env.WF_RUN;
  const run = spawnSync("sh", ["scripts/check-leased.sh"], {
    cwd: tree,
    env: {
      ...env,
      ...(defaultLauncher ? {} : { WF_RUN: path.join(tree, "scripts/wf-run") }),
      ...extra,
    },
    encoding: "utf8",
  });
  const log = path.join(tree, "builds.log");
  const builds = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0;
  return { out: run.stdout + run.stderr, status: run.status, builds };
}

it("scripts/check-leased.sh builds a fresh worktree before its test half runs", () => {
  const run = check(fixture());
  expect(run.status).toBe(0);
  expect(run.builds).toBe(1);
});

it("builds a tree whose source is newer than its build, and not one whose build is current", () => {
  const tree = fixture();
  expect(check(tree).builds).toBe(1);
  expect(check(tree).builds).toBe(1);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(tree, "src/a.ts"), later, later);
  const stale = check(tree);
  expect(stale.status).toBe(0);
  expect(stale.builds).toBe(2);
});

it("builds under a lease the caller already holds (WF_THREADS set) too", () => {
  const run = check(fixture(), { WF_THREADS: "4" });
  expect(run.status).toBe(0);
  expect(run.builds).toBe(1);
});

it("a fresh worktree whose own wf-run launcher is not built yet is built unleased, then leased", () => {
  const run = check(fixture(true), {}, true);
  expect(run.status).toBe(0);
  expect(run.builds).toBe(1);
});

it("a red build stops the check before the tests", () => {
  const tree = fixture();
  const pkg = JSON.parse(fs.readFileSync(path.join(tree, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  pkg.scripts.build = "exit 3";
  fs.writeFileSync(path.join(tree, "package.json"), JSON.stringify(pkg));
  const run = check(tree);
  expect(run.status).toBe(3);
});
