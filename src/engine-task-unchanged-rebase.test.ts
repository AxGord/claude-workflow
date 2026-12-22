import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage, trustStoreFor } from "./test-helpers.js";

// ENG-REBASE-UNCHANGED-AUTO-MERGE: in a parent-directed (exact) review the land refuses a tip without a filed approval
// (exit 8). A land that finds master moved rebases the branch; the rebased commit carries the same patch but a new sha, so
// the approval `MERGE <old tip>` no longer matches and the run returns to parent_review (a visit) instead of landing.
// The REAL engine runs the REAL engine-task.yaml; only the leased check and the merge itself are stubs.
const root = resolve(__dirname, "..");
const WORKFLOW = join(root, ".claude/workflows/engine-task.yaml");
let seq = 0;

const git = (cwd: string, ...a: string[]) =>
  execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...a],
    { cwd, encoding: "utf8" },
  ).trim();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Def = {
  states: Record<string, { command?: string; env?: Record<string, string>; resource?: unknown }>;
};

const ten = (a: string, b: string) => `${a}\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\n${b}\n`;

async function sandbox() {
  const TASK = `T-URB-${process.pid}-${++seq}`;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rv-urb-")));
  dirs.push(base);
  const main = join(base, "main");
  const WT = join(base, ".wt", "main", TASK);
  mkdirSync(main);
  git(main, "init", "-q", "-b", "master");
  // The engine's own `git rebase` runs outside this file's -c flags: it needs an identity and no signing from the repo itself.
  git(main, "config", "user.email", "t@t");
  git(main, "config", "user.name", "t");
  git(main, "config", "commit.gpgsign", "false");
  writeFileSync(join(main, "CHANGELOG.md"), "## Unreleased\n");
  mkdirSync(join(main, "src"));
  writeFileSync(join(main, "src/y.ts"), ten("l1", "l10"));
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "base");
  mkdirSync(join(base, "batch"));
  const queue = join(base, "batch", "queue.yaml");
  writeFileSync(queue, `  - id: ${TASK}\n    kind: feature\n`);

  const stub = join(base, "check-stub.sh");
  writeFileSync(stub, `#!/bin/sh\necho "stub check green"\nexit 0\n`);
  chmodSync(stub, 0o755);

  const def = parse(readFileSync(WORKFLOW, "utf8")) as Def;
  for (const s of ["project_gate", "project_gate_rebased", "parent_edited_gate", "regate_gate"]) {
    def.states[s].env = { ...def.states[s].env, CHECK: stub };
    delete def.states[s].resource;
  }
  // The land keeps its real checks (master, clean, approval, ancestry) and stops where the merge and the build would start.
  const land = def.states.project_land.command as string;
  const cut = land.indexOf("base=$(git rev-parse HEAD)\n");
  expect(cut).toBeGreaterThan(0);
  def.states.project_land.command = `${land.slice(0, cut)}echo 'stub: would land'; exit 9\n`;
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
  writeFileSync(join(WT, "src/y.ts"), ten("l1 changed", "l10 changed"));
  writeFileSync(join(WT, "CHANGELOG.md"), "## Unreleased\n- slice\n");
  git(WT, "add", ".");
  git(WT, "commit", "-q", "-m", "the change");
  return { to, engine, storage, id, WT, main };
}

const visited = (s: { history: { to: string }[] }) => s.history.map(h => h.to);

describe("engine-task: an unchanged rebase in a parent-directed review", () => {
  async function reviewedThenMasterMoves(move: (main: string) => void) {
    const sb = await sandbox();
    const { to, WT, main } = sb;
    expect((await to("blocked")).currentStateName).toBe("blocked"); // the worker blocks at `work`: no review has run

    // The parent-directed gate asks for an approval of the exact tip.
    const regated = await to("parent_edited");
    expect(regated.currentStateName, JSON.stringify(visited(regated))).toBe("parent_review");
    const tip = git(WT, "rev-parse", "HEAD");

    move(main);
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "master moved");
    return { ...sb, regated, tip };
  }

  it("lands the rebased tip with no new parent_review visit and no exit 8", async () => {
    // Master moves in another file: the rebase is clean and the patch stays the same.
    const { engine, storage, id, WT, main, regated, tip } = await reviewedThenMasterMoves(main =>
      writeFileSync(join(main, "src/other.ts"), "export const o = 1;\n"),
    );
    const before = visited(regated).length;
    // The parent's reviewer files MERGE for the exact tip: the land finds master moved (exit 5) and rebases.
    const merged = await engine.transition(id, "filed", undefined, {
      review_text: "Looks good.\nMERGE",
      reviewed_sha: tip,
    });
    const path = visited(merged).slice(before);
    const rebased = git(WT, "rev-parse", "HEAD");
    expect(rebased, "the land's rebase must have moved the tip").not.toBe(tip);
    expect(path, JSON.stringify(path)).toContain("project_rebase");
    // The rebased commit carries the reviewed patch: the approval follows it to the new tip and the land goes on.
    expect(path, JSON.stringify(path)).not.toContain("parent_review");
    expect(storage.read(id)?.context).toMatchObject({ approved_review: `MERGE ${rebased}` });
    expect(path.filter(s => s === "project_land").length, JSON.stringify(path)).toBe(2);
    expect(merged.currentStateName, JSON.stringify(path)).not.toBe("parent_review");
    // The land's own checks (master, clean, approval, ancestry) passed and it stopped at the stub: no other early exit.
    expect(storage.read(id)?.last_action_result).toMatchObject({ exit_code: 9 });
    expect(storage.read(id)?.last_action_result?.stdout ?? "").toContain("stub: would land");

    // Master moves again before the land: the approval carried to the first rebased tip is carried on, still with no review.
    writeFileSync(join(main, "src/other2.ts"), "export const o2 = 2;\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "master moved again");
    const before2 = visited(merged).length;
    const again = await engine.transition(id, "retry");
    const path2 = visited(again).slice(before2);
    const rebased2 = git(WT, "rev-parse", "HEAD");
    expect(rebased2, "the second rebase must have moved the tip").not.toBe(rebased);
    expect(path2, JSON.stringify(path2)).toContain("project_rebase");
    expect(path2, JSON.stringify(path2)).not.toContain("parent_review");
    expect(storage.read(id)?.context).toMatchObject({ approved_review: `MERGE ${rebased2}` });
    expect(path2.filter(s => s === "project_land").length, JSON.stringify(path2)).toBe(2);
    expect(storage.read(id)?.last_action_result).toMatchObject({ exit_code: 9 });
    expect(storage.read(id)?.last_action_result?.stdout ?? "").toContain("stub: would land");
  }, 120000);

  it("sends a rebase that changed the patch to review, which opens a fresh review", async () => {
    // Master makes one of the branch's two changes itself: the rebase is clean but the rebased patch is half of the reviewed one.
    const { engine, storage, id, WT, regated, tip } = await reviewedThenMasterMoves(main =>
      writeFileSync(join(main, "src/y.ts"), ten("l1 changed", "l10")),
    );
    const before = visited(regated).length;
    const merged = await engine.transition(id, "filed", undefined, {
      review_text: "Looks good.\nMERGE",
      reviewed_sha: tip,
    });
    const path = visited(merged).slice(before);
    expect(git(WT, "rev-parse", "HEAD"), "the land's rebase must have moved the tip").not.toBe(tip);
    expect(path, JSON.stringify(path)).toContain("project_rebase");
    expect(path.filter(s => s === "project_land").length, JSON.stringify(path)).toBe(1);
    expect(merged.currentStateName, JSON.stringify(path)).toBe("parent_review");
    // parent_review_route opens a fresh review of the new tip: the old approval is cleared, not carried.
    expect(storage.read(id)?.context).toMatchObject({ approved_review: "" });
  }, 120000);
});
