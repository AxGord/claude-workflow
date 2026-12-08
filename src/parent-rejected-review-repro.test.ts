import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { expect, it } from "vitest";

type Workflow = {
  states: Record<
    string,
    {
      command: string;
      cases: Record<string, string>;
      on_success: string;
      default: string;
      transitions: Record<string, string>;
    }
  >;
};

it("reviews a parent amendment after the previous review rejected the branch", () => {
  const dir = mkdtempSync(join(tmpdir(), "parent-review-repro-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    git("init", "-b", "master");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(dir, "code.txt"), "base\n");
    git("add", ".");
    git("commit", "-m", "base");
    git("checkout", "-b", "task");
    writeFileSync(join(dir, "code.txt"), "reviewed change\n");
    git("commit", "-am", "task");
    const reviewed = git("rev-parse", "HEAD");
    const review = "FIXES:\n1. correct the code\n2. add a test\n3. document it\n";
    writeFileSync(join(dir, "code.txt"), "parent amendment\n");
    git("commit", "-am", "parent amendment", "--amend");
    expect(git("rev-parse", "HEAD")).not.toBe(reviewed);

    const workflow = parse(
      readFileSync(resolve(".claude/workflows/engine-task.yaml"), "utf8"),
    ) as Workflow;
    let state = workflow.states.blocked.transitions.parent_edited;
    const visited = [state];
    while (state !== "parent_review" && state !== "project_land" && visited.length < 8) {
      const step = workflow.states[state];
      const result = spawnSync("sh", ["-c", step.command], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, WT: dir, TEXT: review, REVIEWED: reviewed, CHECK: "/usr/bin/true" },
      });
      state =
        step.cases?.[String(result.status)] ??
        (result.status === 0 ? step.on_success : step.default);
      visited.push(state);
    }
    console.log(
      `Rejected review ${reviewed}; amended HEAD ${git("rev-parse", "HEAD")}; route: ${visited.join(" -> ")}`,
    );
    expect(state).toBe("parent_review");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("parent gates accept only an unambiguous approval of the exact tip", () => {
  const dir = mkdtempSync(join(tmpdir(), "parent-route-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  try {
    git("init", "-b", "master");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(dir, "code.txt"), "base\n");
    git("add", ".");
    git("commit", "-m", "base");
    const old = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "code.txt"), "change\n");
    git("commit", "-am", "change");
    const tip = git("rev-parse", "HEAD");
    const workflow = parse(
      readFileSync(resolve(".claude/workflows/engine-task.yaml"), "utf8"),
    ) as Workflow;
    expect(workflow.states.parent_edited_gate.cases["0"]).toBe("parent_review_route");
    expect(workflow.states.regate_gate.cases["0"]).toBe("parent_review_route");
    const batch = join(dir, "batch");
    mkdirSync(batch);
    const queue = join(batch, "queue.yaml");
    writeFileSync(queue, "  - id: T\n");
    const route = (reviewed: string, text: string) => {
      const env = {
        ...process.env,
        REVIEWED: reviewed,
        PENDING: reviewed,
        TEXT: text,
        QUEUE: queue,
        TASK: "T",
      };
      const filed = spawnSync("sh", ["-c", workflow.states.review_filed.command], {
        cwd: dir,
        encoding: "utf8",
        env,
      });
      return spawnSync("sh", ["-c", workflow.states.parent_review_route.command], {
        cwd: dir,
        encoding: "utf8",
        env: { ...env, APPROVED: filed.status === 0 ? filed.stdout : "" },
      }).status;
    };
    expect(route(tip, "MERGE")).toBe(10);
    expect(route(old, "MERGE")).toBe(0);
    expect(route(tip, "FIXES:\n1. fix it")).toBe(0);
    expect(route(tip, "VERDICT REJECT")).toBe(0);
    expect(route(tip, "MERGE REJECTED")).toBe(0);
    expect(route(tip, "MERGE?")).toBe(0);
    expect(route(tip, "Do not MERGE")).toBe(0);
    expect(route(tip, "VERDICT MERGE")).toBe(0);
    expect(route(tip, "FIXES:\n1. fix it\nMERGE")).toBe(0);
    expect(route(tip, "no verdict")).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
