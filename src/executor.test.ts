import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Executor } from "./executor.js";
import { PWD, shellForm } from "./test-posix-shell.js";
import type { StateDefinition } from "./types.js";

describe("Executor", () => {
  let executor: Executor;

  beforeEach(() => {
    executor = new Executor();
  });

  describe("exec", () => {
    it("runs successful command", async () => {
      const state: StateDefinition = { type: "exec", command: "echo hello" };
      const result = await executor.execute(state, {});
      expect(result.success).toBe(true);
      expect(result.type).toBe("exec");
      expect(result.stdout).toContain("hello");
      expect(result.exit_code).toBe(0);
    });

    it("captures stderr", async () => {
      const state: StateDefinition = { type: "exec", command: "echo err >&2" };
      const result = await executor.execute(state, {});
      expect(result.success).toBe(true);
      expect(result.stderr).toContain("err");
    });

    it("injects WF_PLUGIN_ROOT pointing at the plugin root", async () => {
      const state: StateDefinition = { type: "exec", command: 'echo "$WF_PLUGIN_ROOT"' };
      const result = await executor.execute(state, {});
      expect(result.success).toBe(true);
      // executor.ts and this test both live one level below the repo root
      // (src/, or build/ when compiled), so ".." from this file is the plugin
      // root. fileURLToPath mirrors the src derivation (decodes %-escapes).
      const expectedRoot = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
      expect(result.stdout!.trim()).toBe(expectedRoot);
    });

    it("state env overrides WF_PLUGIN_ROOT", async () => {
      const state: StateDefinition = {
        type: "exec",
        command: 'echo "$WF_PLUGIN_ROOT"',
        env: { WF_PLUGIN_ROOT: "/custom" },
      };
      const result = await executor.execute(state, {});
      expect(result.stdout!.trim()).toBe("/custom");
    });

    it("reports failure for non-zero exit", async () => {
      const state: StateDefinition = { type: "exec", command: "exit 42" };
      const result = await executor.execute(state, {});
      expect(result.success).toBe(false);
      expect(result.exit_code).toBe(42);
    });

    it("respects timeout", async () => {
      const state: StateDefinition = { type: "exec", command: "sleep 60", timeout: 100 };
      const result = await executor.execute(state, {});
      expect(result.success).toBe(false);
    });

    it("truncates output > 10KB", async () => {
      // Generate ~15KB of output
      const state: StateDefinition = {
        type: "exec",
        command: "head -c 15000 /dev/zero | tr '\\0' x",
      };
      const result = await executor.execute(state, {});
      expect(result.success).toBe(true);
      expect(result.stdout!.length).toBeLessThanOrEqual(10 * 1024 + 20); // 10KB + truncation marker
      expect(result.stdout).toContain("...[truncated]");
    });

    it("substitutes template vars in command", async () => {
      const state: StateDefinition = { type: "exec", command: "echo {{name}}" };
      const result = await executor.execute(state, { name: "test_value" });
      expect(result.stdout).toContain("test_value");
    });

    it("passes env vars", async () => {
      const state: StateDefinition = {
        type: "exec",
        command: "echo $MY_VAR",
        env: { MY_VAR: "{{val}}" },
      };
      const result = await executor.execute(state, { val: "hello_env" });
      expect(result.stdout).toContain("hello_env");
    });
  });

  describe("exec background", () => {
    it("returns PID and success", async () => {
      const state: StateDefinition = { type: "exec", command: "sleep 0.1", background: true };
      const result = await executor.execute(state, {});
      expect(result.success).toBe(true);
      expect(result.pid).toBeTypeOf("number");
      expect(result.pid).toBeGreaterThan(0);
    });
  });

  describe("fetch", () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it("handles successful GET", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve("response body"),
      });

      const state: StateDefinition = { type: "fetch", url: "https://example.com/api" };
      const result = await executor.execute(state, {});

      expect(result.success).toBe(true);
      expect(result.type).toBe("fetch");
      expect(result.status).toBe(200);
      expect(result.body).toBe("response body");
    });

    it("reports HTTP error", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        text: () => Promise.resolve("not found"),
      });

      const state: StateDefinition = { type: "fetch", url: "https://example.com/missing" };
      const result = await executor.execute(state, {});

      expect(result.success).toBe(false);
      expect(result.status).toBe(404);
      expect(result.error).toBe("HTTP 404");
    });

    it("reports network error", async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network failure"));

      const state: StateDefinition = { type: "fetch", url: "https://example.com/down" };
      const result = await executor.execute(state, {});

      expect(result.success).toBe(false);
      expect(result.error).toBe("Network failure");
    });

    it("retries on failure then succeeds", async () => {
      let attempt = 0;
      globalThis.fetch = vi.fn().mockImplementation(() => {
        attempt++;
        if (attempt < 3) return Promise.reject(new Error("retry me"));
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve("ok"),
        });
      });

      const state: StateDefinition = {
        type: "fetch",
        url: "https://example.com/flaky",
        retry: { max: 3, interval: 10 },
      };
      const result = await executor.execute(state, {});

      expect(result.success).toBe(true);
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    it("fails after exhausting retries", async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error("always fail"));

      const state: StateDefinition = {
        type: "fetch",
        url: "https://example.com/dead",
        retry: { max: 2, interval: 10 },
      };
      const result = await executor.execute(state, {});

      expect(result.success).toBe(false);
      expect(result.error).toBe("always fail");
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it("substitutes template vars in url", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve("ok"),
      });

      const state: StateDefinition = { type: "fetch", url: "https://{{host}}/api" };
      await executor.execute(state, { host: "example.com" });

      expect(globalThis.fetch).toHaveBeenCalledWith("https://example.com/api", expect.any(Object));
    });
  });
});

describe("Executor — ENG-1a", () => {
  const executor = new Executor();
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("reports duration_ms for every action", async () => {
    const r = await executor.execute({ type: "exec", command: "sleep 0.05" }, {});
    expect(r.duration_ms).toBeGreaterThanOrEqual(40);
  });

  it("injects session ids and runs in the context cwd", async () => {
    const r = await executor.execute(
      {
        type: "exec",
        command: `${PWD}; echo "$WF_SESSION_ID/$WF_PARENT_SESSION_ID/$WF_ROOT_SESSION_ID"`,
      },
      {},
      { sessionId: "s", rootSessionId: "s", cwd: fs.realpathSync(os.tmpdir()) },
    );
    expect(r.stdout!.trim().split("\n")).toEqual([shellForm(fs.realpathSync(os.tmpdir())), "s//s"]);
  });

  it("a timeout kills the whole group, including the shell's children", async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-to-")), "pid");
    const r = await executor.execute(
      { type: "exec", command: `sleep 30 & echo $! > "${pidFile}"; wait`, timeout: 300 },
      {},
    );
    expect(r.exit_code).toBe(124);
    for (
      let i = 0;
      i < 1500 && !(fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").endsWith("\n"));
      i++
    )
      await new Promise(res => setTimeout(res, 20));
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    for (let i = 0; i < 1500 && alive(pid); i++) await new Promise(res => setTimeout(res, 20));
    expect(alive(pid)).toBe(false);
  });
});

describe("killProcessGroup", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never signals pid <= 1 or a non-integer pid (kill(-1) = every user process)", async () => {
    const { killProcessGroup } = await import("./executor.js");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    for (const pid of [1, 0, -1, -42, 1.5, NaN]) killProcessGroup(pid);
    expect(kill).not.toHaveBeenCalled();
    killProcessGroup(4242);
    expect(kill).toHaveBeenCalledWith(-4242, "SIGTERM");
  });
});

describe("exec: a rejection on the way to the result", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
    vi.restoreAllMocks();
  });
  const settled = <T>(p: Promise<T>, ms: number): Promise<T | "hung"> =>
    Promise.race([p, new Promise<"hung">(res => setTimeout(() => res("hung"), ms))]);

  it("a failed group reap after a timeout still yields the timeout result", async () => {
    const reaper = Executor as unknown as { _reapGroup: () => Promise<void> };
    vi.spyOn(reaper, "_reapGroup").mockRejectedValue(new Error("reap boom"));
    const r = await settled(
      new Executor().execute({ type: "exec", command: "sleep 30", timeout: 100 }, {}),
      2000,
    );
    await new Promise(res => setTimeout(res, 50));
    expect(unhandled).toEqual([]);
    expect(r).not.toBe("hung");
    expect((r as { exit_code: number }).exit_code).toBe(124);
    expect((r as { error: string }).error).toContain("reap boom");
  });

  it("a failed detached-run record does not hold back the result", async () => {
    const r = await settled(
      new Executor().execute(
        { type: "exec", command: "echo ok" },
        {},
        {
          sessionId: "s",
          rootSessionId: "s",
          onDetached: () => Promise.reject(new Error("record boom")),
        },
      ),
      2000,
    );
    await new Promise(res => setTimeout(res, 50));
    expect(unhandled).toEqual([]);
    expect(r).not.toBe("hung");
    expect((r as { stdout: string }).stdout.trim()).toBe("ok");
  });

  it("a throwing result reader ends the step with exit 1 and its message", async () => {
    const ex = Executor as unknown as { _runResult: () => never };
    vi.spyOn(ex, "_runResult").mockImplementation(() => {
      throw new Error("read boom");
    });
    const r = await settled(new Executor().execute({ type: "exec", command: "echo ok" }, {}), 2000);
    await new Promise(res => setTimeout(res, 50));
    expect(unhandled).toEqual([]);
    expect(r).not.toBe("hung");
    expect((r as { exit_code: number }).exit_code).toBe(1);
    expect((r as { success: boolean }).success).toBe(false);
    expect((r as { error: string }).error).toContain("read boom");
  });

  it("a throwing result reader after a timeout still settles", async () => {
    const ex = Executor as unknown as { _runResult: () => never };
    vi.spyOn(ex, "_runResult").mockImplementation(() => {
      throw new Error("read boom");
    });
    const r = await settled(
      new Executor().execute({ type: "exec", command: "sleep 30", timeout: 100 }, {}),
      3000,
    );
    await new Promise(res => setTimeout(res, 50));
    expect(unhandled).toEqual([]);
    expect(r).not.toBe("hung");
    expect((r as { error: string }).error).toContain("read boom");
  });
});
