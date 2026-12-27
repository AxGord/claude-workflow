import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { parseCodexArgs, runCodex } from "./codex-cli.js";
import { publishCodexLaunch } from "./codex-processes.js";
import { accountLock } from "./codex.js";
import { runCommand } from "./pool-command.js";
import { Pool, describeHeld, poolSnapshot } from "./pool.js";
import { cleanupDir, manualClock, until } from "./test-helpers.js";

vi.mock("./pool-command.js", { spy: true });

it.each([
  [
    "launches the free second Codex account while the first account is still held",
    ["codex-w1"],
    false,
    "earlier locks busy",
  ],
  [
    "skips an account that reported a limit in this run",
    [],
    true,
    "preferred available lock (limited: codex-w1)",
  ],
  ["takes the first account when both are free", [], false, "preferred available lock"],
  [
    "waits for the first account to free when both are held",
    ["codex-w1", "codex-w2"],
    false,
    "first lock available after waiting",
  ],
  [
    "launches the only account when it frees during the second wait window",
    ["codex-w1"],
    false,
    "first lock available after waiting",
    true,
  ],
] as const)("%s", async (_name, held, limitFirst, reason, retryWait = false) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-busy-"));
  const pool = new Pool(path.join(root, "pool"));
  const settings = path.join(root, ".claude", "workflows");
  const accounts = {
    "codex-w1": path.join(root, "codex-w1"),
    ...(retryWait ? {} : { "codex-w2": path.join(root, "codex-w2") }),
  };
  const chain = Object.keys(accounts).map(account => ({ account, model: "fixture" }));
  const result = path.join(root, "result.json");
  const launches: string[] = [];
  const leaseReports: { locks: readonly string[] | undefined; request: string }[] = [];
  const holders: Awaited<ReturnType<Pool["acquire"]>>[] = [];
  let running: Promise<number> | undefined;
  const sessionId = "codex-chain-test";

  try {
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(
      path.join(settings, "settings.yaml"),
      JSON.stringify({ codex: { on_failure: retryWait ? "wait" : "claude", accounts } }),
    );
    vi.stubEnv("WF_TEST_SETTINGS_ROOT", root);
    vi.stubEnv("WF_TEST_FIXTURES_ROOT", "");
    vi.stubEnv("WF_POOL_DIR", pool.dir);
    vi.stubEnv("WF_SESSION_ID", sessionId);
    vi.mocked(runCommand).mockImplementation(
      async (_cmd, _args, _opts, _threads, _attach, _quiet, io) => {
        const view = await pool.status();
        const active = poolSnapshot(view).leases.find(row => row.entry.session_id === sessionId)!;
        expect(active.request).toBe(describeHeld(active.entry));
        leaseReports.push({ locks: active.entry.locks, request: active.request });
        launches.push(io!.env.CODEX_HOME!);
        publishCodexLaunch(io!.env);
        if (limitFirst && launches.length === 1) {
          io!.stdout(
            Buffer.from(
              JSON.stringify({
                type: "turn.failed",
                error: { message: "usage limit" },
              }),
            ),
          );
          return { code: 1 };
        }
        return { code: 0 };
      },
    );

    for (const account of held) {
      const holder = await pool.acquire(
        { threads: 0, locks: [accountLock(account)], cwd: root, label: "repro holder" },
        { waitTimeoutMs: 1000 },
      );
      if (holder.status !== "granted") throw new Error(`could not hold ${account}`);
      holders.push(holder);
    }
    const options = parseCodexArgs(
      [
        "--chain",
        JSON.stringify(chain),
        "--prompt",
        "fixture",
        "--wait-timeout",
        held.length === 2 ? "4" : "1",
        "--result",
        result,
      ],
      root,
    );
    // a wait window ends when the test says so, never because a loaded host was slow to release
    const clock = manualClock();
    let over = false;
    running = runCodex(options);
    void running.finally(() => (over = true));
    if (held.length === 2 || retryWait) {
      await until(() => over || pool.waitingSince(sessionId) !== undefined);
      expect(launches).toEqual([]);
      if (retryWait) {
        const firstWait = pool.waitingSince(sessionId)!;
        clock.advance(options.waitTimeoutSec! * 1000);
        await until(() => over || (pool.waitingSince(sessionId) ?? 0) > firstWait);
        expect(pool.waitingSince(sessionId), "no second wait window").toBeGreaterThan(firstWait);
      }
      const released = holders[retryWait ? 0 : 1];
      if (released.status === "granted") await released.lease.release();
    }
    const exit = await running;
    const outcome: unknown = JSON.parse(fs.readFileSync(result, "utf8"));
    const chosen = !retryWait && (held.length > 0 || limitFirst) ? "codex-w2" : "codex-w1";
    expect({ exit, outcome, launches }).toMatchObject({
      exit: 0,
      outcome: { account: chosen, account_reason: reason },
      launches: limitFirst ? [accounts["codex-w1"], accounts[chosen]] : [accounts[chosen]],
    });
    expect(launches).toHaveLength(limitFirst ? 2 : 1);
    expect(leaseReports.at(-1)).toEqual({
      locks: [accountLock(chosen)],
      request: `lock ${accountLock(chosen)} (${reason.split(" (limited:")[0]})`,
    });
  } finally {
    try {
      for (const holder of holders) if (holder.status === "granted") await holder.lease.release();
      await running;
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      cleanupDir(root);
    }
  }
});
