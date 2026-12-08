// A Codex-run worker's `wf` MCP server must see the variables the launching environment carries (a
// project's own gate switches), as a Claude-run server does, and its tools must run without a
// prompt. `wf-codex` is the real bundle; the stand-in `codex` launches the server the way Codex
// does: the command, args, env table and `env_vars` names (copied from Codex's own environment)
// from the `-c mcp_servers.wf.*` flags on top of Codex's default whitelist (PATH, HOME), and
// records the server's approval mode.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cleanupDir } from "./test-helpers.js";

const SRC = path.dirname(fileURLToPath(import.meta.url));

const FAKE_CODEX = `#!/usr/bin/env node
const { spawnSync } = require("child_process");
require("fs").readFileSync(0, "utf8");
const cfg = {};
const a = process.argv.slice(2);
for (let i = 0; i < a.length; i++) if (a[i] === "-c") {
  const eq = a[i + 1].indexOf("=");
  cfg[a[i + 1].slice(0, eq)] = a[i + 1].slice(eq + 1);
}
const env = { PATH: process.env.PATH, HOME: process.env.HOME };
for (const m of cfg["mcp_servers.wf.env"].slice(1, -1).matchAll(/([A-Za-z0-9_]+)=("(?:[^"\\\\]|\\\\.)*")/g))
  env[m[1]] = JSON.parse(m[2]);
for (const k of JSON.parse(cfg["mcp_servers.wf.env_vars"] ?? "[]")) if (process.env[k] !== undefined) env[k] = process.env[k];
require("fs").writeFileSync(require("path").join(process.env.HOME, "approval-mode"), cfg["mcp_servers.wf.default_tools_approval_mode"] ?? "");
spawnSync(JSON.parse(cfg["mcp_servers.wf.command"]), JSON.parse(cfg["mcp_servers.wf.args"]), { env, stdio: "ignore" });
console.log(JSON.stringify({ type: "turn.completed", usage: {} }));
`;

/** The stand-in server (ESM, the plugin dir is type=module): records the env it was launched with. */
const STUB_SERVER = `import fs from "node:fs"; import path from "node:path"; import { fileURLToPath } from "node:url";
fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "server-env.json"), JSON.stringify(process.env));
`;

describe("Codex-run worker's wf server env", () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-env-")));
  const plugin = path.join(scratch, "plugin");
  const repo = path.join(scratch, "repo");
  const home = path.join(scratch, "codex-home");
  beforeAll(async () => {
    for (const d of [path.join(repo, ".git"), path.join(repo, ".claude", "workflows"), home])
      fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".claude", "workflows", "settings.json"),
      JSON.stringify({ codex: { accounts: { w1: home } } }),
    );
    fs.writeFileSync(path.join(scratch, "codex"), FAKE_CODEX, { mode: 0o755 });
    fs.mkdirSync(path.join(plugin, "build"), { recursive: true });
    fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
    fs.writeFileSync(path.join(plugin, "build", "index.js"), STUB_SERVER);
    fs.symlinkSync(path.join(SRC, "../node_modules"), path.join(plugin, "node_modules"), "dir");
    for (const entry of ["codex-cli", "codex-supervisor", "wf-run"])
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

  async function launch(): Promise<void> {
    const pool = fs.mkdtempSync(path.join(scratch, "pool-"));
    const code = await new Promise<number | null>(resolve => {
      const child = spawn(
        process.execPath,
        [
          path.join(plugin, "build", "codex-cli.js"),
          "--account",
          "w1",
          "--model",
          "codex:m1",
          "--effort",
          "high",
          "--prompt",
          "brief",
          "--cwd",
          repo,
        ],
        {
          cwd: repo,
          env: {
            PATH: process.env.PATH,
            HOME: scratch,
            WF_POOL_DIR: pool,
            WF_CODEX_BIN: path.join(scratch, "codex"),
            WF_OWNER_PID: "4242",
            WF_THREADS: "4",
            WF_AGENT_TYPE: "worker",
            ANYPARSE_HXFORMAT_FORK: "/some/fork",
          },
          stdio: "ignore",
        },
      );
      child.on("close", resolve);
    });
    expect(code).toBe(0);
  }

  it("a project's own variable in the launching env reaches the wf server, the engine's per-agent keys do not", async () => {
    await launch();
    const seen = JSON.parse(
      fs.readFileSync(path.join(plugin, "build", "server-env.json"), "utf8"),
    ) as Record<string, string>;
    expect(seen.WF_OWNER_PID).toBe("4242");
    expect(seen.WF_THREADS).toBeUndefined();
    expect(seen.WF_AGENT_TYPE).toBeUndefined();
    expect(seen.ANYPARSE_HXFORMAT_FORK).toBe("/some/fork");
  });

  it("the wf server's tools run without an approval prompt (approval_policy never would refuse one)", async () => {
    await launch();
    expect(fs.readFileSync(path.join(scratch, "approval-mode"), "utf8")).toBe('"approve"');
  });
});
