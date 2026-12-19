import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseCodexArgs, runCodex } from "./codex-cli.js";
import { publishCodexLaunch } from "./codex-processes.js";
import { applyModelTable } from "./model-table.js";
import { runCommand } from "./pool-command.js";
import type { LeaseRequest } from "./pool.js";
import { cleanupDir } from "./test-helpers.js";
import { ModelTableObjectSchema } from "./types.js";

const { acquire } = vi.hoisted(() => ({ acquire: vi.fn() }));
vi.mock("./pool-command.js", { spy: true });
vi.mock("./pool.js", async importOriginal => ({
  ...(await importOriginal<typeof import("./pool.js")>()),
  Pool: class {
    acquire = acquire;
  },
}));

const chain = [
  { account: "personal", model: "personal-model" },
  { account: "worker", model: "work-model", effort: "medium" },
];
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function grantFirst({ locks }: LeaseRequest) {
  return {
    status: "granted",
    lease: {
      entry: { locks: locks?.slice(0, 1), lock_choice_reason: "preferred available lock" },
      threads: 0,
      release() {},
    },
  };
}

function fixture(mode: "wait" | "claude" = "wait") {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-band-")));
  dirs.push(root);
  const settings = path.join(root, ".claude", "workflows");
  const accounts = Object.fromEntries(chain.map(e => [e.account, path.join(root, e.account)]));
  const result = path.join(root, "result.json");
  const last = path.join(root, "last.md");
  const pool = path.join(root, "pool");
  fs.mkdirSync(settings, { recursive: true });
  fs.writeFileSync(
    path.join(settings, "settings.yaml"),
    JSON.stringify({ codex: { on_failure: mode, accounts } }),
  );
  vi.stubEnv("WF_POOL_DIR", pool);
  acquire.mockReset().mockImplementation(grantFirst);
  const launch = vi.mocked(runCommand).mockReset();
  function run(extra: string[] = [], entries: object[] = chain) {
    return runChain(JSON.stringify(entries), extra);
  }
  function runChain(payload: string, extra: string[] = []) {
    const opts = parseCodexArgs(
      ["--chain", payload, "--prompt", "fixture", "--result", result, ...extra],
      root,
    );
    return runCodex(opts);
  }
  function spawned() {
    publishCodexLaunch(launch.mock.calls.at(-1)![6]!.env);
  }
  return {
    launch,
    accounts,
    run,
    runChain,
    spawned,
    last,
    pool,
    result: () => JSON.parse(fs.readFileSync(result, "utf8")) as Record<string, unknown>,
  };
}

it.each([
  { name: "a usage limit", error: { message: "You have hit your usage limit." } },
  { name: "an unsupported model", error: { code: "model_not_found" } },
])("runs the next account with its own argv and result after $name", async ({ error }) => {
  const f = fixture();
  f.launch.mockImplementation((_cmd, _args, _options, _threads, _attach, _quiet, io) => {
    f.spawned();
    if (path.basename(io!.env.CODEX_HOME!) === "personal") {
      io!.stdout(Buffer.from(JSON.stringify({ type: "turn.failed", error })));
      return Promise.resolve({ code: 1 });
    }
    expect(f.result()).toMatchObject({ account: "worker", model: "codex:work-model" });
    return Promise.resolve({ code: 0 });
  });
  expect(await f.run()).toBe(0);
  expect(
    f.launch.mock.calls.map(([, argv, , , , , io]) => [
      path.basename(io!.env.CODEX_HOME!),
      argv[argv.indexOf("-m") + 1],
      argv.find(arg => arg.startsWith("model_reasoning_effort=")),
    ]),
  ).toEqual([
    ["personal", "personal-model", 'model_reasoning_effort="high"'],
    ["worker", "work-model", 'model_reasoning_effort="medium"'],
  ]);
  expect(f.result()).toMatchObject({
    account: "worker",
    model: "codex:work-model",
    effort: "medium",
    exit: 0,
  });
});

it("passes the service tier to Codex and reports it in usage and the result", async () => {
  const f = fixture();
  f.launch.mockImplementation(() => {
    f.spawned();
    return Promise.resolve({ code: 0 });
  });
  fs.mkdirSync(f.accounts.personal);
  fs.writeFileSync(
    path.join(f.accounts.personal, "models_cache.json"),
    JSON.stringify({
      models: [{ slug: "personal-model", service_tiers: [{ id: "priority" }] }],
    }),
  );
  const stderr = vi.spyOn(process.stderr, "write");
  expect(await f.run([], [{ ...chain[0], service_tier: "priority" }])).toBe(0);
  const argv = f.launch.mock.calls[0][1];
  expect(argv[argv.indexOf('service_tier="priority"') - 1]).toBe("-c");
  expect(f.result().service_tier).toBe("priority");
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining("exit 0; service_tier=priority"));
  expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("warning:"));
});

it("warns when the selected account cache omits the tier and still launches", async () => {
  const f = fixture();
  f.launch.mockImplementation(() => {
    f.spawned();
    return Promise.resolve({ code: 0 });
  });
  fs.mkdirSync(f.accounts.personal);
  fs.writeFileSync(
    path.join(f.accounts.personal, "models_cache.json"),
    JSON.stringify({
      models: [
        { slug: "personal-model", service_tiers: [{ id: "another-tier" }] },
        { slug: "work-model", service_tiers: [{ id: "priority" }] },
      ],
    }),
  );
  const stderr = vi.spyOn(process.stderr, "write");
  expect(await f.run([], [{ ...chain[0], service_tier: "priority" }])).toBe(0);
  expect(f.launch.mock.calls[0][1]).toContain('service_tier="priority"');
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining(
      "personal's models_cache.json does not confirm service tier priority for model personal-model",
    ),
  );
});

it.each(["claude", "wait"] as const)(
  "preserves the explicit tiered row's launch policy when the cache omits the model (%s)",
  async mode => {
    const f = fixture(mode);
    f.launch.mockImplementation(() => {
      f.spawned();
      return Promise.resolve({ code: 0 });
    });
    fs.mkdirSync(f.accounts.personal);
    fs.writeFileSync(
      path.join(f.accounts.personal, "models_cache.json"),
      JSON.stringify({ models: [{ slug: "old-model" }] }),
    );
    const table = ModelTableObjectSchema.parse({
      stages: {
        execute: {
          "1-10": {
            account: "personal",
            model: "codex:personal-model",
            effort: "high",
            fallback: "sonnet high",
            service_tier: "priority",
          },
        },
      },
    });
    const { context } = applyModelTable(
      { difficulty: 4, executor: "codex" },
      table,
      {},
      new Set(["difficulty"]),
      undefined,
      mode,
    )!;
    const stderr = vi.spyOn(process.stderr, "write");
    const payload = context.codex_account_chain as string;
    if (mode === "wait") {
      expect(await f.runChain(payload)).toBe(77);
      expect(f.launch).not.toHaveBeenCalled();
      return;
    }

    expect(await f.runChain(payload)).toBe(0);
    expect(f.launch.mock.calls[0][1]).toContain('service_tier="priority"');
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining(
        "personal's models_cache.json does not confirm service tier priority for model personal-model",
      ),
    );
    f.launch.mockClear();
    expect(await f.run([], [{ ...chain[0], service_tier: "priority" }])).toBe(77);
    expect(f.launch).not.toHaveBeenCalled();
  },
);

const limitError = (reset?: string) =>
  Buffer.from(
    JSON.stringify({
      type: "turn.failed",
      error: { message: `You've hit your usage limit.${reset ? ` Try again at ${reset}.` : ""}` },
    }),
  );

it.each(["dated", "undated"])(
  "uses the earliest reset from this attempt and retries from the first account (%s)",
  async lastReset => {
    const f = fixture();
    f.launch.mockImplementation((_cmd, _args, _options, _threads, _attach, _quiet, io) => {
      f.spawned();
      const first = path.basename(io!.env.CODEX_HOME!) === "personal";
      io!.stdout(
        limitError(
          first
            ? "Jan 1st, 2100 1:00 AM"
            : lastReset === "dated"
              ? "Jan 2nd, 2100 1:00 AM"
              : undefined,
        ),
      );
      return Promise.resolve({ code: 1 });
    });
    const firstReset = new Date(2100, 0, 1, 1).toISOString();
    expect(await f.run()).toBe(76);
    expect(f.result()).toMatchObject({
      all_accounts_limited: true,
      limit: { resets_at: firstReset },
      limit_answers: [
        { account: "personal", resets_at: firstReset },
        {
          account: "worker",
          ...(lastReset === "dated" ? { resets_at: new Date(2100, 0, 2, 1).toISOString() } : {}),
        },
      ],
    });
    expect(fs.existsSync(path.join(f.pool, "codex"))).toBe(false);
    f.launch.mockImplementation(() => {
      f.spawned();
      return Promise.resolve({ code: 0 });
    });
    expect(await f.run()).toBe(0);
    expect(f.result()).toMatchObject({ account: "personal", limit: null });
  },
);

it.each(["wait", "claude"] as const)(
  "a live limit and an incompatible account yield the %s policy's exit",
  async mode => {
    const f = fixture(mode);
    f.launch.mockImplementation((_cmd, _args, _options, _threads, _attach, _quiet, io) => {
      f.spawned();
      io!.stdout(
        path.basename(io!.env.CODEX_HOME!) === "personal"
          ? limitError()
          : Buffer.from('{"type":"turn.failed","error":{"code":"model_not_found"}}'),
      );
      return Promise.resolve({ code: 1 });
    });
    expect(await f.run()).toBe(mode === "wait" ? 77 : 76);
    expect(f.result().limited_accounts).toEqual(mode === "wait" ? undefined : ["personal"]);
  },
);

it("reserves exit 76 for a classified limit even after an earlier limited account", async () => {
  const f = fixture("claude");
  f.launch.mockImplementation((_cmd, _args, _options, _threads, _attach, _quiet, io) => {
    f.spawned();
    if (path.basename(io!.env.CODEX_HOME!) === "personal") io!.stdout(limitError());
    return Promise.resolve({ code: 76 });
  });
  expect(await f.run()).toBe(77);
  expect(f.result().limited_accounts).toBeUndefined();
});

it.each(["wait", "claude"] as const)(
  "keeps a valid verdict after recoverable model errors in %s mode",
  async mode => {
    const f = fixture(mode);
    f.launch.mockImplementation((_cmd, _args, _options, _threads, _attach, _quiet, io) => {
      f.spawned();
      fs.writeFileSync(f.last, "VERDICT MERGE\n");
      io!.stdout(Buffer.from('{"type":"error","code":"model_not_found"}'));
      io!.stderr("model not supported on an earlier request\n");
      return Promise.resolve({ code: 0 });
    });
    expect(await f.run(["--last-message", f.last, "--expect-verdict", "review"])).toBe(0);
    expect(f.launch).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(f.last, "utf8")).toBe("VERDICT MERGE\n");
    expect(f.result().account).toBe("personal");
  },
);

it.each([false, true])(
  "credits only a launched account on lease timeout (earlier launch %s)",
  async earlier => {
    const f = fixture("claude");
    if (earlier) {
      acquire.mockImplementationOnce(grantFirst);
      f.launch.mockImplementation((_cmd, _args, _options, _threads, _attach, _quiet, io) => {
        f.spawned();
        io!.stdout(Buffer.from('{"type":"turn.failed","error":{"code":"model_not_found"}}'));
        return Promise.resolve({ code: 1 });
      });
    }
    acquire.mockReturnValue({ status: "timeout" });
    expect(await f.run(["--wait-timeout", "1"])).toBe(75);
    expect(f.result()).toMatchObject({
      account: earlier ? "personal" : null,
      model: earlier ? "codex:personal-model" : null,
      effort: earlier ? "high" : null,
    });
  },
);

it("waits exactly until the supplied reset without launching an account", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const launch = vi.mocked(runCommand).mockReset();
    const options = parseCodexArgs(["--wait-reset", "2026-01-01T00:02:00.000Z"], "/x");
    let completed = false;
    const run = runCodex(options).then(exit => {
      completed = true;
      return exit;
    });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run).toBe(0);
    expect(launch).not.toHaveBeenCalled();
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it("caps the probe's account lock and command at the reported reset", async () => {
  const f = fixture();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const reset = Date.parse("2100-01-01T00:00:02.000Z");
    vi.setSystemTime(reset - 2000);
    acquire.mockImplementationOnce((req: LeaseRequest) => {
      vi.setSystemTime(reset - 1000);
      return grantFirst(req);
    });
    f.launch.mockImplementationOnce(() => {
      f.spawned();
      vi.setSystemTime(reset);
      return Promise.resolve({ code: 124 });
    });
    expect(await f.run(["--probe-until", new Date(reset).toISOString()])).toBe(0);
    const [, options] = acquire.mock.calls[0] as [unknown, { waitTimeoutMs: number }];
    expect(options.waitTimeoutMs).toBe(2000);
    expect(f.launch.mock.calls[0][2].runTimeoutSec).toBe(1);
    expect(f.launch).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
