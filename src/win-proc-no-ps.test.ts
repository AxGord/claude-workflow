import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { systemProbes } from "./pool.js";
import { processStart } from "./process.js";

// ENG-WIN-PROC: Windows has no `ps` and no `lsof`, and these checks must still answer there. The test empties
// the PATH, so a check that spawns `ps` by name fails as it does on a stock Windows. It runs on a Windows host
// only: macOS and Linux keep their `ps` calls, and `win-proc-windows.test.ts` pins the Windows forms on any OS.

const dirs: string[] = [];
let savedPath: string | undefined;
const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === "path") ?? "PATH";

beforeEach(() => {
  savedPath = process.env[pathKey];
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "wf-win-proc-"));
  dirs.push(empty);
  process.env[pathKey] = empty;
});

afterEach(() => {
  if (savedPath === undefined) delete process.env[pathKey];
  else process.env[pathKey] = savedPath;
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe.runIf(process.platform === "win32")(
  "process checks with no ps and no lsof on PATH",
  () => {
    it("processStart names the start of this process", () => {
      expect(processStart(process.pid)).toBeTypeOf("string");
    });

    it("two readings of one process agree, so a live owner is not taken for a reused pid", () => {
      expect(processStart(process.pid)).toBe(processStart(process.pid));
    });

    it("the system process table names this process with its parent and group", () => {
      const procs = systemProbes.processes?.() ?? [];
      expect(procs.find(p => p.pid === process.pid)).toMatchObject({
        pid: process.pid,
        ppid: process.ppid,
        pgid: process.pid,
      });
    });
  },
);
