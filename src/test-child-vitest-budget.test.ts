import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  hostFactor,
  scaledMs,
  spawnChild,
  timeoutFactor,
  TIMEOUT_FACTOR_ENV,
} from "./test-helpers.js";

// ENG-WIN-CHILD-VITEST-BUDGET: the tests that start a nested vitest (about fifty files under
// src/test-git-no-sign.test.ts) gave it a fixed 270 s, which the emulated Windows VM and a Mac under
// load ~50 exceed: they failed with ETIMEDOUT before reading any result. Their budgets and guards scale
// with the host; this pins the scale and that each of the three tests takes it, without running them.
const SRC = path.dirname(fileURLToPath(import.meta.url));
const print = 'process.stdout.write(process.env.WF_TEST_TIMEOUT_FACTOR ?? "unset")';

describe("timeoutFactor", () => {
  it("is 1 on a quiet host and grows with the load per cpu, rounded up", () => {
    expect(timeoutFactor({}, 0, 8)).toBe(1);
    expect(timeoutFactor({}, 8, 8)).toBe(1);
    expect(timeoutFactor({}, 9, 8)).toBe(2);
    expect(timeoutFactor({}, 50, 16)).toBe(4);
  });

  it("is capped, and never below 1 (a host that reports no load, or no cpus)", () => {
    expect(timeoutFactor({}, 500, 4)).toBe(8);
    expect(timeoutFactor({}, 0, 0)).toBe(1);
    expect(timeoutFactor({}, Number.NaN, 4)).toBe(1);
  });

  it(`${TIMEOUT_FACTOR_ENV} fixes it, whatever the load; a malformed value is ignored`, () => {
    expect(timeoutFactor({ [TIMEOUT_FACTOR_ENV]: "3" }, 0, 8)).toBe(3);
    expect(timeoutFactor({ [TIMEOUT_FACTOR_ENV]: "2.5" }, 100, 8)).toBe(2.5);
    expect(timeoutFactor({ [TIMEOUT_FACTOR_ENV]: "0.2" }, 0, 8)).toBe(1);
    expect(timeoutFactor({ [TIMEOUT_FACTOR_ENV]: "99" }, 0, 8)).toBe(8);
    expect(timeoutFactor({ [TIMEOUT_FACTOR_ENV]: "fast" }, 17, 8)).toBe(3);
    expect(timeoutFactor({ [TIMEOUT_FACTOR_ENV]: "-2" }, 0, 8)).toBe(1);
  });

  it("scaledMs multiplies a budget by the factor of this process", () => {
    expect(scaledMs(270_000)).toBe(Math.round(270_000 * hostFactor()));
  });

  it("the host is sampled once: a load that crosses a threshold later changes neither a guard nor the child's env", async () => {
    // 16 cpus: load 48 is factor 3, load 49 is factor 4
    const load = vi.spyOn(os, "loadavg");
    load.mockReturnValueOnce([48, 48, 48]).mockReturnValue([49, 49, 49]);
    vi.spyOn(os, "cpus").mockReturnValue(Array.from({ length: 16 }, () => ({}) as os.CpuInfo));
    vi.stubEnv(TIMEOUT_FACTOR_ENV, "");
    vi.resetModules();
    try {
      const fresh = await import("./test-helpers.js");
      const guard = fresh.scaledMs(300_000);
      const timeout = fresh.scaledMs(270_000);
      const r = fresh.spawnChild(process.execPath, ["-e", print], {
        env: { PATH: process.env.PATH },
        timeout: 30_000,
      });
      expect([guard, timeout, r.stdout]).toEqual([900_000, 810_000, "3"]);
      expect(load).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
});

describe("spawnChild hands the timeout factor to the child", () => {
  it("a child whose env names none gets this process's factor, so a nested run scales alike", () => {
    const r = spawnChild(process.execPath, ["-e", print], {
      env: { PATH: process.env.PATH },
      timeout: 30_000,
    });
    expect(r.stdout).toBe(String(hostFactor()));
  });

  it("a factor the caller put in the child's env is kept", () => {
    const r = spawnChild(process.execPath, ["-e", print], {
      env: { PATH: process.env.PATH, [TIMEOUT_FACTOR_ENV]: "6" },
      timeout: 30_000,
    });
    expect(r.stdout).toBe("6");
  });
});

describe("the tests that run a nested vitest scale their budgets", () => {
  for (const file of ["test-git-no-sign", "test-child-vitest", "test-child-spawn-cleanup"]) {
    it(`${file}: the child's timeout and the test's guard go through scaledMs`, () => {
      const text = fs.readFileSync(path.join(SRC, `${file}.test.ts`), "utf8");
      expect([file, /\btimeout: scaledMs\(\d[\d_]*\)/.test(text)]).toEqual([file, true]);
      // a literal budget of a nested run (minutes); a short literal is a hung-child probe, not one
      expect([file, /\btimeout: \d[\d_]{5,}/.test(text)]).toEqual([file, false]);
      expect([file, /\},\s*scaledMs\(\d[\d_]*\),?\s*\);/.test(text)]).toEqual([file, true]);
      expect([file, /\},\s*\d[\d_]*,?\s*\);/.test(text)]).toEqual([file, false]);
    });
  }
});
