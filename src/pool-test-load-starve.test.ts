import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupDir } from "./test-helpers.js";

// ENG-POOL-TEST-STARVE-FLAKE: the pool timing tests go red on a loaded host although nothing they
// guard is broken. Each case here runs one of those tests in a child vitest with ONE kind of host
// slowness injected at a fixed point (instead of hoping for real load): every wake, kill and lease
// still happens, only later. A load-independent test stays green under it.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) cleanupDir(d);
});

/** Preload of the child run: blocks the event loop where a descheduled process would be late. */
const STALL = `
const fs = require("node:fs");
const cp = require("node:child_process");
const mode = process.env.STALL_MODE;
const mark = process.env.STALL_MARK;
let done = false;
const stall = ms => {
  fs.appendFileSync(mark, mode + " " + ms + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
if (mode === "grant") {
  // one slow pool pass: the first rewrite of pool.json that takes a waiter off the queue
  const rename = fs.renameSync;
  const waiting = fp => {
    try { return JSON.parse(fs.readFileSync(fp, "utf8")).waiting.length; } catch { return 0; }
  };
  fs.renameSync = (from, to) => {
    const slow = !done && String(to).endsWith("pool.json") && waiting(from) < waiting(to);
    rename(from, to);
    // under the poll of the guarded tests: the release wake is late, never lost
    if (slow) { done = true; stall(4000); }
  };
} else if (mode === "kill") {
  // one late timeout kill of an exec's process group
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if (!done && pid < 0 && signal === "SIGTERM") { done = true; stall(2500); }
    return kill(pid, signal);
  };
} else if (mode === "spawn") {
  // a server slow between two shard spawns
  const spawn = cp.spawn;
  cp.spawn = (...args) => {
    const child = spawn(...args);
    if (args.some(a => a && a.env && a.env.WF_SHARD)) stall(1500);
    return child;
  };
}
require("node:module").syncBuiltinESMExports();
`;

const underStall = (mode: "grant" | "kill" | "spawn", file: string, name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-stall-"));
  dirs.push(dir);
  const preload = path.join(dir, "stall.cjs");
  const mark = path.join(dir, "stalled");
  fs.writeFileSync(preload, STALL);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST")),
  );
  const run = spawnSync(
    process.execPath,
    [
      path.join(ROOT, "node_modules", "vitest", "vitest.mjs"),
      "run",
      file,
      "-t",
      name,
      "--configLoader",
      "runner",
      "--no-cache",
      "--maxWorkers",
      "1",
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 240_000,
      env: {
        ...env,
        NODE_OPTIONS: `${env.NODE_OPTIONS ?? ""} --require=${preload}`,
        NO_COLOR: "1",
        STALL_MODE: mode,
        STALL_MARK: mark,
      },
    },
  );
  return {
    stalled: fs.existsSync(mark),
    status: run.status,
    tail: `${run.stdout}${run.stderr}`.slice(-2500),
  };
};

describe("pool timing tests on a slow host", () => {
  it.each([
    ["grant", "src/pool-wake.test.ts", "a release right after the waiter queued wakes it"],
    ["grant", "src/pool-wake.test.ts", "a release wakes the waiter although fs.watch never fires"],
    ["grant", "src/pool.test.ts", "a release wakes a waiter at once"],
    ["kill", "src/exec-timeout-pool-wait.test.ts", "a wait that never ends is cut at the ceiling"],
    ["spawn", "src/fanout.test.ts", "real processes: every shard runs"],
  ] as const)(
    "a late %s does not fail %s: %s",
    (mode, file, name) => {
      const got = underStall(mode, file, name);
      expect(got.stalled, `the stall never fired\n${got.tail}`).toBe(true);
      expect(got.status, got.tail).toBe(0);
    },
    300_000,
  );
});
