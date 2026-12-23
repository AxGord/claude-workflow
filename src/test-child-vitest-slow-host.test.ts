import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WORKER_ENTRY } from "./test-child-vitest-probe.js";
import { scaledMs, spawnChild, TIMEOUT_FACTOR_ENV } from "./test-helpers.js";
import { vitestEntry } from "./test-posix-shell.js";

// ENG-CHILD-VITEST-TESTS-TIMEOUT-UNDER-LOAD: the nested-vitest tests must survive a modest load that
// arrives after their budgets were set (factor 1, sampled on a quiet host). The load is emulated:
// every vitest fork worker, at every depth, starts DELAY_MS late, so the run is slower by a fixed
// amount per test file whatever this host is doing. A nested run whose file set grows with the suite
// goes past its budget here.
const ROOT = path.resolve(import.meta.dirname, "..");
const DELAY_MS = 4_000;

const SLOW_WORKERS = [
  'const fs = require("node:fs");',
  'const wt = require("node:worker_threads");',
  `if (wt.isMainThread && ${WORKER_ENTRY}.test(process.argv[1] || '')) {`,
  "  fs.appendFileSync(process.env.WF_SLOW_LOG, process.pid + '\\n');",
  `  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${DELAY_MS});`,
  "}",
].join("\n");

describe("a test that spawns a child vitest, on a host that got slower after its budget was set", () => {
  it(
    "src/test-git-no-sign.test.ts still passes",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-slowhost-"));
      try {
        const preload = path.join(dir, "slow.cjs");
        const log = path.join(dir, "workers.log");
        fs.writeFileSync(preload, SLOW_WORKERS);
        const r = spawnChild(
          process.execPath,
          [
            vitestEntry(ROOT),
            "run",
            "--configLoader=runner",
            "--no-cache",
            "--maxWorkers=1",
            "src/test-git-no-sign.test.ts",
          ],
          {
            cwd: ROOT,
            env: {
              ...process.env,
              [TIMEOUT_FACTOR_ENV]: "1",
              WF_SLOW_LOG: log,
              NODE_OPTIONS: `--require=${preload}`,
            },
            // above the nested run's own unscaled 270 s, so that one is what fails
            timeout: scaledMs(360_000),
          },
        );
        // the emulation reached the nested run, not only the outer worker
        expect(fs.readFileSync(log, "utf8").trim().split("\n").length).toBeGreaterThan(1);
        expect(r.status, (r.stdout + r.stderr).slice(-6000)).toBe(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    scaledMs(420_000),
  );
});
