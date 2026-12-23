import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { shellForm, shellPath } from "./test-posix-shell.js";

// The current apq engine refuses a retired HXQ_* knob that is set (exit 2), so an
// engine step that still sets HXQ_QUIET never reaches the linter.

const root = shellForm(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));

// The stub refuses the retired knob as apq does, prints the current one with each call, fails a parser
// probe that is not quiet, and refuses an inline probe that names no language, as apq does.
const STUB = `#!/bin/sh
if [ -n "\${HXQ_QUIET+x}" ]; then
    echo "apq: HXQ_QUIET is no longer read; set APQ_QUIET instead" >&2
    exit 2
fi
if [ "$1" = probe ] && [ "$APQ_QUIET" != 1 ]; then exit 1; fi
if [ "$1" = probe ] && [ "$2 $3" != "--lang haxe" ]; then
    echo "apq probe: no argument names a file of a known language — pass --lang <name>" >&2
    exit 2
fi
echo "stub-ran quiet=$APQ_QUIET $*"
exit 0
`;

describe("engine steps against an apq that refuses HXQ_QUIET and a probe without a language", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hxq-quiet-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "apq"), STUB, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "Probe.hx"), "class Probe {}\n");
    env = { ...process.env };
    // Windows spells the variable `Path`, and a second `PATH` key beside it is not reliably the one read.
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = `${bin}${path.delimiter}${env[pathKey]}`;
    delete env.HXQ_QUIET;
    delete env.APQ_QUIET;
    delete env.LINT_PROBE;
    delete env.LINT_LIST_RULES;
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sh = (args: string[], extra: NodeJS.ProcessEnv = {}) =>
    spawnSync(shellPath(), args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8" });

  it("hxq-lint-file.sh reaches the rule list, the linter and the formatter, quietly", () => {
    const run = sh([`${root}/scripts/hxq-lint-file.sh`, "Probe.hx"], { LINT_LIST_RULES: "1" });
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain("SKIP:");
    expect(run.stdout).not.toContain("no longer read");
    expect(run.stdout).toContain("stub-ran quiet=1 lint --list-rules Probe.hx");
    expect(run.stdout).toContain("stub-ran quiet=1 lint Probe.hx --all");
    expect(run.stdout).toContain("stub-ran quiet=1 fmt -l Probe.hx");
  });

  it("scan-project.sh reports the Haxe tool as OK", () => {
    const run = sh([`${root}/scripts/scan-project.sh`, shellForm(dir)]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("(apq OK)");
  });

  it("the file-review probe_apq command succeeds", () => {
    const template = parse(
      fs.readFileSync(path.join(root, "templates", "file-review.yaml"), "utf8"),
    ) as {
      states: { probe_apq: { command: string } };
    };
    const run = sh(["-c", template.states.probe_apq.command]);
    expect(run.status).toBe(0);
  });
});
