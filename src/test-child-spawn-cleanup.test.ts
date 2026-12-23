import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scaledMs, spawnChild } from "./test-helpers.js";
import { vitestEntry } from "./test-posix-shell.js";

// ENG-TEST-CHILD-SPAWN-TIMEOUT-CLEANUP: the tests that spawn a child vitest must remove the temp
// directories they make and give the child a timeout that fails with its own output. This runs
// src/test-child-vitest.test.ts (which itself runs src/test-git-no-sign.test.ts and its fixtures) with
// a preload that records each directory made and removed. What is left on disk answers nothing: each
// test file's TMPDIR is removed whole by the suite's setup (src/test-settings-env.ts).
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const TMP_RECORDER = [
  'const fs = require("node:fs");',
  "const note = r => fs.appendFileSync(process.env.WF_TMP_LOG, JSON.stringify(r) + '\\n');",
  "const make = fs.mkdtempSync;",
  "fs.mkdtempSync = (...args) => { const made = make(...args); note({ made }); return made; };",
  "const remove = fs.rmSync;",
  "fs.rmSync = (target, ...args) => { remove(target, ...args); note({ removed: String(target) }); };",
].join("\n");

describe("tests that spawn a child vitest clean up after themselves", () => {
  it(
    "leave none of their mkdtemp directories behind",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-spawncleanup-"));
      try {
        const preload = path.join(tmp, "record.cjs");
        const log = path.join(tmp, "dirs.jsonl");
        fs.writeFileSync(preload, TMP_RECORDER);
        const r = spawnChild(
          process.execPath,
          [
            vitestEntry(ROOT),
            "run",
            "--configLoader=runner",
            "--no-cache",
            "--maxWorkers=1",
            "src/test-child-vitest.test.ts",
          ],
          {
            cwd: ROOT,
            env: {
              ...process.env,
              TMPDIR: tmp,
              WF_TMP_LOG: log,
              NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require=${preload}`,
            },
            // Allow the child's setup guard plus Vitest startup and teardown.
            timeout: scaledMs(660_000),
          },
        );
        expect(r.status, r.stdout + r.stderr).toBe(0);
        const recs = fs
          .readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map(l => JSON.parse(l) as { made?: string; removed?: string });
        const removed = new Set(recs.map(e => e.removed));
        const made = recs
          .map(e => e.made ?? "")
          .filter(d => /^wf-(nosign|childvitest|signprobe)-/.test(path.basename(d)));
        // every level was recorded: the two nested-vitest tests and the fixtures under them
        const kinds = new Set(made.map(d => path.basename(d).split("-")[1]));
        expect([...kinds].sort()).toEqual(["childvitest", "nosign", "signprobe"]);
        expect(made.filter(d => !removed.has(d))).toEqual([]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    scaledMs(720_000),
  );

  it("spawnChild fails a hung child at its timeout, with the child's own output", () => {
    const hang = 'process.stderr.write("child says hello\\n"); setTimeout(() => {}, 60000)';
    expect(() => spawnChild("node", ["-e", hang], { timeout: 1500 })).toThrow(
      /ETIMEDOUT[\s\S]*child says hello/,
    );
  });

  it("every test that spawns a child vitest goes through spawnChild with a timeout", () => {
    for (const file of [
      "test-child-vitest",
      "test-child-vitest-chain",
      "test-child-vitest-slow-host",
      "release-flaky-dashboard-counts-slow-host",
      "test-git-no-sign",
      "ci-browser-red",
      "ci-shallow-clone-tests",
    ]) {
      const text = fs.readFileSync(path.join(ROOT, "src", `${file}.test.ts`), "utf8");
      expect([file, /\bspawnSync\(/.test(text)]).toEqual([file, false]);
      expect([file, /spawnChild\([^;]*?timeout: (?:scaledMs\()?\d[\d_]*/s.test(text)]).toEqual([
        file,
        true,
      ]);
    }
  });
});
