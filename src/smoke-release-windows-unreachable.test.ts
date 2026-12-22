import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// ENG-VM-UNREACHABLE-TEST-TIMEOUT-UNDER-LOAD: with the VM down, scripts/smoke-release-windows.sh answers exit 69 only
// AFTER it has compiled the whole release tree (release-tree.sh runs tsc and the skills history), so the verdict costs
// a build and the 'an unreachable VM is exit 69' test takes as long as a build takes on a loaded host. An unreachable
// VM must be answered before any local build work: this test counts the `node` runs (tsc, skills-history) the script
// makes on the way to its exit 69.
const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "smoke-release-windows.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const FAKE_SSH = `#!/bin/sh
echo "ssh: connect to host fake port 22: Connection refused" >&2
exit 255
`;

// A `node` that records its call and does nothing: whatever the script builds with node is counted, not run.
const FAKE_NODE = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE/node.log"
exit 0
`;

describe.skipIf(process.platform === "win32")(
  "scripts/smoke-release-windows.sh with the VM down",
  () => {
    const runDown = (...args: string[]) => {
      const fake = mkdtempSync(join(tmpdir(), "wf-smoke-win-down-"));
      dirs.push(fake);
      const bin = join(fake, "bin");
      mkdirSync(bin);
      mkdirSync(join(fake, "tmp"));
      for (const [name, body] of [
        ["ssh", FAKE_SSH],
        ["node", FAKE_NODE],
      ] as const) {
        writeFileSync(join(bin, name), body);
        chmodSync(join(bin, name), 0o755);
      }
      const r = spawnSync("sh", [SCRIPT, ...args], {
        env: {
          PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          TMPDIR: join(fake, "tmp"),
          FAKE: fake,
          WF_WIN_SSH: join(bin, "ssh"),
          WF_WIN_LOCKED: "1",
        },
        encoding: "utf8",
        timeout: 100_000,
      });
      const nodeRuns = existsSync(join(fake, "node.log"))
        ? readFileSync(join(fake, "node.log"), "utf8")
        : "";
      return { r, nodeRuns };
    };

    it("answers exit 69 before it runs any local build step", () => {
      const { r, nodeRuns } = runDown();
      expect(nodeRuns, "node runs before the unreachable verdict").toBe("");
      expect(r.status, r.stderr).toBe(69);
      expect(r.stderr).toContain("Windows VM unreachable");
    }, 120_000);

    it("a bad revision stays exit 64 whether or not the VM is up", () => {
      const { r, nodeRuns } = runDown("--rev", "no-such-revision-wf");
      expect(r.status, r.stderr).toBe(64);
      expect(r.stderr).toContain("is not a commit");
      expect(nodeRuns).toBe("");
    }, 120_000);
  },
);
