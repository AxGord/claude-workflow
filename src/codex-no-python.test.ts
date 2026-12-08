import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

it("wf-codex launches Codex on a Node installation without Python", async () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-no-python-")));
  try {
    const bin = path.join(scratch, "bin");
    const scripts = path.join(scratch, "scripts");
    const home = path.join(scratch, "account");
    const workflows = path.join(scratch, ".claude", "workflows");
    for (const dir of [bin, scripts, home, workflows, path.join(scratch, ".git")]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
    for (const utility of ["/bin/sh", "/bin/ps", "/usr/bin/dirname", "/usr/bin/git"]) {
      fs.symlinkSync(utility, path.join(bin, path.basename(utility)));
    }
    const codex = path.join(bin, "codex");
    fs.writeFileSync(
      codex,
      `#!/bin/sh
echo launched > "$CODEX_HOME/launched"
echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}'
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(workflows, "settings.json"),
      JSON.stringify({
        codex: { accounts: { fixture: home } },
      }),
    );
    fs.writeFileSync(path.join(scratch, "package.json"), '{"type":"module"}');
    const launcher = path.join(scripts, "wf-codex");
    fs.copyFileSync(path.join(root, "scripts", "wf-codex"), launcher);
    fs.symlinkSync(path.join(root, "node_modules"), path.join(scratch, "node_modules"), "dir");
    await build({
      entryPoints: ["codex-cli", "codex-supervisor"].map(entry =>
        path.join(root, "src", entry + ".ts"),
      ),
      external: ["koffi"],
      bundle: true,
      platform: "node",
      format: "esm",
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      outdir: path.join(scratch, "build"),
    });

    const result = spawnSync(
      launcher,
      ["--account", "fixture", "--model", "codex:m1", "--effort", "high", "--prompt", "brief"],
      {
        cwd: scratch,
        env: {
          PATH: bin,
          HOME: scratch,
          WF_POOL_DIR: path.join(scratch, "pool"),
          WF_OWNER_PID: String(process.pid),
        },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(fs.existsSync(path.join(home, "launched")), result.stderr).toBe(true);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
