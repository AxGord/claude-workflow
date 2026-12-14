import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("waits five hours before probing accounts with credits depleted and no reset", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-no-reset-"));
  try {
    const workflow = parse(fs.readFileSync(".claude/workflows/engine-task.yaml", "utf8")) as {
      states: { codex_wait: { command: string } };
    };
    const wt = path.join(root, "wt");
    fs.mkdirSync(wt);
    fs.mkdirSync(`${wt}-logs`);
    fs.mkdirSync(path.join(root, "scripts"));
    fs.copyFileSync("scripts/codex-wait-plan.mjs", path.join(root, "scripts/codex-wait-plan.mjs"));
    fs.writeFileSync(
      path.join(root, "scripts", "wf-codex"),
      `#!/bin/sh
if [ "$1" = --wait-reset ]; then echo "wait $2" >&2; exit 0; fi
echo 'probe succeeded' >&2
exit 0
`,
      { mode: 0o755 },
    );
    const before = Date.now();
    const result = spawnSync("sh", ["-c", workflow.states.codex_wait.command], {
      cwd: wt,
      encoding: "utf8",
      timeout: 5000,
      env: {
        ...process.env,
        WF_PLUGIN_ROOT: root,
        WT: wt,
        RUNS: path.join(root, "runs"),
        RESET: "",
        CHAIN: "w1,w2",
        LIMIT_WAIT:
          "codex limit wait: execute — w1 reset not reported: workspace_member_credits_depleted, w2 reset not reported: workspace_member_credits_depleted",
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const wait = result.stderr.match(/wait (\S+)/)?.[1];
    expect(wait, result.stderr).toBeDefined();
    const delay = Date.parse(wait!) - before;
    console.log(
      `first probe scheduled after ${(delay / 3600000).toFixed(2)} hours; ${result.stderr.trim()}`,
    );
    expect(delay).toBeGreaterThanOrEqual(5 * 3600000);
    expect(delay).toBeLessThan(5 * 3600000 + 5000);
    const notice = result.stdout.match(/next probe or retry (\S+)/)?.[1];
    expect(notice).toBeDefined();
    expect(Math.abs(Date.parse(notice!) - Date.parse(wait!))).toBeLessThan(1000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([".claude/workflows/engine-task.yaml", "templates/batch-task.yaml"])(
  "retains the weekly reset after a five-hour reset fails in %s",
  file => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-escalation-"));
    try {
      const workflow = parse(fs.readFileSync(file, "utf8")) as {
        states: { codex_wait: { command: string } };
      };
      fs.mkdirSync(path.join(root, "scripts"));
      fs.copyFileSync(
        "scripts/codex-wait-plan.mjs",
        path.join(root, "scripts/codex-wait-plan.mjs"),
      );
      fs.writeFileSync(
        path.join(root, "scripts/wf-codex"),
        '#!/bin/sh\nif [ "$1" = --wait-reset ]; then echo "wait $2" >&2; exit 0; fi\necho probe >> "$WT/probes"\n[ "$(wc -l < "$WT/probes")" -lt 3 ] && exit 76\nexit 2\n',
        { mode: 0o755 },
      );
      const five = new Date(Date.now() + 3600000).toISOString();
      const weekly = new Date(Date.now() + 7200000).toISOString();
      const runs = path.join(root, "runs");
      fs.writeFileSync(
        runs,
        `wf-codex: codex:model/high@w1 exit 0; 5h 82% resets ${five}; weekly 95% resets ${weekly}\n`,
      );
      const result = spawnSync("sh", ["-c", workflow.states.codex_wait.command], {
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          WF_PLUGIN_ROOT: root,
          WT: root,
          RUNS: runs,
          RESET: "",
          CHAIN: "w1",
          LIMIT_WAIT:
            "codex limit wait: execute — w1 reset not reported: workspace_member_credits_depleted",
        },
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`wait ${five}`);
      expect(result.stderr).toContain(`wait ${weekly}`);
      expect(result.stderr).toContain("billing stop suspected after weekly reset");
      expect(fs.readFileSync(path.join(root, "probes"), "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each([".claude/workflows/engine-task.yaml", "templates/batch-task.yaml"])(
  "uses stored account windows and escalates a refusal after the weekly reset in %s",
  file => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-windows-"));
    try {
      const workflow = parse(fs.readFileSync(file, "utf8")) as {
        states: { codex_wait: { command: string } };
      };
      fs.mkdirSync(path.join(root, "scripts"));
      fs.copyFileSync(
        "scripts/codex-wait-plan.mjs",
        path.join(root, "scripts/codex-wait-plan.mjs"),
      );
      fs.writeFileSync(
        path.join(root, "scripts/wf-codex"),
        '#!/bin/sh\nif [ "$1" = --wait-reset ]; then echo "wait $2" >&2; exit 0; fi\nexit 76\n',
        { mode: 0o755 },
      );
      const weekly = new Date(Date.now() + 7200000).toISOString();
      const five = new Date(Date.now() + 3600000).toISOString();
      const runs = path.join(root, "runs");
      fs.writeFileSync(
        runs,
        `wf-codex: codex:model/high@w1 exit 0; 5h 10% resets ${five}; weekly 95% resets ${weekly}\n`,
      );
      const result = spawnSync("sh", ["-c", workflow.states.codex_wait.command], {
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          WF_PLUGIN_ROOT: root,
          WT: root,
          RUNS: runs,
          RESET: "",
          CHAIN: "w1",
          LIMIT_WAIT:
            "codex limit wait: execute — w1 reset not reported: workspace_member_credits_depleted",
        },
      });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain(`wait ${weekly}`);
      expect(result.stderr).toContain("billing stop suspected after weekly reset");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it("selects the earliest relevant stored reset across accounts", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-readings-"));
  try {
    const file = path.join(root, "runs");
    const five = new Date(Date.now() + 3600000).toISOString();
    const weekly = new Date(Date.now() + 7200000).toISOString();
    fs.writeFileSync(
      file,
      `wf-codex: codex:model/high@w1 exit 0; 5h 10% resets ${five}; weekly 95% resets ${weekly}\n` +
        `wf-codex: codex:model/high@w2 exit 0; 5h 82% resets ${five}; weekly 91% resets ${weekly}\n`,
    );
    const result = spawnSync(
      process.execPath,
      [
        "scripts/codex-wait-plan.mjs",
        file,
        "codex limit wait: execute — w1 reset not reported, w2 reset not reported",
      ],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(`${five} 5h`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
