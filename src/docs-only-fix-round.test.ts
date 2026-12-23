import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor, type ExecContext } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { InMemoryStorage, trustStoreFor } from "./test-helpers.js";
import type { StateDefinition } from "./types.js";

// ENG-REVIEW-DOCS-ONLY-NO-REREVIEW: a fix round answering a FIXES list of `[docs]` / `[report]` items only, whose diff
// touches only prose paths, lands on the gate with no new review; a list with any other item, or a code-touching fix, is
// reviewed. A list of only `[report]` items needs no amended commit, once the worker's report is rewritten.
const root = path.join(import.meta.dirname, "..");
const scratch: string[] = [];
let seq = 0;

afterEach(() => {
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function write(dir: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

const DOCS_ONLY =
  "FIXES:\n1. [docs] name the flag in README.md\n2. [docs] fix the CHANGELOG line,\n   its task id is missing";
const WITH_TEST =
  "FIXES:\n1. [docs] name the flag in README.md\n2. the pin passes without the code";
const REPORT_ONLY = "FIXES:\n1. [report] the report names the wrong test count";

// The same +/- lines either way: the reviewed change edits the first of two equal lines, a "fix" moves it to the second.
const TWIN_BASE = "same\nkeep\nsame\n";
const TWIN_REVIEWED = "new\nkeep\nsame\n";
const TWIN_MOVED = "same\nkeep\nnew\n";

/** A report rewritten after the review: mtime ahead, so a one-second timestamp cannot tie the two. */
function rewriteReport(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "corrected\n");
  const later = new Date(Date.now() + 10_000);
  fs.utimesSync(file, later, later);
}

describe("scripts/fixes-docs-only.sh", () => {
  const docsOnly = (text: string): boolean =>
    spawnSync("sh", [path.join(root, "scripts", "fixes-docs-only.sh")], { input: text }).status ===
    0;

  it("accepts a list of tagged items, with its notes, lessons and verdict fields", () => {
    expect(docsOnly(DOCS_ONLY)).toBe(true);
    expect(docsOnly(`Reviewed.\nVERDICT FIXES: design=no\n\n- [docs] a\nLESSONS: {}\n`)).toBe(true);
    expect(docsOnly(`${DOCS_ONLY}\n\n## Notes (non-blocking)\n- add a test one day\n`)).toBe(true);
    expect(docsOnly(`${DOCS_ONLY}\n\n## Follow-up lines\n- harden the harness\n`)).toBe(true);
  });

  it.each([
    ["an untagged item", WITH_TEST],
    ["an untagged sub-item", "FIXES:\n1. [docs] a\n   - and pin it\n"],
    ["an item on the FIXES line", "FIXES: [docs] a\n1. [docs] b\n"],
    ["text after the list", "FIXES:\n1. [docs] a\nAlso add a test.\n"],
    ["a second list", "FIXES:\n1. [docs] a\nFIXES:\n2. [docs] b\n"],
    ["a MERGE under the list", "FIXES:\n1. [docs] a\n\nMERGE\n"],
    ["no list", "1. [docs] a\nVERDICT FIXES the pin design=no\n"],
    ["an empty list", "Reviewed.\nFIXES:\n"],
    ["a MERGE", "Reviewed.\nMERGE\n"],
    ["a report item with no report file to check", REPORT_ONLY],
  ])("refuses %s", (_name, text) => {
    expect(docsOnly(text)).toBe(false);
  });

  it("counts a report item only once the report is newer than the filed review", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-docs-kind-"));
    scratch.push(dir);
    const report = path.join(dir, "report.md");
    const review = path.join(dir, "review.md");
    fs.writeFileSync(review, "x\n");
    const kind = (text: string): string =>
      spawnSync("sh", [path.join(root, "scripts", "fixes-docs-only.sh"), report, review], {
        input: text,
        encoding: "utf8",
      }).stdout.trim();
    expect(kind(REPORT_ONLY)).toBe("");
    fs.writeFileSync(report, "old\n");
    fs.utimesSync(report, new Date(0), new Date(0));
    expect(kind(REPORT_ONLY)).toBe("");
    rewriteReport(report);
    expect(kind(REPORT_ONLY)).toBe("report");
    expect(kind(`${DOCS_ONLY}\n3. [report] and the count\n`)).toBe("mixed");
    expect(kind(DOCS_ONLY)).toBe("docs");
  });
});

// The REAL engine-task.yaml over a sandbox repo; the gate and the merge are stubs that keep their routes.
async function engineTask(queueExtra = "") {
  const task = `T-DOCS-${process.pid}-${++seq}`;
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-docs-only-")));
  scratch.push(base);
  const main = path.join(base, "main");
  const wt = path.join(base, ".wt", "main", task);
  fs.mkdirSync(main);
  git(main, "init", "-qb", "master");
  write(main, "CHANGELOG.md", "## Unreleased\n");
  write(main, "src/y.ts", "export const y = 1;\n");
  write(main, "src/twin.ts", TWIN_BASE);
  git(main, "add", ".");
  git(main, "commit", "-qm", "base");
  const queue = path.join(base, "batch", "queue.yaml");
  write(base, "batch/queue.yaml", `  - id: ${task}\n    kind: feature\n${queueExtra}`);

  const def = parse(
    fs.readFileSync(path.join(root, ".claude/workflows/engine-task.yaml"), "utf8"),
  ) as {
    states: Record<
      string,
      { command?: string; resource?: unknown; context_set?: Record<string, string> }
    >;
  };
  def.states.project_gate.command = "echo 'gate green (stub)'";
  delete def.states.project_gate.resource;
  def.states.project_land.command = "echo 'stub: would land'; exit 9";
  delete def.states.project_land.resource;
  const project = path.join(base, "project-workflows");
  write(base, "project-workflows/engine-task.yaml", stringify(def));
  const loader = new Loader(
    path.join(root, "templates"),
    path.join(base, "global"),
    project,
    trustStoreFor(path.join(project, "engine-task.yaml")),
  );
  const engine = new Engine(new InMemoryStorage(), loader, new Executor());
  const { sessionId } = await engine.start("engine-task", undefined, undefined, main, undefined, {
    task,
    queue_file: queue,
  });
  const to = (route: string, set?: Record<string, unknown>) =>
    engine.transition(sessionId, route, undefined, set);
  expect((await to("prepare")).currentStateName).toBe("work");
  write(wt, "src/x.ts", "export const x = 1;\n");
  write(wt, "CHANGELOG.md", "## Unreleased\n- x\n");
  write(wt, "src/twin.ts", TWIN_REVIEWED);
  git(wt, "add", ".");
  git(wt, "commit", "-qm", "the change");
  expect((await to("check")).currentStateName).toBe("review");
  const review = async (text: string) => {
    const s = await to("filed", { reviewed_sha: git(wt, "rev-parse", "HEAD"), review_text: text });
    expect(s.currentStateName).toBe("work");
    return s.prompt;
  };
  const check = async () => {
    const s = await to("check");
    return { state: s.currentStateName, path: s.history.map(h => h.to) };
  };
  const fix = async (file: string, text = `${file} fixed\n`) => {
    write(wt, file, text);
    git(wt, "add", ".");
    git(wt, "commit", "-q", "--amend", "--no-edit");
    return check();
  };
  /** The worker answers with the commit untouched. */
  const reportOnlyFix = async (rewritten: boolean) => {
    if (rewritten) rewriteReport(`${wt}-logs/report.md`);
    return check();
  };
  const codexBrief = String(def.states.fix_codex.context_set?.codex_brief);
  return { review, fix, reportOnlyFix, codexBrief, wt };
}

const reviews = (route: string[], state: string): number => route.filter(s => s === state).length;

describe("engine-task: a fix round of a [docs]-only FIXES list", () => {
  it("lands on the gate with no review visit when the fix touches only prose", async () => {
    const { review, fix } = await engineTask();
    await review(DOCS_ONLY);
    const after = await fix("README.md");
    expect(after.path).toContain("project_land");
    expect(after.path).not.toContain("review_verify");
    expect(reviews(after.path, "review")).toBe(1);
  }, 60_000);

  it("keeps the verify review for a list holding a test item", async () => {
    const { review, fix } = await engineTask();
    await review(WITH_TEST);
    const after = await fix("README.md");
    expect(after.state).toBe("review_verify");
    expect(after.path).not.toContain("project_land");
  }, 60_000);

  it("keeps the review when the fix touches code", async () => {
    const { review, fix } = await engineTask();
    await review(DOCS_ONLY);
    const after = await fix("src/x.ts");
    expect(after.state).toBe("review");
    expect(after.path).not.toContain("project_land");
  }, 60_000);

  it("leaves a breaking line to the parent", async () => {
    const { review, fix } = await engineTask("    breaking: true\n");
    await review(DOCS_ONLY);
    expect((await fix("docs/guide/a.md")).state).toBe("breaking_ready");
  }, 60_000);

  it("reviews a fix that moved an edit between equal lines", async () => {
    const { review, fix } = await engineTask();
    await review(DOCS_ONLY);
    const after = await fix("src/twin.ts", TWIN_MOVED);
    expect(after.state).toBe("review");
    expect(after.path).not.toContain("project_land");
  }, 60_000);

  it("tells both fix routes that a report-only round keeps the commit", async () => {
    const { review, codexBrief, wt } = await engineTask();
    const work = await review(REPORT_ONLY);
    // The Claude revisit: the worker that is messaged, and the fresh one spawned instead.
    expect(work).toContain(
      `Rewrite ${wt}-logs/report.md, amend nothing, and return DONE at the existing commit.`,
    );
    expect(work).toContain("amend nothing, and return DONE at that commit");
    // The Codex brief, after its amend instruction.
    expect(codexBrief).toContain("amend the existing slice commit. The one exception");
    expect(codexBrief).toContain(
      "do not amend; rewrite {{context.wt}}-logs/report.md and send DONE",
    );
  }, 60_000);

  it("lands a report-only fix that leaves the reviewed commit unchanged", async () => {
    const { review, reportOnlyFix } = await engineTask();
    await review(REPORT_ONLY);
    const after = await reportOnlyFix(true);
    expect(after.path).toContain("project_gate");
    expect(after.path).toContain("project_land");
    expect(reviews(after.path, "review")).toBe(1);
  }, 60_000);

  it.each([
    ["a report item whose report was not rewritten", REPORT_ONLY, false],
    ["a tracked-file item", DOCS_ONLY, true],
  ])(
    "still asks for an amended commit for %s",
    async (_name, list, rewritten) => {
      const { review, reportOnlyFix } = await engineTask();
      await review(list);
      const after = await reportOnlyFix(rewritten);
      expect(after.state).toBe("work_unready");
    },
    60_000,
  );
});

// The bundled batch-task over a sandbox repo: the real sync, fix_scope and land; only the queue CLI and Codex are stubs.
async function batchTask() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-docs-batch-")));
  const task = path.basename(dir);
  scratch.push(dir, path.join("/tmp/wf-batch-logs", task));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-qb", "main");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "commit.gpgsign", "false");
  write(repo, "src/twin.ts", TWIN_BASE);
  write(
    repo,
    ".claude/workflows/settings.local.yaml",
    JSON.stringify({
      codex: { accounts: { fixture: path.join(dir, "account") }, on_failure: "claude" },
    }),
  );
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const queue = path.join(dir, "queue", "queue.yaml");
  write(dir, "queue/queue.yaml", "batch_size: 1\n");
  for (const name of ["batch-sync.sh", "review-class.sh", "fixes-docs-only.sh"])
    write(dir, `scripts/${name}`, fs.readFileSync(path.join(root, "scripts", name), "utf8"));
  write(dir, "scripts/wf-queue", "#!/bin/sh\nexit 0\n");
  write(
    dir,
    "scripts/wf-codex",
    `#!/bin/sh
case "$1" in --failure-mode) echo claude; exit 0;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    --cwd) wt=$2;;
    --last-message) last=$2;;
    --result) result=$2;;
  esac
  shift 2
done
case "$(basename "$last")" in
  codex-fix.last.md)
    echo "parent fixed" > "$wt/README.md"
    git -C "$wt" add . && git -C "$wt" commit -q --amend --no-edit
    echo DONE > "$last";;
  *) cp "${dir}/codex-review.txt" "$last";;
esac
printf '{"account":"fixture"}\\n' > "$result"
echo 1
`,
  );
  for (const name of ["wf-queue", "wf-codex"]) fs.chmodSync(path.join(dir, "scripts", name), 0o755);
  class FixtureExecutor extends Executor {
    override execute(state: StateDefinition, vars: Record<string, unknown>, ctx?: ExecContext) {
      return super.execute(
        { ...state, resource: undefined, env: { ...state.env, WF_PLUGIN_ROOT: dir } },
        vars,
        ctx && { ...ctx, onDetached: undefined },
      );
    }
  }
  const storage = new InMemoryStorage();
  const loader = new Loader(path.join(root, "templates"), path.join(dir, "workflows"), null);
  const executor = new FixtureExecutor(new Pool(path.join(dir, "pool")), path.join(dir, "runs"));
  const engine = new Engine(storage, loader, executor);
  const { sessionId } = await engine.start("batch-task", undefined, undefined, repo, undefined, {
    task,
    queue_file: queue,
  });
  const to = (route: string, set?: Record<string, unknown>) =>
    engine.transition(sessionId, route, undefined, set);
  expect((await to("prepare")).currentStateName).toBe("work");
  const wt = String(storage.read(sessionId)!.context.wt);
  write(wt, "src/x.ts", "export const x = 1;\n");
  write(wt, "src/twin.ts", TWIN_REVIEWED);
  git(wt, "add", ".");
  git(wt, "commit", "-qm", "the change");
  expect((await to("check")).currentStateName).toBe("review");

  const reviewFile = path.join("/tmp/wf-batch-logs", task, "review.md");
  /** The Claude reviewer's file and handback, taken by the driver as `fix`. */
  const claudeFixes = async (list: string, writtenAt?: Date) => {
    write(path.dirname(reviewFile), "review.md", `# Review\n\n${list}\n\n## Notes\nnone\n`);
    if (writtenAt) fs.utimesSync(reviewFile, writtenAt, writtenAt);
    const s = await to("fix", { review_text: `VERDICT FIXES x review=${reviewFile} design=no` });
    expect(s.currentStateName).toBe("work");
  };
  const codexFixes = async (list: string) => {
    write(dir, "codex-review.txt", `Reviewed.\n${list}\n`);
    const s = await to("codex", { review_model: "codex:fixture" });
    expect(s.currentStateName).toBe("work");
  };
  const check = async () => {
    const s = await to("check");
    return { state: s.currentStateName, path: s.history.map(h => h.to) };
  };
  const fix = async (file: string, text = `${file} fixed\n`) => {
    write(wt, file, text);
    git(wt, "add", ".");
    git(wt, "commit", "-q", "--amend", "--no-edit");
    return check();
  };
  /** The worker answers with the commit untouched. */
  const reportOnlyFix = async (rewritten: boolean) => {
    if (rewritten) rewriteReport(`${wt}.log/report.md`);
    return check();
  };
  /** The worker gives up on the round and the parent sends a Codex fix of its own, which changes only README.md. */
  const parentFix = async () => {
    expect((await to("blocked")).currentStateName).toBe("blocked");
    const s = await to("parent_fix", { parent_fix_brief: "say it", model_fix: "codex:fixture" });
    return { state: s.currentStateName, path: s.history.map(h => h.to) };
  };
  const reviewedSha = (): unknown => storage.read(sessionId)!.context.reviewed_sha;
  return { claudeFixes, codexFixes, fix, reportOnlyFix, parentFix, repo, reviewedSha };
}

describe("batch-task: a fix round of a [docs]-only FIXES list", () => {
  it("lands a Claude review's prose-only fix with no second review", async () => {
    const { claudeFixes, fix, repo, reviewedSha } = await batchTask();
    const reviewed = reviewedSha();
    await claudeFixes(DOCS_ONLY);
    const after = await fix("README.md");
    expect(after.state).toBe("(completed)");
    expect(reviews(after.path, "review")).toBe(1);
    expect(git(repo, "show", "HEAD:README.md")).toBe("README.md fixed");
    // The synced tip was never reviewed, so it does not stand as the reviewed commit of a later round.
    expect(reviewedSha()).toBe(reviewed);
  }, 60_000);

  it("lands a Codex review's prose-only fix with no verification run", async () => {
    const { codexFixes, fix } = await batchTask();
    await codexFixes(DOCS_ONLY);
    const after = await fix("CHANGELOG.md");
    expect(after.state).toBe("(completed)");
    expect(reviews(after.path, "batch_codex_run")).toBe(1);
    expect(reviews(after.path, "review")).toBe(1);
  }, 60_000);

  it("reviews the fix of a list holding a test item", async () => {
    const { claudeFixes, fix } = await batchTask();
    await claudeFixes(WITH_TEST);
    const after = await fix("README.md");
    expect(after.state).toBe("review");
    expect(after.path).not.toContain("project_land");
  }, 60_000);

  it("reviews a fix that touches code", async () => {
    const { claudeFixes, fix } = await batchTask();
    await claudeFixes(DOCS_ONLY);
    const after = await fix("src/x.ts");
    expect(after.state).toBe("review");
    expect(after.path).not.toContain("project_land");
  }, 60_000);

  it("reviews a fix that moved an edit between equal lines", async () => {
    const { claudeFixes, fix } = await batchTask();
    await claudeFixes(DOCS_ONLY);
    const after = await fix("src/twin.ts", TWIN_MOVED);
    expect(after.state).toBe("review");
    expect(after.path).not.toContain("project_land");
  }, 60_000);

  it.each(["Claude", "Codex"])(
    "lands a report-only fix of a %s review that leaves the reviewed commit unchanged",
    async reviewer => {
      const { claudeFixes, codexFixes, reportOnlyFix } = await batchTask();
      await (reviewer === "Claude" ? claudeFixes : codexFixes)(REPORT_ONLY);
      const after = await reportOnlyFix(true);
      expect(after.state).toBe("(completed)");
      expect(after.path).toContain("sync");
      expect(reviews(after.path, "review")).toBe(1);
    },
    60_000,
  );

  it.each([
    ["a report item whose report was not rewritten", REPORT_ONLY, false],
    ["a tracked-file item", DOCS_ONLY, true],
  ])(
    "still asks for an amended commit for %s",
    async (_name, list, rewritten) => {
      const { claudeFixes, reportOnlyFix } = await batchTask();
      await claudeFixes(list);
      const after = await reportOnlyFix(rewritten);
      expect(after.state).toBe("work_unverified");
    },
    60_000,
  );

  it("reviews a parent-directed fix even after a [docs]-only list", async () => {
    const { claudeFixes, parentFix } = await batchTask();
    await claudeFixes(DOCS_ONLY);
    const after = await parentFix();
    expect(after.path).toContain("parent_fix");
    expect(after.state).toBe("review");
    expect(after.path).not.toContain("project_land");
  }, 60_000);

  it("reviews the fix when the review file is an earlier round's", async () => {
    const { claudeFixes, fix } = await batchTask();
    await claudeFixes(DOCS_ONLY, new Date(Date.now() - 3_600_000));
    expect((await fix("README.md")).state).toBe("review");
  }, 60_000);
});
