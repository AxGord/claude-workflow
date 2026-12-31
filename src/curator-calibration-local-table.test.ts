import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCuratorConfig } from "./curator.js";
import { tuningChanges } from "./curator-counts.js";
import type { LedgerEntry } from "./ledger.js";

// ENG-CURATOR-TUNING-SETTINGS-LOCAL: a model row changed in the git-ignored settings.local.yaml has no commit,
// yet the lands record the row each stage ran on, so the change in force is a tuning change too.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function git(project: string, date: string, ...a: string[]): void {
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], {
    cwd: project,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
  });
}

function commit(project: string, subject: string, date: string): void {
  git(project, date, "add", "-f", "-A", "--", ".claude/workflows/slice-pipeline.yaml");
  git(project, date, "commit", "-q", "-m", subject);
}

/** A committed workflow on opus/high,with a git-ignored local settings file that raises the row to xhigh. */
function repo(): string {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cal-local-")));
  dirs.push(project);
  const wfDir = path.join(project, ".claude", "workflows");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(
    path.join(wfDir, "slice-pipeline.yaml"),
    "name: slice-pipeline\ninitial: a\nmodel_table:\n  stages:\n    execute:\n      - { upto: 10, model: opus, effort: high }\nstates:\n  a: { type: terminal }\n",
  );
  git(project, "2026-11-01T10:00:00Z", "init", "-q");
  commit(project, "seed", "2026-11-01T10:00:00Z");
  fs.writeFileSync(
    path.join(wfDir, "settings.local.yaml"),
    "model_table:\n  slice-pipeline:\n    execute:\n      4-6: { model: opus, effort: xhigh }\n",
  );
  return project;
}

function land(project: string, day: number, effort: string): LedgerEntry {
  const at = `2026-11-${day}T12:00:00Z`;
  const none = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  return {
    session_id: `s${day}`,
    parent_session_id: null,
    root_session_id: `s${day}`,
    workflow: "slice-pipeline",
    outcome: "completed",
    started_at: at,
    ended_at: at,
    transitions: 1,
    exec_ms_total: 0,
    wait_ms_total: 0,
    execs: [],
    task: `T${day}`,
    project,
    difficulty: 5,
    claim_difficulty: 5,
    visits: { review: 1 },
    stages: { execute: { model: "opus", effort } },
    spend: {
      agents: 1,
      usd: 2,
      by_agent: [{ agent: "a1", state: "execute_spawn", stage: "execute", usd: 2, ...none }],
      ...none,
    },
  };
}

function changesOf(project: string, lands: LedgerEntry[]): ReturnType<typeof tuningChanges> {
  const config = parseCuratorConfig(
    "jobs:\n  calibration: {}\n",
    `${project}/.claude/curator.yaml`,
    project,
  );
  return tuningChanges(config.jobs[0], project, lands);
}

const BEFORE = [11, 12, 13, 14, 15, 16];
const AFTER = [21, 22, 23, 24, 25, 26];

describe("curator calibration sees a model-row change that no commit explains", () => {
  it("lasting lands on a new row are a tuning change with from / to and n on both sides", () => {
    const project = repo();
    const changes = changesOf(project, [
      ...BEFORE.map(d => land(project, d, "high")),
      ...AFTER.map(d => land(project, d, "xhigh")),
    ]);
    expect(changes).toHaveLength(1);
    expect(changes[0].commit).toBeNull();
    expect(changes[0].at).toBe("2026-11-21T12:00:00.000Z");
    expect(changes[0].subject).toContain("no commit");
    const [stage] = changes[0].stages;
    expect(stage.stage).toBe("execute");
    expect(stage.band).toBe("4-6");
    expect(stage.rows.map(r => [r.from, r.to])).toEqual([["opus/high", "opus/xhigh"]]);
    expect(stage.cells.map(c => [c.before.n, c.after.n])).toEqual([[6, 6]]);
  });

  it("strays on another row and escalated lands are no change", () => {
    const project = repo();
    const stray = [
      ...BEFORE.map(d => land(project, d, "high")),
      land(project, 17, "xhigh"),
      ...AFTER.map(d => land(project, d, "high")),
    ];
    expect(changesOf(project, stray)).toEqual([]);
    const escalated = [
      ...BEFORE.map(d => land(project, d, "high")),
      ...AFTER.map(d => ({ ...land(project, d, "xhigh"), escalations: 1 })),
    ];
    expect(changesOf(project, escalated)).toEqual([]);
  });

  it("reviews on a variant row of the table are no change", () => {
    const project = repo();
    const file = path.join(project, ".claude", "workflows", "slice-pipeline.yaml");
    fs.writeFileSync(
      file,
      fs
        .readFileSync(file, "utf8")
        .replace(
          "  stages:\n",
          "  review:\n    light: { model: sonnet, effort: medium }\n  stages:\n",
        ),
    );
    const reviewed = (day: number, model: string, effort: string): LedgerEntry => ({
      ...land(project, day, "high"),
      stages: { review: { model, effort } },
    });
    const lands = [
      ...BEFORE.map(d => reviewed(d, "opus", "high")),
      ...AFTER.map(d => reviewed(d, "sonnet", "medium")),
    ];
    expect(changesOf(project, lands)).toEqual([]);
  });

  it("a committed change with the same rows is listed once, with its commit", () => {
    const project = repo();
    const file = path.join(project, ".claude", "workflows", "slice-pipeline.yaml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("effort: high", "effort: xhigh"));
    commit(project, "raise execute", "2026-11-18T10:00:00Z");
    const changes = changesOf(project, [
      ...BEFORE.map(d => land(project, d, "high")),
      ...AFTER.map(d => land(project, d, "xhigh")),
    ]);
    expect(changes.map(c => c.subject)).toEqual(["raise execute"]);
    expect(changes[0].commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("a later switch at one difficulty leaves the evidence of the band's other difficulties", () => {
    const project = repo();
    const file = path.join(project, ".claude", "workflows", "slice-pipeline.yaml");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("effort: high", "effort: xhigh"));
    commit(project, "raise execute", "2026-11-18T10:00:00Z");
    const at = (day: number, difficulty: number, effort: string): LedgerEntry => ({
      ...land(project, day, effort),
      difficulty,
    });
    const five = [1, 2, 3, 4, 5];
    const changes = changesOf(project, [
      ...BEFORE.map(d => at(d, 4, "high")),
      // difficulty 5 settles on xhigh, then moves to max with no commit, before difficulty 4's later lands
      ...five.map(() => at(19, 5, "xhigh")),
      ...five.map(() => at(20, 5, "max")),
      ...AFTER.map(d => at(d, 4, "xhigh")),
    ]);
    const committed = changes.find(c => c.commit !== null);
    const band = committed?.stages.find(s => s.band === "4-6");
    expect(band?.cells.map(c => [c.before.n, c.after.n])).toEqual([[6, 11]]);
  });

  it("the next commit of the band still ends an earlier commit's after side", () => {
    const project = repo();
    const file = path.join(project, ".claude", "workflows", "slice-pipeline.yaml");
    const seed = fs.readFileSync(file, "utf8");
    const raise = (upto: number, subject: string, date: string): void => {
      const rows = `      - { upto: 3, model: opus, effort: high }\n      - { upto: ${upto}, model: opus, effort: xhigh }\n`;
      fs.writeFileSync(file, seed.replace("      - { upto: 10", `${rows}      - { upto: 10`));
      commit(project, subject, date);
    };
    raise(4, "raise 4", "2026-11-17T10:00:00Z");
    // the second commit changes difficulty 5 only: 4 is already on xhigh
    raise(5, "raise 5", "2026-11-18T10:00:00Z");
    const changes = changesOf(
      project,
      [...BEFORE, ...AFTER].map(d => ({
        ...land(project, d, d < 20 ? "high" : "xhigh"),
        difficulty: 4,
      })),
    );
    const first = changes.find(c => c.subject === "raise 4");
    const band = first?.stages.find(s => s.band === "4-6");
    expect(band?.cells.map(c => [c.before.n, c.after.n])).toEqual([[6, 0]]);
  });
});
