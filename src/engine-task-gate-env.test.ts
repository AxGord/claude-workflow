import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { Executor } from "./executor.js";
import { Pool } from "./pool.js";
import { cleanupDir } from "./test-helpers.js";
import { shellForm } from "./test-posix-shell.js";
import type { StateDefinition } from "./types.js";

const workflow = parse(
  readFileSync(resolve(__dirname, "../.claude/workflows/engine-task.yaml"), "utf8"),
) as { states: Record<string, StateDefinition> };

// Every state that runs the gate's check script.
const gates = Object.entries(workflow.states)
  .filter(([, state]) => state.type === "exec" && state.command?.includes('"$CHECK"'))
  .map(([name]) => name);

// What a gate state exports for its own routing; none of it may reach the check.
const routing = ["EXACT", "PARENT_EXACT", "TEXT", "REVIEWED", "QUEUE", "TASK", "KEEP", "CHECK"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
}

describe("engine-task gate states", () => {
  it("find the gate states", () => {
    expect(gates).toContain("project_gate");
    expect(gates).toContain("project_gate_rebased");
  });

  it.each(gates)(
    "%s runs the check without the routing variables (parent_exact_review=yes)",
    async name => {
      const scratch = mkdtempSync(join(tmpdir(), "wf-gate-env-"));
      try {
        // a slice branch one commit over master, the tree clean
        const wt = join(scratch, "wt");
        mkdirSync(wt);
        git(wt, "init", "-q", "-b", "master");
        git(wt, "commit", "-q", "--allow-empty", "-m", "base");
        git(wt, "checkout", "-q", "-b", "slice");
        git(wt, "commit", "-q", "--allow-empty", "-m", "slice");
        const reviewed = git(wt, "rev-parse", "HEAD").trim();

        // the check records its own environment beside itself
        const main = join(scratch, "main");
        const scripts = join(main, "scripts");
        mkdirSync(scripts, { recursive: true });
        writeFileSync(
          join(scripts, "check-leased.sh"),
          '#!/bin/sh\nenv > "$(dirname "$0")/env.txt"\nexit 0\n',
        );
        chmodSync(join(scripts, "check-leased.sh"), 0o755);

        const executor = new Executor(new Pool(join(scratch, "pool")), join(scratch, "exec"));
        const vars = {
          context: {
            cwd: shellForm(main),
            wt: shellForm(wt),
            queue_file: shellForm(join(scratch, "queue.yaml")),
            task: "T-GATE-ENV",
            parent_exact_review: "yes",
            review_text: "FIXES: x",
            reviewed_sha: reviewed,
          },
        };
        const result = await executor.execute(workflow.states[name], vars, {
          sessionId: "s",
          rootSessionId: "s",
          cwd: wt,
          pluginRoot: scratch,
          env: { PATH: process.env.PATH ?? "", HOME: scratch },
        });
        expect(result.stdout).not.toContain("refused");
        const names = readFileSync(join(scripts, "env.txt"), "utf8")
          .split("\n")
          .map(line => line.split("=")[0]);
        expect(names.filter(key => routing.includes(key))).toEqual([]);
      } finally {
        cleanupDir(scratch);
      }
    },
  );
});
