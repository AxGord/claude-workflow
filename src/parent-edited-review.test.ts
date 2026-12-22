import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, trustStoreFor } from "./test-helpers.js";
import { formatStatus } from "./tools.js";

// ENG-PARENT-EDITED-SKIPS-REVIEW: a worker blocked at `work` (no review round ever ran), then the parent's `parent_edited`,
// went blocked -> project_gate_rebased -> project_land -> done: the code never reached a reviewer. The REAL engine runs the
// REAL engine-task.yaml; only the leased check and the land are stubs.
const root = resolve(__dirname, "..");
const WORKFLOW = join(root, ".claude/workflows/engine-task.yaml");
let seq = 0;

const git = (cwd: string, ...a: string[]) =>
  execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      ...a,
    ],
    { cwd, encoding: "utf8" },
  ).trim();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Def = {
  states: Record<string, { command?: string; env?: Record<string, string>; resource?: unknown }>;
};

/** A session of engine-task blocked at `work` with one committed branch commit, no review ever run. */
async function sandbox() {
  const TASK = `T-PEP-${process.pid}-${++seq}`;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-pep-")));
  dirs.push(base);
  const main = join(base, "main");
  const WT = join(base, ".wt", "main", TASK);
  mkdirSync(main);
  git(main, "init", "-q", "-b", "master");
  // Workflow commands run Git separately from the helper and inherit this repository config.
  git(main, "config", "commit.gpgsign", "false");
  git(main, "config", "tag.gpgsign", "false");
  writeFileSync(join(main, "CHANGELOG.md"), "## Unreleased\n");
  mkdirSync(join(main, "src"));
  writeFileSync(join(main, "src/y.ts"), "const l1 = 1;\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "base");
  mkdirSync(join(base, "batch"));
  const queue = join(base, "batch", "queue.yaml");
  writeFileSync(queue, `  - id: ${TASK}\n    kind: feature\n`);

  const counter = join(base, "runs");
  const stub = join(base, "check-stub.sh");
  writeFileSync(stub, `#!/bin/sh\necho x >> "${counter}"\necho "stub check green"\nexit 0\n`);
  chmodSync(stub, 0o755);

  const def = parse(readFileSync(WORKFLOW, "utf8")) as Def;
  for (const s of ["project_gate", "project_gate_rebased", "parent_edited_gate", "regate_gate"]) {
    def.states[s].env = { ...def.states[s].env, CHECK: stub };
    delete def.states[s].resource;
  }
  def.states.project_land.command = `echo 'stub: would land'; exit 9`;
  delete def.states.project_land.resource;
  def.states.codex_run_mode.command = "exit 1";
  const project = join(base, "project-workflows");
  mkdirSync(project);
  writeFileSync(join(project, "engine-task.yaml"), stringify(def));
  const loader = new Loader(
    join(root, "templates"),
    join(base, "global"),
    project,
    trustStoreFor(join(project, "engine-task.yaml")),
  );
  const storage = new InMemoryStorage();
  const engine = new Engine(storage, loader, new Executor());
  const first = await engine.start("engine-task", undefined, undefined, main, undefined, {
    task: TASK,
    queue_file: queue,
  });
  const id = first.sessionId;
  const to = (t: string) => engine.transition(id, t);
  await to("prepare");
  writeFileSync(join(WT, "src/y.ts"), "const l1 = 11;\n");
  writeFileSync(join(WT, "CHANGELOG.md"), "## Unreleased\n- slice\n");
  git(WT, "add", ".");
  git(WT, "commit", "-q", "-m", "the change");
  const gateRuns = () =>
    existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").length : 0;
  return { to, gateRuns, engine, storage, id, WT, queue, TASK };
}

const visited = (s: { history: { to: string }[] }) => s.history.map(h => h.to);

describe("engine-task: parent-directed gates after a block", () => {
  it("reviews a parent-edited tip after the normal review budget is exhausted and lands on approval", async () => {
    const { to, engine, id, WT } = await sandbox();
    for (let round = 0; round < 4; round++) {
      expect((await to("check")).currentStateName).toBe("review");
      const filed = await engine.transition(id, "filed", undefined, {
        review_text: "FIXES:\n1. correct the code",
        reviewed_sha: git(WT, "rev-parse", "HEAD"),
      });
      if (round < 3) {
        expect(filed.currentStateName).toBe("work");
        writeFileSync(join(WT, "src/y.ts"), `const l1 = ${20 + round};\n`);
        git(WT, "commit", "-qa", "--amend", "--no-edit");
      } else {
        expect(filed.currentStateName).toBe("blocked");
      }
    }
    writeFileSync(join(WT, "src/y.ts"), "const l1 = 42;\n");
    git(WT, "commit", "-qa", "--amend", "--no-edit");
    const s = await to("parent_edited");
    expect(visited(s)).toContain("parent_edited_gate");
    expect(s.currentStateName).toBe("parent_review");
    const approved = await engine.transition(id, "filed", undefined, {
      review_text: "Looks good.\nMERGE",
      reviewed_sha: git(WT, "rev-parse", "HEAD"),
    });
    expect(visited(approved)).toContain("project_land");
  }, 60000);

  it("a block at work, then parent_edited, goes through a review before the land", async () => {
    const { to } = await sandbox();
    await to("blocked"); // the worker blocks at `work`: no review has run
    const s = await to("parent_edited");
    const path = visited(s);
    expect(path, JSON.stringify(path)).toContain("parent_edited_unreviewed");
    expect(path, JSON.stringify(path)).not.toContain("project_gate_rebased");
    expect(path, JSON.stringify(path)).not.toContain("project_land");
    expect(s.currentStateName, JSON.stringify(path)).toBe("parent_review");
  }, 60000);

  it("parent_edited after approval of the unchanged tip goes straight to the gate and the land", async () => {
    const { to, engine, id, WT, gateRuns } = await sandbox();
    const sha = git(WT, "rev-parse", "HEAD");
    const r = await to("check"); // work -> work_check -> project_gate -> review_route -> review
    expect(r.currentStateName, JSON.stringify(visited(r))).toBe("review");
    await engine.transition(id, "filed", undefined, {
      review_text: "Looks good.\nMERGE",
      reviewed_sha: sha,
    });
    const l = await to("close"); // the land stub fails -> land_failed
    expect(l.currentStateName, JSON.stringify(visited(l))).toBe("blocked");
    const before = visited(l).length;
    const runsBefore = gateRuns();
    const s = await to("parent_edited");
    const path = visited(s).slice(before);
    expect(path, JSON.stringify(path)).toEqual(
      expect.arrayContaining(["parent_edited_check", "parent_edited_gate", "project_land"]),
    );
    expect(path, JSON.stringify(path)).not.toContain("parent_review");
    expect(gateRuns()).toBeGreaterThan(0);
    expect(gateRuns()).toBe(runsBefore + 1);
  }, 60000);

  it("parent_edited reviews a new tip after its Codex review stops without filing", async () => {
    const { to, engine, storage, id, WT } = await sandbox();
    const reviewed = git(WT, "rev-parse", "HEAD");
    expect((await to("check")).currentStateName).toBe("review");
    await engine.transition(id, "filed", undefined, {
      review_text: "Looks good.\nMERGE",
      reviewed_sha: reviewed,
    });
    expect((await to("close")).currentStateName).toBe("blocked");

    writeFileSync(join(WT, "src/y.ts"), "const l1 = 12;\n");
    git(WT, "commit", "-qa", "--amend", "--no-edit");
    const tip = git(WT, "rev-parse", "HEAD");
    expect(tip).not.toBe(reviewed);
    expect((await to("parent_edited")).currentStateName).toBe("parent_review");
    const stopped = await to("codex");
    expect(visited(stopped)).toContain("review_codex");
    expect(stopped.currentStateName).toBe("blocked");

    const next = await to("parent_edited");
    expect(next.currentStateName).toBe("parent_review");
    expect(visited(next).slice(visited(stopped).length)).not.toContain("project_land");
    expect(storage.read(id)?.context).toMatchObject({
      reviewed_sha: reviewed,
      review_text: "Looks good.\nMERGE",
      review_pending_sha: tip,
      approved_review: "",
    });
    expect((await to("codex")).currentStateName).toBe("blocked");
    for (let visit = 3; visit <= 4; visit++) {
      expect((await to("parent_edited")).currentStateName).toBe("parent_review");
      expect((await to("codex")).currentStateName).toBe("blocked");
    }
    const exhausted = await to("parent_edited");
    expect(exhausted.currentStateName).toBe("blocked");
    expect(visited(exhausted)).toContain("parent_review_exhausted");
    expect(storage.read(id)?.last_action_result?.stdout).toContain(
      "parent-directed review refused: its four review visits are exhausted",
    );
  }, 60000);

  it.each([
    { route: "parent_edited", gate: "parent_edited_gate", amend: true },
    { route: "regate", gate: "regate_gate", amend: false },
  ])(
    "$route runs another review after FIXES",
    async ({ route, gate, amend }) => {
      const { to, engine, id, WT, gateRuns } = await sandbox();
      const reviewed = git(WT, "rev-parse", "HEAD");
      const first = await to("check");
      expect(first.currentStateName, JSON.stringify(visited(first))).toBe("review");
      const filed = await engine.transition(id, "filed", undefined, {
        review_text: "FIXES:\n1. correct the code",
        reviewed_sha: reviewed,
      });
      expect(filed.currentStateName, JSON.stringify(visited(filed))).toBe("work");
      const blocked = await to("blocked");
      expect(blocked.currentStateName).toBe("blocked");
      if (amend) {
        writeFileSync(join(WT, "src/y.ts"), "const l1 = 12;\n");
        git(WT, "commit", "-qa", "--amend", "--no-edit");
        expect(git(WT, "rev-parse", "HEAD")).not.toBe(reviewed);
      } else {
        expect(git(WT, "rev-parse", "HEAD")).toBe(reviewed);
      }

      const runsBefore = gateRuns();
      const next = await to(route);
      const path = visited(next).slice(visited(blocked).length);
      expect(path, JSON.stringify(path)).toContain(gate);
      expect(path, JSON.stringify(path)).not.toContain("project_land");
      expect(next.currentStateName, JSON.stringify(path)).toBe("parent_review");
      expect(gateRuns()).toBe(runsBefore + 1);
    },
    60000,
  );
});

describe("engine-task: the short revisit of work after a filed FIXES", () => {
  it("names the review-N.md file the filed route wrote, not batch-task's /tmp default", async () => {
    const { to, engine, id, WT, queue, TASK } = await sandbox();
    expect((await to("check")).currentStateName).toBe("review");
    const filed = await engine.transition(id, "filed", undefined, {
      review_text: "FIXES:\n1. correct the code",
      reviewed_sha: git(WT, "rev-parse", "HEAD"),
    });
    expect(filed.currentStateName).toBe("work");
    expect(filed.currentState.full_on_revisit).toBeUndefined();
    const file = `${dirname(queue)}/../backups/slice-logs/${TASK}/review-1.md`;
    expect(readFileSync(file, "utf8")).toContain("correct the code");
    const reply = formatStatus(filed);
    expect(reply).toContain("Revisit #2");
    expect(reply).toContain(`SIGNAL context.review_file: ${file}`);
    expect(reply).not.toContain("/tmp/wf-batch-logs");
  }, 60000);
});
