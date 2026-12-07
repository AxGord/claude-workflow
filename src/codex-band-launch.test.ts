import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseCodexArgs, runCodex } from "./codex-cli.js";
import { recordLimit } from "./codex.js";
import { runCommand } from "./pool-command.js";
import { cleanupDir } from "./test-helpers.js";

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
    path.join(settings, "settings.json"),
    JSON.stringify({ codex: { on_failure: mode, accounts } }),
  );
  vi.stubEnv("WF_POOL_DIR", pool);
  acquire.mockReset().mockReturnValue({ status: "granted", lease: { threads: 0, release() {} } });
  const launch = vi.mocked(runCommand).mockReset();
  function run(extra: string[] = []) {
    const opts = parseCodexArgs(
      ["--chain", JSON.stringify(chain), "--prompt", "fixture", "--result", result, ...extra],
      root,
    );
    return runCodex(opts);
  }
  // Run the supervisor's actual spawn/record step with a short-lived child.
  // The host gate covers process-tree inspection and signal recovery.
  function spawned() {
    const io = launch.mock.calls.at(-1)![6]!;
    const child = spawnSync(
      "python3",
      [
        "-c",
        "import runpy, sys; sys.exit(runpy.run_path(sys.argv[1])['start'](['true']).wait())",
        fileURLToPath(new URL("../scripts/codex-supervise.py", import.meta.url)),
      ],
      { env: io.env, encoding: "utf8" },
    );
    expect(child.status, child.stderr).toBe(0);
  }
  return {
    launch,
    run,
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

it.each(["personal", "worker"])(
  "reports only limited %s when the other model is rejected",
  async limited => {
    const f = fixture("claude");
    recordLimit(f.pool, {
      account: limited,
      at: new Date().toISOString(),
      resets_at: "2100-01-01T00:00:00Z",
      reason: "limited",
    });
    f.launch.mockImplementation((_cmd, _args, _options, _threads, _attach, _quiet, io) => {
      f.spawned();
      io!.stdout(Buffer.from('{"type":"turn.failed","error":{"code":"model_not_found"}}'));
      return Promise.resolve({ code: 1 });
    });
    expect(await f.run()).toBe(76);
    expect(f.result().limited_accounts).toEqual([limited]);
  },
);

it("reserves exit 76 for a classified limit even after an earlier limited account", async () => {
  const f = fixture("claude");
  recordLimit(f.pool, {
    account: "personal",
    at: new Date().toISOString(),
    resets_at: "2100-01-01T00:00:00Z",
    reason: "limited",
  });
  f.launch.mockImplementation(() => {
    f.spawned();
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
      acquire.mockReturnValueOnce({ status: "granted", lease: { threads: 0, release() {} } });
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
