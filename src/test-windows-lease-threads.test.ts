// ENG-WIN-VM-LEASE-THREADS: a run of scripts/test-windows.sh loads the host (the VM's vmware-vmx burns several cores
// during a vitest run) but leases only the lock `windows-vm`, so the pool budgets it as 0 threads. The run must lease
// threads too. The script runs for real with a fake ssh (the VM) and a fake wf-run that records its argv.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { barePath } from "./test-posix-shell.js";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "test-windows.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const FAKE_SSH = `#!/bin/sh
for a; do cmd=$a; done
case $cmd in
  'echo wf-win-ok') echo wf-win-ok ;;
  '(type '*) printf '@@lock \\r\\n@@build \\r\\n@@end \\r\\n' ;;
  *'tar -xf -'*) cat >/dev/null ;;
  *) exit 0 ;;
esac
`;
const FAKE_WF_RUN = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE/wf-run.log"
while [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`;

function runScript(extra: Record<string, string> = {}, status = 0): string {
  const root = mkdtempSync(join(tmpdir(), "wf-win-threads-"));
  dirs.push(root);
  const bin = join(root, "bin");
  const tree = join(root, "wt");
  mkdirSync(bin);
  mkdirSync(tree);
  for (const [name, text] of [
    ["ssh", FAKE_SSH],
    ["fake-wf-run", FAKE_WF_RUN],
  ] as const) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(tree, "package.json"), "{}\n");
  writeFileSync(join(tree, "package-lock.json"), "{}\n");
  const env = {
    PATH: [bin, process.env.PATH ?? barePath()].join(delimiter),
    HOME: root,
    TMPDIR: root,
    FAKE: root,
    WF_RUN: join(bin, "fake-wf-run"),
    WF_WIN_HOST: "fake-host",
    ...extra,
  };
  spawnSync("git", ["init", "-q"], { cwd: tree, env });
  spawnSync("git", ["add", "."], { cwd: tree, env });
  const r = spawnSync("sh", [SCRIPT, "src/x.test.ts"], {
    cwd: tree,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(r.status, r.stderr).toBe(status);
  try {
    return readFileSync(join(root, "wf-run.log"), "utf8");
  } catch {
    return "";
  }
}

describe("scripts/test-windows.sh leases the VM's load", () => {
  it("asks the pool for threads beside the windows-vm lock", () => {
    const argv = runScript();
    expect(argv).toMatch(/--lock windows-vm\b/);
    expect(argv).toMatch(/--threads \S+/);
  });

  it("WF_WIN_THREADS sets the number of threads leased", () => {
    expect(runScript({ WF_WIN_THREADS: "5" })).toMatch(/--threads 5\b/);
  });

  it("leases 4 threads by default, the VM's measured load rounded up", () => {
    expect(runScript()).toMatch(/--threads 4 /);
  });

  it("passes a MIN-MAX range through to wf-run", () => {
    expect(runScript({ WF_WIN_THREADS: "2-4" })).toMatch(/--threads 2-4 /);
  });

  it("refuses an ask above the VM's 8 vCPUs, a malformed one and an inverted range (exit 64, no lease)", () => {
    for (const bad of ["9", "0", "x", "4-2", "2-9"]) {
      expect(runScript({ WF_WIN_THREADS: bad }, 64), bad).toBe("");
    }
  });
});
