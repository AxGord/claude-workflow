import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// ENG-WIN-RELEASE: scripts/smoke-release-windows.sh runs the fresh-install smoke on the Windows VM from a LOCAL release
// tree. The VM is the user's, so the pieces that need none run for real here: the tree it assembles and ships (a fake
// `ssh` keeps what the script uploads), the order of the remote commands, the verdict it draws from the driver's STEP
// lines, the unreachable exit, and that it never pushes. A real run on the VM proves what cmd, tar and node there
// accept.
const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "smoke-release-windows.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The VM's side, by the shape of the command: the probe, the upload (an archive on stdin), the dependency install,
// the project's `git init`, and the driver's run, whose output is scripted by FAKE_STEPS.
const FAKE_SSH = `#!/bin/sh
for a; do cmd=$a; done
printf '%s\\n' "$cmd" >> "$FAKE/ssh.log"
if [ -f "$FAKE/down" ]; then echo "ssh: connect to host fake port 22: Connection refused" >&2; exit 255; fi
case $cmd in
  'echo wf-win-ok') echo wf-win-ok ;;
  *'tar -xf -'*) cat > "$FAKE/upload.tgz" ;;
  *'npm ci'*) echo "added 1 package" ;;
  *'smoke-fresh-mcp.mjs release'*) printf '%b' "$FAKE_STEPS" ;;
esac
exit 0
`;

function fixture(): { fake: string; env: NodeJS.ProcessEnv } {
  const fake = mkdtempSync(join(tmpdir(), "wf-smoke-win-"));
  dirs.push(fake);
  const ssh = join(fake, "ssh");
  writeFileSync(ssh, FAKE_SSH);
  chmodSync(ssh, 0o755);
  mkdirSync(join(fake, "tmp"));
  return {
    fake,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      TMPDIR: join(fake, "tmp"),
      FAKE: fake,
      WF_WIN_SSH: ssh,
      WF_WIN_LOCKED: "1",
      // the record of a fake run must never reach the checkout's own, which the release shows the user
      WF_SMOKE_RECORD_DIR: join(fake, "records"),
    },
  };
}

// It waits on a release-tree build, which a loaded host slows several-fold.
const RELEASE_BUILD_MS = 360_000;

const run = (env: NodeJS.ProcessEnv, ...args: string[]) =>
  spawnSync("sh", [SCRIPT, ...args], {
    env,
    encoding: "utf8",
    timeout: RELEASE_BUILD_MS - 60_000,
  });

describe.skipIf(process.platform === "win32")("scripts/smoke-release-windows.sh", () => {
  it("is an executable script that documents itself and refuses a bad argument", () => {
    const { env } = fixture();
    expect(run(env, "--help").stdout).toContain("Usage: scripts/smoke-release-windows.sh");
    expect(run(env, "--bogus").status).toBe(64);
    expect(run(env, "--rev").status).toBe(64);
  });

  it("an unreachable VM is exit 69, not a pass", () => {
    const { fake, env } = fixture();
    writeFileSync(join(fake, "down"), "");
    const r = run(env);
    expect(r.status).toBe(69);
    expect(r.stderr).toContain("Windows VM unreachable");
  });

  it(
    "ships the local release tree, installs its production dependencies, runs the release driver, and exits 0 on all PASS",
    () => {
      const { fake, env } = fixture();
      const r = run({ ...env, FAKE_STEPS: "STEP mcp-connect PASS ok\\r\\n" }, "--rev", "HEAD");
      expect(r.status, r.stderr).toBe(0);
      const log = readFileSync(join(fake, "ssh.log"), "utf8").split("\n");
      const at = (needle: string) => log.findIndex(l => l.includes(needle));
      // copy, then the install as Claude Code runs it, then the driver
      expect(at("tar -xf -")).toBeGreaterThan(-1);
      expect(at("npm ci --omit=dev --ignore-scripts")).toBeGreaterThan(at("tar -xf -"));
      expect(at("smoke-fresh-mcp.mjs release")).toBeGreaterThan(at("npm ci"));
      // what it uploads is the release tree: master's files plus build/
      const listing = spawnSync("tar", ["-tzf", join(fake, "upload.tgz")], {
        encoding: "utf8",
      }).stdout;
      expect(listing).toContain("./build/index.js");
      expect(listing).toContain("./scripts/smoke-fresh-mcp.mjs");
      // every write of the run stays under the worktree directory of the VM: its own temp and npm cache, for the install and the driver
      const own = String.raw`C:\Users\build\wt\smoke-release\run`;
      for (const needle of ["npm ci", "smoke-fresh-mcp.mjs release"]) {
        const line = log[at(needle)] ?? "";
        expect(line, needle).toContain(`set "TEMP=${own}\\tmp"`);
        expect(line, needle).toContain(`set "TMP=${own}\\tmp"`);
        expect(line, needle).toContain(`set "npm_config_cache=${own}\\npm-cache"`);
      }
      expect(log[at("tar -xf -")]).toContain(`${own}\\tmp`);
      // and it runs only against the VM: nothing pushes
      expect(log.join("\n")).not.toMatch(/git push|release-push|npm publish/);
      expect(readFileSync(SCRIPT, "utf8")).not.toMatch(/^\s*git .*push|release-push\.sh/m);
    },
    RELEASE_BUILD_MS,
  );

  it(
    "passes the steps the driver printed through and exits 1 on a FAIL step, even when the driver itself exits 0",
    () => {
      const { fake, env } = fixture();
      const records = () =>
        readdirSync(join(fake, "records")).map(f => readFileSync(join(fake, "records", f), "utf8"));
      const ok = run(
        { ...env, FAKE_STEPS: "STEP mcp-connect PASS ok\\r\\nSTEP pause-resume PASS ok\\r\\n" },
        "--rev",
        "HEAD",
      );
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain("pause-resume PASS ok");
      expect(records()).toEqual([expect.stringMatching(/^PASS, 2 steps, 0 failed/u)]);
      const bad = run(
        {
          ...env,
          FAKE_STEPS:
            "STEP mcp-connect PASS ok\\r\\nSTEP trust-gate-path-forms FAIL a Write to /c/x was none\\r\\n",
        },
        "--rev",
        "HEAD",
      );
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain("trust-gate-path-forms FAIL a Write to /c/x was none");
      expect(bad.stderr).toContain("2 steps, 1 failed");
      expect(records()).toEqual([expect.stringMatching(/^FAIL, 2 steps, 1 failed/u)]);
    },
    RELEASE_BUILD_MS,
  );

  it(
    "a driver that printed no step is a failure",
    () => {
      const { env } = fixture();
      const r = run({ ...env, FAKE_STEPS: "" }, "--rev", "HEAD");
      expect(r.status).toBe(1);
    },
    RELEASE_BUILD_MS,
  );
});
