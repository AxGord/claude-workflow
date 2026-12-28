// ENG-RELEASE-TEST-RED-ON-NODE-24: runs the preflight tests of release-workflow.test.ts under node 24, whatever
// node runs this file: a child of theirs that loses the fake npm or gh shows on 24 only.
import { spawnSync } from "node:child_process";
import { delimiter, dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scaledMs, spawnChild } from "./test-helpers.js";
import { vitestEntry } from "./test-posix-shell.js";

const root = resolve(__dirname, "..");

/** The node that runs this suite when it is 24 or newer, else the one `npx` fetches; "" when it cannot. */
function node24(): string {
  if (Number(process.versions.node.split(".")[0]) >= 24) return process.execPath;
  // Through a shell: the test is POSIX only, and `npx` is a shim no Windows spawn starts.
  const found = spawnSync("sh", ["-c", "npx -y node@24 -e 'console.log(process.execPath)'"], {
    encoding: "utf8",
    timeout: scaledMs(180_000),
  });
  return found.status === 0 ? found.stdout.trim() : "";
}

describe.skipIf(process.platform === "win32")("release-workflow.test.ts on node 24", () => {
  it(
    "keeps its fake npm in front of every step after its first test",
    ctx => {
      const node = node24();
      ctx.skip(node === "", "no node 24: npx could not fetch it");
      const r = spawnChild(
        node,
        [
          vitestEntry(root),
          ...["run", "src/release-workflow.test.ts", "-t", "release.mjs preflight"],
          ...["--configLoader", "runner", "--no-cache", "--maxWorkers=1"],
        ],
        {
          cwd: root,
          // A real gh, should the fakes be passed over, has no login to act with.
          env: {
            ...process.env,
            PATH: `${dirname(node)}${delimiter}${process.env["PATH"] ?? ""}`,
            GH_TOKEN: "invalid",
            NO_COLOR: "1",
          },
          timeout: scaledMs(240_000),
        },
      );
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    },
    scaledMs(480_000),
  );
});
