import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { scaledMs, spawnChild } from "./test-helpers.js";
import { vitestEntry } from "./test-posix-shell.js";

// ENG-TEST-GIT-NO-SIGN-GUARD: the user's global git config signs commits, and the gpg agent fails
// under the gate's parallel load. A test that commits in a temp fixture must not depend on it.
const ROOT = path.resolve(import.meta.dirname, "..");
// The setup file src/test-git-env.ts replaces the config in every test file alike, so one commit and
// one tag answer for all of them. Two files, so that a child on more than one worker would show it.
const FIXTURES = ["src/test-git-sign-probe-commit.test.ts", "src/test-git-sign-probe-tag.test.ts"];

describe("a test that runs git commit or git tag does not sign", () => {
  it(
    "the fixtures pass under a global git config that signs and whose gpg always fails",
    () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-nosign-"));
      try {
        const cfg = path.join(dir, "gitconfig");
        fs.writeFileSync(
          cfg,
          "[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = true\n[tag]\n\tgpgSign = true\n[gpg]\n\tprogram = /usr/bin/false\n",
        );
        // One worker: this test runs inside a gate that leased a fixed number of threads, and two
        // small files need no more. The report goes to a file, so nothing the child prints on stdout
        // can corrupt it.
        const out = path.join(dir, "report.json");
        // below the 300 s test guard, so a hung child fails with its own output
        const child = spawnChild(
          process.execPath,
          [
            vitestEntry(ROOT),
            "run",
            "--configLoader=runner",
            "--no-cache",
            "--maxWorkers=1",
            "--reporter=json",
            `--outputFile=${out}`,
            ...FIXTURES,
          ],
          {
            cwd: ROOT,
            env: {
              ...process.env,
              GIT_CONFIG_GLOBAL: cfg,
              GIT_CONFIG_NOSYSTEM: "1",
            },
            timeout: scaledMs(270_000),
          },
        );
        expect(
          fs.existsSync(out),
          `child exited ${child.status}\n${child.stdout}\n${child.stderr}`,
        ).toBe(true);
        const report = JSON.parse(fs.readFileSync(out, "utf8")) as {
          testResults: {
            name: string;
            status: string;
            message?: string;
            assertionResults: { failureMessages: string[] }[];
          }[];
        };
        const details = report.testResults
          .map(t =>
            [t.name, t.message, ...t.assertionResults.flatMap(a => a.failureMessages)].join("\n"),
          )
          .join("\n");
        expect(
          report.testResults.map(t => [path.basename(t.name), t.status]).sort(),
          details,
        ).toEqual(FIXTURES.map(f => [path.basename(f), "passed"]));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    scaledMs(300_000),
  );
});
