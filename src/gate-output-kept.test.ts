import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { render } from "./template.js";

const root = resolve(import.meta.dirname, "..");
const states = (
  parse(readFileSync(join(root, ".claude/workflows/engine-task.yaml"), "utf8")) as {
    states: Record<
      string,
      { command: string; prompt: string; context_set: Record<string, string> }
    >;
  }
).states;

it("retains each red gate and carries its failing test into both fix briefs", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-kept-"));
  try {
    writeFileSync(
      join(dir, "git"),
      '#!/bin/sh\ncase "$1" in rev-list) echo 1;; status) :;; esac\n',
      { mode: 0o755 },
    );
    const check = join(dir, "check");
    writeFileSync(
      check,
      '#!/bin/sh\nprintf "FAIL important.test.ts > breaks\\nError: broken\\n"\nexit 1\n',
      { mode: 0o755 },
    );
    const queue = join(dir, "batch", "queue.yaml");
    const env = {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      CHECK: check,
      KEEP: join(root, "scripts/keep-gate-output.mjs"),
      QUEUE: queue,
      TASK: "T-ONE",
    };
    const gate = () =>
      spawnSync("sh", ["-c", states.project_gate.command], { cwd: dir, env, encoding: "utf8" });
    const first = gate();
    expect(first.status).toBe(1);
    const saved = join(dir, "backups/slice-logs/T-ONE/gate-1.txt");
    const content = readFileSync(saved, "utf8");
    expect(content).toContain("FAIL important.test.ts > breaks\nError: broken");
    expect(first.stdout).toContain(saved);
    expect(first.stdout).toContain(content);
    const context = { fix_cause: first.stdout };
    expect(render(states.gate_fix.prompt, { context, visits: {} })).toContain(first.stdout);
    expect(render(states.gate_fix_codex.context_set.codex_brief, { context })).toContain(
      first.stdout,
    );
    expect(states.gate_fix_claude.prompt).toContain("{{context.codex_brief}}");
    expect(gate().stdout).toContain("gate-2.txt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("puts failures and errors first within the stated cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-cap-"));
  try {
    const log = join(dir, "output");
    writeFileSync(
      log,
      `${"ordinary output\n".repeat(2000)}FAIL late.test.ts > fails\nError: late\n`,
    );
    const result = spawnSync(
      "node",
      [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "TWO", log],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const kept = readFileSync(join(dir, "backups/slice-logs/TWO/gate-1.txt"), "utf8");
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(12000);
    expect(kept).toMatch(
      /cap 12000 bytes[\s\S]*FAIL late.test.ts > fails\nError: late\nordinary output/,
    );
    expect(kept).toContain("[output truncated at cap]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves a later multiline failure after an early error and more than a cap of indented output", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-passage-"));
  try {
    const log = join(dir, "output");
    const passage =
      "FAIL late.test.ts > compares values\nAssertionError: values differ\n\n- Expected: 42\n+ Received: 0\n  at late.test.ts:12:3\n";
    const earlyError = "Error: early diagnostic\n";
    const continuation = "  ordinary output\n";
    const earlySection = earlyError + continuation.repeat(40);
    writeFileSync(
      log,
      `${earlyError}${continuation.repeat(2000)}${passage}${"more ordinary output\n".repeat(2000)}`,
    );
    const result = spawnSync(
      "node",
      [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "THREE", log],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(earlySection + passage + continuation);
    expect(readFileSync(join(dir, "backups/slice-logs/THREE/gate-1.txt"), "utf8")).toContain(
      passage,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps complete lines from an oversized failure before the next failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-section-"));
  try {
    const log = join(dir, "output");
    const head = "FAIL large.test.ts\nExpected: 42\n";
    const next = "AssertionError: values differ\n  at large.test.ts:12:3\n";
    writeFileSync(log, head + "  " + "é".repeat(6000) + "\n" + next);
    const result = spawnSync(
      "node",
      [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "LARGE", log],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const kept = readFileSync(join(dir, "backups/slice-logs/LARGE/gate-1.txt"), "utf8");
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(12000);
    expect(kept).toContain(head + "[section truncated]\n" + next);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const lateFailure =
  "FAIL late.test.ts > compares values\nAssertionError: " + "x".repeat(980) + "\n";

it.each([
  {
    label: "reserves space for a later failure after long early continuations",
    output: "Error: early diagnostic\n" + ("  " + "x".repeat(997) + "\n").repeat(30) + lateFailure,
    expected: ["Error: early diagnostic\n", lateFailure],
  },
  {
    label: "counts omitted sections when minimum shares exceed the cap",
    output: Array.from(
      { length: 50 },
      (_, index) => `FAIL case-${String(index + 1).padStart(2, "0")} ${"x".repeat(1986)}\n`,
    ).join(""),
    expected: ["FAIL case-01 ", "FAIL case-19 ", "[31 more failure sections omitted]\n"],
  },
  {
    label: "cuts a 20000-byte header at a UTF-8 character boundary",
    output: "FAIL " + "€".repeat(6664) + "ab\n",
    expected: ["FAIL " + "€".repeat(1000), "[section truncated]\n"],
  },
])("$label", ({ output, expected }) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-share-"));
  try {
    const log = join(dir, "output");
    writeFileSync(log, output);
    const result = spawnSync(
      "node",
      [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "SHARE", log],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const kept = readFileSync(join(dir, "backups/slice-logs/SHARE/gate-1.txt"));
    expect(kept.length).toBeLessThanOrEqual(12000);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(kept);
    expect(decoded).not.toContain("\uFFFD");
    for (const fragment of expected) expect(decoded).toContain(fragment);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("retries the same ordinal when interrupted before publication", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-publish-"));
  try {
    const log = join(dir, "output");
    const preload = join(dir, "interrupt.cjs");
    writeFileSync(log, "FAIL a.test.ts\nAssertionError: expected 1\n");
    writeFileSync(
      preload,
      'const fs = require("node:fs"); fs.linkSync = () => process.exit(77); require("node:module").syncBuiltinESMExports();',
    );
    const args = [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "FOUR", log];
    const interrupted = spawnSync("node", ["--require", preload, ...args], { encoding: "utf8" });
    expect(interrupted.status).toBe(77);
    const saved = join(dir, "backups/slice-logs/FOUR/gate-1.txt");
    expect(existsSync(saved)).toBe(false);
    const retry = spawnSync("node", args, { encoding: "utf8" });
    expect(retry.status).toBe(0);
    expect(retry.stdout).toContain(saved);
    expect(readFileSync(saved, "utf8")).toContain("FAIL a.test.ts\nAssertionError: expected 1\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("recognizes diagnostics while keeping passing lines out of failure sections", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-diagnostics-"));
  try {
    const log = join(dir, "output");
    const diagnostics = [
      "× broken test",
      "⎯⎯ Failed Tests 1 ⎯⎯",
      "FAIL test.ts",
      "AssertionError: bad",
      "Error: bad",
      "npm ERR! bad",
      "npm error bad",
      "src/file.ts:12:3 error TS1234",
    ];
    const passing = "  \u001b[32m✔ logs an error\u001b[0m\n";
    writeFileSync(
      log,
      diagnostics.join("\n") + "\n" + passing + "codex-failure/temp\n".repeat(800),
    );
    const result = spawnSync(
      "node",
      [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "DIAG", log],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const kept = readFileSync(join(dir, "backups/slice-logs/DIAG/gate-1.txt"), "utf8");
    expect(kept).toContain(diagnostics.join("\n") + "\n");
    expect(kept.indexOf(passing)).toBeGreaterThan(kept.indexOf("src/file.ts:12:3"));
    expect(kept.indexOf(passing)).toBeLessThan(kept.indexOf("codex-failure/temp"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("retains generic failures after explicit diagnostics and ahead of ordinary output", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-generic-"));
  try {
    const log = join(dir, "output");
    const passing = "  ✓ a failed build logs an error\n";
    writeFileSync(
      log,
      passing +
        "ordinary output\n".repeat(2000) +
        "Build failed\nfatal error: something broke\nFAIL real.test.ts\n",
    );
    const result = spawnSync(
      "node",
      [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "GENERIC", log],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const kept = readFileSync(join(dir, "backups/slice-logs/GENERIC/gate-1.txt"), "utf8");
    expect(kept).toContain("FAIL real.test.ts\nBuild failed\nfatal error: something broke\n");
    expect(kept.indexOf(passing)).toBeGreaterThan(kept.indexOf("fatal error:"));
    expect(Buffer.byteLength(kept)).toBeLessThanOrEqual(12000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("retains sentence-ending failures without prioritizing dotted paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-punctuation-"));
  try {
    const log = join(dir, "output");
    writeFileSync(
      log,
      "failed.log\nerror.txt\n".repeat(800) + "ordinary output\n".repeat(1000) + "Build failed.\n",
    );
    const result = spawnSync(
      "node",
      [join(root, "scripts/keep-gate-output.mjs"), join(dir, "batch/q"), "PUNCT", log],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    const kept = readFileSync(join(dir, "backups/slice-logs/PUNCT/gate-1.txt"), "utf8");
    expect(kept.split("\n")[1]).toBe("Build failed.");
    expect(kept).not.toContain("more failure sections omitted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
