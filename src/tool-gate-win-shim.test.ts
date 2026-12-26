// An npm install on Windows puts an extensionless sh shim `apq` beside `apq.cmd` and `apq.ps1`; Windows cannot
// start the sh shim. The real hooks must still reach the program. On Windows the fixture is run as it is; elsewhere
// the hook runs with `process.platform` set to win32, the sh shim carries no exec bit (so it cannot be launched
// either) and `/bin/sh` stands in for ComSpec to run the `.cmd`.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { barePath } from "./test-posix-shell.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
const tmp = fs.mkdtempSync(path.join(windows ? os.tmpdir() : "/tmp", "wf-shim-"));
const built = path.join(tmp, "built");

type Shim = "sh" | "cmd" | "ps1";

const DENY = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "Use the language tool to read this file",
  },
};

beforeAll(async () => {
  // not bundled, as tsc emits it: the built gate imports the plugin's own hooks/hook-lib.mjs
  await build({
    entryPoints: [path.join(root, "src/tool-gate-hook.ts")],
    platform: "node",
    format: "esm",
    outdir: built,
    logLevel: "silent",
  });
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** What npm writes into its global directory for one command; `shims` picks the files. */
function npmDir(dir: string, shims: Shim[], probeStatus: number) {
  fs.mkdirSync(dir);
  const js = path.join(dir, "fake-apq.mjs");
  fs.writeFileSync(
    js,
    `if (process.argv[3] === "--probe") process.exit(${probeStatus});\n` +
      `process.stdout.write(${JSON.stringify(JSON.stringify(DENY))});\n`,
  );
  const sh = `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`;
  if (shims.includes("sh")) fs.writeFileSync(path.join(dir, "apq"), sh, { mode: 0o644 });
  if (shims.includes("cmd"))
    fs.writeFileSync(
      path.join(dir, "apq.cmd"),
      windows ? `@echo off\r\n"${process.execPath}" "%~dp0fake-apq.mjs" %*\r\n` : sh,
      { mode: 0o755 },
    );
  if (shims.includes("ps1"))
    fs.writeFileSync(path.join(dir, "apq.ps1"), `& node "$PSScriptRoot/fake-apq.mjs" $args\n`);
}

/** A project with a copy of the plugin and an npm-like directory on PATH, after `earlier` when it holds shims. */
function fixture(shims: Shim[], { probeStatus = 0, earlier = [] as Shim[] } = {}) {
  const project = fs.mkdtempSync(path.join(tmp, "project-"));
  const npm = path.join(project, "npm");
  const plugin = path.join(project, "plugin");
  fs.mkdirSync(path.join(plugin, "build"), { recursive: true });
  fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
  for (const file of [
    "hooks/tool-gate.mjs",
    "hooks/workflow-limit-statusline.mjs",
    "hooks/hook-lib.mjs",
    "scripts/language-tools.sh",
  ]) {
    fs.mkdirSync(path.dirname(path.join(plugin, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(plugin, file));
  }
  fs.copyFileSync(
    path.join(built, "tool-gate-hook.js"),
    path.join(plugin, "build/tool-gate-hook.js"),
  );
  npmDir(npm, shims, probeStatus);
  let pathVar = barePath(npm);
  if (earlier.length > 0) {
    const first = path.join(project, "earlier");
    npmDir(first, earlier, probeStatus);
    pathVar = first + path.delimiter + pathVar;
  }

  const env: NodeJS.ProcessEnv = {
    PATH: pathVar,
    PATHEXT: ".com;.exe;.bat;.cmd",
    HOME: project,
    STATE_DIR: path.join(project, "state"),
  };
  if (windows) env.ComSpec = process.env.ComSpec;
  else {
    const preload = path.join(project, "as-win32.mjs");
    fs.writeFileSync(preload, 'Object.defineProperty(process, "platform", { value: "win32" });\n');
    env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
    // Node runs a shell that is not named cmd.exe as `<comspec> -c <line>`.
    env.comspec = "/bin/sh";
  }

  const hook = (name: string, args: string[], input: string) =>
    spawnSync(process.execPath, [path.join(plugin, "hooks", name), ...args], {
      cwd: project,
      env,
      encoding: "utf8",
      input,
      timeout: 20000,
    });
  const run = () =>
    hook(
      "tool-gate.mjs",
      [],
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "cat src/A.hx" },
        cwd: project,
      }),
    );
  const statusline = (renderer: string) => hook("workflow-limit-statusline.mjs", [renderer], "{}");
  return { npm, run, statusline };
}

describe("tool read gate beside npm's Windows shims", () => {
  const relayed = { status: 0, stdout: JSON.stringify(DENY), stderr: "" };
  const seen = (r: { status: number | null; stdout: string; stderr: string }) => ({
    status: r.status,
    stdout: r.stdout.trim(),
    stderr: r.stderr,
  });

  it("relays the tool's deny when an sh shim lies beside apq.cmd and apq.ps1", () => {
    expect(seen(fixture(["sh", "cmd", "ps1"]).run())).toEqual(relayed);
  });

  it("passes an earlier PATH directory's sh shim for a later directory's apq.cmd", () => {
    expect(seen(fixture(["cmd"], { earlier: ["sh"] }).run())).toEqual(relayed);
  });

  it("warns once, with the path and the error, when the tool on PATH cannot be launched", () => {
    const f = fixture(["sh"]);
    const result = f.run();
    expect(result).toMatchObject({ status: 0, stdout: "" });
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
    expect(result.stderr).toContain(path.join(f.npm, "apq"));
    expect(result.stderr).toMatch(/ENOENT|EACCES|EINVAL|EFTYPE|UNKNOWN/);
  });

  it("stays silent when the tool runs and answers that it has no gate", () => {
    const result = fixture(["cmd"], { probeStatus: 1 }).run();
    expect(result).toMatchObject({ status: 0, stdout: "", stderr: "" });
  });

  it("starts the .cmd beside a status line renderer given as a path", () => {
    const f = fixture(["sh", "cmd"]);
    expect(seen(f.statusline(path.join(f.npm, "apq")))).toEqual(relayed);
  });

  it("takes a name that carries a PATHEXT extension as it is", () => {
    const f = fixture(["cmd"]);
    const decoy = windows ? "@echo decoy\r\n" : "#!/bin/sh\necho decoy\n";
    fs.writeFileSync(path.join(f.npm, "apq.cmd.cmd"), decoy, { mode: 0o755 });
    expect(seen(f.statusline("apq.cmd"))).toEqual(relayed);
  });
});
