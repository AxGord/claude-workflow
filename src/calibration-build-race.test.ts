import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const cli = path.join(ROOT, "build", "queue-cli.js");

function stamps(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of fs.readdirSync(path.join(ROOT, "build"))) {
    if (f.endsWith(".js")) out[f] = fs.statSync(path.join(ROOT, "build", f)).mtimeMs;
  }
  return out;
}

// Runs one wf-queue --gate the way human-wait.test.ts does; returns what it printed.
function gate(queue: string): Promise<string> {
  return new Promise(resolve => {
    execFile(process.execPath, [cli, queue, "--gate", "G"], { encoding: "utf8" }, (_e, stdout) =>
      resolve(stdout),
    );
  });
}

describe("the calibration bin test leaves the repo's build/ alone", () => {
  it.skipIf(!fs.existsSync(cli))(
    "a build/*.js spawned while calibration.test.ts runs always prints its output",
    async () => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), "cal-race-"));
      try {
        const queue = path.join(d, "q.yaml");
        fs.writeFileSync(
          queue,
          "batch_size: 1\ntasks:\n  - id: G\n    status: running\n    human_gate: look\n    text: x\n",
        );
        expect(await gate(queue)).toContain("human_gate: look due");
        const before = stamps();

        let done = false;
        const bad: string[] = [];
        const poller = async () => {
          while (!done) {
            const out = await gate(queue);
            if (!out.includes("human_gate: look due")) bad.push(out);
          }
        };
        const pollers = [poller(), poller(), poller()];
        // the same file vitest runs in the suite, in a child so this test only watches
        for (let i = 0; i < 4; i++) {
          await new Promise<void>(resolve => {
            const p = spawn(
              process.execPath,
              [
                "node_modules/vitest/vitest.mjs",
                "run",
                "src/calibration.test.ts",
                "-t",
                "runs through a symlink",
              ],
              { cwd: ROOT, stdio: "ignore" },
            );
            p.on("close", () => resolve());
          });
        }
        done = true;
        await Promise.all(pollers);

        const after = stamps();
        const rewritten = Object.keys(before).filter(f => after[f] !== before[f]);
        expect({ rewritten, emptyOrBroken: bad.length }).toEqual({
          rewritten: [],
          emptyOrBroken: 0,
        });
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    },
    120_000,
  );
});

describe("no test compiles into the repo's build/", () => {
  it("every test that runs the compiler names its own --outDir (or only type-checks)", () => {
    const src = import.meta.dirname;
    const offenders = fs
      .readdirSync(src)
      .filter(f => f.endsWith(".ts") && f !== "calibration-build-race.test.ts")
      .filter(f => {
        const text = fs.readFileSync(path.join(src, f), "utf8");
        return (
          /typescript7\/bin\/tsc/.test(text) &&
          !/--outDir|--noEmit/.test(text) &&
          f !== "typescript7-toolchain.test.ts"
        );
      });
    expect(offenders).toEqual([]);
  });
});
