import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";

// ENG-REVIEW-FILED-IGNORES-MERGE-LAST-LINE: a review whose body holds a FIXES list and whose last line says MERGE
// was routed to land (exit 0): review_filed reads the LAST verdict-looking line. The REAL review_filed command of the
// REAL engine-task.yaml runs on the text.
const root = resolve(__dirname, "..");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function reviewFiled(text: string) {
  const def = parse(readFileSync(join(root, ".claude/workflows/engine-task.yaml"), "utf8")) as {
    states: Record<string, { command: string }>;
  };
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rf-mergelast-")));
  dirs.push(base);
  mkdirSync(join(base, "batch"));
  const queue = join(base, "batch", "queue.yaml");
  writeFileSync(queue, "  - id: T-ML\n    kind: bug\n");
  const r = spawnSync("sh", ["-c", def.states.review_filed.command], {
    encoding: "utf8",
    env: { ...process.env, EXACT: "", TEXT: text, QUEUE: queue, TASK: "T-ML" },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const CONTRADICTION =
  "Reviewed the change; two gaps remain.\nFIXES:\n1. pin the empty case\n2. name the pins in the CHANGELOG\n\nMERGE\n";

describe("review_filed on a FIXES list closed by a MERGE last line", () => {
  it("control: a clean MERGE lands and a clean FIXES goes to the fix round", () => {
    expect(reviewFiled("All good.\nMERGE\n").status).toBe(0);
    expect(reviewFiled("FIXES:\n1. rename x\n").status).toBe(10);
  });

  it("does not land a review whose body holds a FIXES list and whose last line is MERGE", () => {
    // exit 0 = project_land; exit 20 = breaking_ready (also a land path). Neither may be taken on a contradiction.
    const r = reviewFiled(CONTRADICTION);
    expect([0, 20]).not.toContain(r.status);
  });

  it("sends the contradiction to neither land nor the fix round, and says why", () => {
    // 0 land, 20 breaking_ready, 10 work: the engine cannot tell which half of the text is right, so the parent decides.
    const r = reviewFiled(CONTRADICTION);
    expect([0, 10, 20]).not.toContain(r.status);
    expect(r.out).toMatch(/contradict/i);
  });
});

function states() {
  return parse(readFileSync(join(root, ".claude/workflows/engine-task.yaml"), "utf8")) as {
    states: Record<
      string,
      { command: string; transitions?: Record<string, string>; cases?: Record<string, string> }
    >;
  };
}

describe("a FIXES word that is not a list", () => {
  it("still lands a MERGE whose body mentions FIXES with no numbered item after it", () => {
    expect(reviewFiled("FIXES list from round 1 is answered.\nMERGE\n").status).toBe(0);
    expect(reviewFiled("FIXES:\nnone\n\nMERGE\n").status).toBe(0);
    expect(reviewFiled("FIXES: none\n\nMERGE\n").status).toBe(0);
  });

  it("flags a FIXES list written inline or as bullets, closed by MERGE", () => {
    for (const body of [
      "FIXES: 1. pin the empty case 2. name pins\nMERGE\n",
      "FIXES:\n- pin the empty case\n\nMERGE\n",
      "FIXES:\n* pin the empty case\n\nMERGE\n",
    ]) {
      const r = reviewFiled(body);
      expect(r.status, body).toBe(12);
      expect(r.out).toMatch(/contradict/i);
    }
  });
});

describe("the parent's `filed` on the contradiction", () => {
  it("routes exit 12 to a parent state whose `filed` is the fix round and `merge` the land", () => {
    const s = states().states;
    expect(s.review_filed.cases?.["12"]).toBe("review_contradiction");
    expect(s.review_contradiction.transitions?.filed).toBe("work");
    expect(s.review_contradiction.transitions?.merge).toBe("review_contradiction_merge");
  });

  it("the parent's `merge` lands an ordinary line and holds a `breaking: true` line for breaking_ready", () => {
    const s = states().states.review_contradiction_merge;
    expect(s.cases).toEqual({ "0": "project_land", "20": "breaking_ready" });
    const run = (queueText: string) => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "rf-mergelast-brk-")));
      dirs.push(base);
      const queue = join(base, "queue.yaml");
      writeFileSync(queue, queueText);
      return spawnSync("sh", ["-c", s.command], {
        encoding: "utf8",
        env: { ...process.env, EXACT: "", QUEUE: queue, TASK: "T-ML" },
      }).status;
    };
    expect(run("  - id: T-ML\n    kind: bug\n")).toBe(0);
    expect(run("  - id: T-ML\n    kind: bug\n    breaking: true\n")).toBe(20);
    expect(run("  - id: T-OTHER\n    breaking: true\n  - id: T-ML\n    kind: bug\n")).toBe(0);
  });

  const git = (cwd: string, ...a: string[]) =>
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "-c", "user.email=t@t", "-c", "user.name=t", ...a],
      { cwd, encoding: "utf8" },
    ).trim();

  function branch() {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rf-mergelast-wt-")));
    dirs.push(base);
    const main = join(base, "main");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "master");
    writeFileSync(join(main, "CHANGELOG.md"), "## Unreleased\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "base");
    const wt = join(base, "wt");
    git(main, "worktree", "add", "-q", wt, "-b", "eng/x", "master");
    mkdirSync(join(wt, "src"));
    writeFileSync(join(wt, "src/x.ts"), "export const x = 1;\n");
    writeFileSync(join(wt, "CHANGELOG.md"), "## Unreleased\n- entry\n");
    git(wt, "add", ".");
    git(wt, "commit", "-q", "-m", "the change");
    return wt;
  }

  const run = (state: string, wt: string, text: string, reviewed: string) =>
    spawnSync("sh", ["-c", states().states[state].command], {
      cwd: wt,
      encoding: "utf8",
      env: {
        ...process.env,
        EXACT: "",
        TEXT: text,
        REVIEWED: reviewed,
        QUEUE: join(wt, "q.yaml"),
        TASK: "T-ML",
      },
    });

  it("work_check takes the contradiction as FIXES: a tree still at the reviewed commit is refused", () => {
    const wt = branch();
    const head = git(wt, "rev-parse", "HEAD");
    expect(run("work_check", wt, CONTRADICTION, head).status).toBe(3);
    expect(run("work_check", wt, "All good.\nMERGE\n", head).status).toBe(0);
  });

  it("review_route takes the contradiction as FIXES: no code change since the review is a verify round", () => {
    const wt = branch();
    const reviewed = git(wt, "rev-parse", "HEAD");
    writeFileSync(join(wt, "CHANGELOG.md"), "## Unreleased\n- entry\n- more\n");
    git(wt, "commit", "-q", "-a", "--amend", "--no-edit");
    expect(run("review_route", wt, CONTRADICTION, reviewed).status).toBe(20);
    expect(run("review_route", wt, "All good.\nMERGE\n", reviewed).status).toBe(10);
  });
});
