// ENG-CODEX-IMAGE-JUDGE: the `wf-codex judge` command itself, built as a plugin and run as a process against a stub
// `codex` binary (WF_CODEX_BIN) and temp account homes. The Codex supervisor needs macOS or Linux.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupDir } from "./test-helpers.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));

// The stub reads the prompt, logs its argv, and answers as FAKE_MODE says: a verdict, or a usage limit.
const STUB = `#!/usr/bin/env node
const fs = require("fs");
const input = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ home: process.env.CODEX_HOME, args, input }) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "th-" + process.pid }));
if (process.env.FAKE_MODE === "limit") {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again at 9:05 PM." } }));
  process.exit(1);
}
fs.writeFileSync(args[args.indexOf("-o") + 1], process.env.FAKE_MESSAGE);
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));
`;

describe.skipIf(process.platform === "win32")("wf-codex judge as a process", () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-judge-cli-")));
  const plugin = path.join(scratch, "plugin");
  const repo = path.join(scratch, "repo");
  const pool = path.join(scratch, "pool");
  const stub = path.join(scratch, "codex");
  const log = path.join(scratch, "stub.log");
  const png = path.join(scratch, "shot.png");
  const brief = path.join(scratch, "brief.txt");
  const out = path.join(scratch, "verdict.txt");

  beforeAll(async () => {
    for (const d of [
      path.join(repo, ".git"),
      path.join(repo, ".claude", "workflows"),
      path.join(scratch, "home1"),
      path.join(scratch, "home2"),
      plugin,
    ])
      fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".claude", "workflows", "settings.yaml"),
      JSON.stringify({
        codex: {
          accounts: { w1: path.join(scratch, "home1"), w2: path.join(scratch, "home2") },
          default_account: ["w1", "w2"],
        },
      }),
    );
    fs.writeFileSync(stub, STUB, { mode: 0o755 });
    fs.writeFileSync(png, "not really a png");
    fs.writeFileSync(brief, "The page shows a red button.\n");
    fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
    fs.symlinkSync(path.join(SRC, "../node_modules"), path.join(plugin, "node_modules"), "dir");
    for (const entry of ["codex-cli", "codex-supervisor", "pool-command", "wf-run"])
      await build({
        entryPoints: [path.join(SRC, `${entry}.ts`)],
        bundle: true,
        external: ["koffi"],
        platform: "node",
        format: "esm",
        target: "node18",
        banner: {
          js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
        },
        outfile: path.join(plugin, "build", `${entry}.js`),
        logLevel: "silent",
      });
  });
  afterAll(() => cleanupDir(scratch));

  const judge = (env: Record<string, string>, extra: string[] = []) =>
    new Promise<{ code: number | null; out: string; err: string }>(resolve => {
      fs.rmSync(out, { force: true });
      fs.rmSync(log, { force: true });
      const child = spawn(
        process.execPath,
        [
          path.join(plugin, "build", "codex-cli.js"),
          "judge",
          "--images",
          png,
          "--brief",
          brief,
          "--out",
          out,
          ...extra,
        ],
        {
          cwd: repo,
          env: {
            PATH: process.env.PATH,
            HOME: scratch,
            WF_POOL_DIR: pool,
            WF_CODEX_BIN: stub,
            WF_OWNER_PID: "4242",
            FAKE_LOG: log,
            ...env,
          },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
      child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
      child.on("close", code => resolve({ code, out: stdout, err: stderr }));
    });
  const launches = (): { home: string; args: string[]; input: string }[] =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map(l => JSON.parse(l) as { home: string; args: string[]; input: string })
      : [];

  it("passes the image to the stub, writes its verdict and exits 0", async () => {
    const r = await judge({ FAKE_MESSAGE: "MISMATCH\nThe button is blue.\n" });
    expect(r.code, r.err).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toBe("MISMATCH\nThe button is blue.\n");
    const [launch] = launches();
    expect(launch.args[launch.args.indexOf("--image") + 1]).toBe(png);
    expect(launch.args.at(-1)).toBe("-");
    expect(launch.input).toContain("The page shows a red button.");
    expect(launch.home).toBe(path.join(scratch, "home1"));
  });

  it("writes SKIPPED and exits 0 when every account is at its usage limit, trying each once", async () => {
    const r = await judge({ FAKE_MODE: "limit" });
    expect(r.code, r.err).toBe(0);
    expect(fs.readFileSync(out, "utf8")).toMatch(
      /^SKIPPED: every Codex account is at its usage limit/,
    );
    expect(launches().map(l => l.home)).toEqual([
      path.join(scratch, "home1"),
      path.join(scratch, "home2"),
    ]);
  });

  it("exits 2 with the usage for a call that lacks --out", async () => {
    const r = await new Promise<{ code: number | null; err: string }>(resolve => {
      const child = spawn(
        process.execPath,
        [path.join(plugin, "build", "codex-cli.js"), "judge", "--images", png, "--brief", brief],
        { cwd: repo, env: { PATH: process.env.PATH, HOME: scratch } },
      );
      let err = "";
      child.stderr.on("data", (b: Buffer) => (err += b.toString()));
      child.on("close", code => resolve({ code, err }));
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain("judge requires --out");
  });
});
