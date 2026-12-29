import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { registerTools } from "./tools.js";
import { InMemoryStorage, createTestLoader, cleanupDir, SIMPLE_WORKFLOW } from "./test-helpers.js";

// ENG-START-REFUSES-WRONG-REPO: a task session was started with the cwd of a sibling project,
// whose workflow of the same name ran for this repository's line; nothing noticed.
describe("ENG-START-REFUSES-WRONG-REPO", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) cleanupDir(d);
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", cwd, ...args],
      { stdio: "pipe" },
    );

  /**
   * A queue in `sibling` whose lines work in `engine-repo` beside it: the header's `workflow:` from `header`,
   * the dispatcher's context from `bossContext`.
   */
  async function mount(header = "", bossContext: Record<string, string> = {}) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-wrong-repo-")));
    dirs.push(root);
    const sibling = path.join(root, "sibling");
    const right = path.join(root, "engine-repo");
    for (const repo of [sibling, right]) {
      fs.mkdirSync(repo);
      git(repo, "init", "-q");
      git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    }
    const worktree = path.join(root, "wt", "REL-1");
    git(right, "worktree", "add", "-q", "-b", "REL-1", worktree);
    const queue = path.join(sibling, ".claude", "batch", "queue.yaml");
    fs.mkdirSync(path.dirname(queue), { recursive: true });
    fs.writeFileSync(
      queue,
      `batch_size: 2\n${header}tasks:\n` +
        "  - {id: REL-1, status: running, repo: engine-repo, workflow: release, difficulty: 3}\n" +
        "  - {id: PLAIN, status: running, repo: engine-repo, difficulty: 3}\n" +
        "  - {id: BADFLOW, status: running, repo: engine-repo, workflow: two words, difficulty: 3}\n" +
        "  - {id: LOST, status: running, repo: no-such-repo, difficulty: 3}\n" +
        "  - {id: NOGIT, status: running, repo: plain-dir, difficulty: 3}\n",
    );
    fs.mkdirSync(path.join(root, "plain-dir"));

    const storage = new InMemoryStorage();
    const result = createTestLoader({
      noop: SIMPLE_WORKFLOW,
      release: SIMPLE_WORKFLOW,
      other: SIMPLE_WORKFLOW,
    });
    dirs.push(result.dir);
    const engine = new Engine(storage, result.loader, new Executor());
    type Reply = { isError?: boolean; content: { text: string }[] };
    const handlers = new Map<string, (args: object) => Promise<Reply>>();
    const server = {
      registerTool: (name: string, _cfg: unknown, h: never) => handlers.set(name, h),
    };
    registerTools(server as never, engine, {} as never, result.loader, storage);
    const boss = (await engine.start("noop", undefined, undefined, sibling, undefined, bossContext))
      .sessionId;

    /** `start` as the dispatcher calls it; `task` null = a start with no `context.task`. */
    async function start(cwd: string, workflow: string, task: string | null) {
      const before = storage.readAll().length;
      const r = await handlers.get("start")!({
        workflow,
        cwd,
        parent_session_id: boss,
        reply: "id",
        context: { queue_file: queue, ...(task === null ? {} : { task }) },
      });
      return {
        refused: r.isError === true,
        text: r.content[0].text,
        created: storage.readAll().length - before,
      };
    }
    return { sibling, right, worktree, start };
  }

  it("refuses a cwd outside the line's repo and names the right one", async () => {
    const m = await mount();
    const r = await m.start(m.sibling, "release", "REL-1");
    expect(r.refused, r.text).toBe(true);
    expect(r.text).toContain(m.right);
    expect(r.created).toBe(0);
  });

  it("refuses a workflow other than the line's", async () => {
    const m = await mount();
    const r = await m.start(m.right, "other", "REL-1");
    expect(r.refused, r.text).toBe(true);
    expect(r.text).toContain("release");
    expect(r.created).toBe(0);
  });

  it("refuses a workflow other than the header's for a line that names none", async () => {
    const m = await mount("workflow: release\n");
    const r = await m.start(m.right, "other", "PLAIN");
    expect(r.refused, r.text).toBe(true);
    expect(r.text).toContain("release");
    expect(r.created).toBe(0);
  });

  it("counts the dispatcher's task_workflow for a line that nothing else names", async () => {
    const m = await mount("", { task_workflow: "release" });
    const r = await m.start(m.right, "other", "PLAIN");
    expect(r.refused, r.text).toBe(true);
    expect(r.text).toContain('pass workflow: "release"');
    expect(r.created).toBe(0);
    const ok = await m.start(m.right, "release", "PLAIN");
    expect(ok.refused, ok.text).toBe(false);
  });

  it("accepts any workflow for a line that nothing names one for", async () => {
    const m = await mount();
    const r = await m.start(m.right, "other", "PLAIN");
    expect(r.refused, r.text).toBe(false);
  });

  it("refuses a line whose repo or workflow does not resolve", async () => {
    const m = await mount();
    for (const [task, why] of [
      ["LOST", "resolves to no directory"],
      ["BADFLOW", "is not a workflow name"],
    ] as const) {
      const r = await m.start(m.right, "other", task);
      expect(r.refused, r.text).toBe(true);
      expect(r.text).toContain(why);
      expect(r.created).toBe(0);
    }
  });

  it("compares no cwd with a repo that is not a git checkout", async () => {
    const m = await mount();
    const r = await m.start(m.sibling, "other", "NOGIT");
    expect(r.refused, r.text).toBe(false);
  });

  it("starts in the line's repo and in a worktree of it", async () => {
    for (const where of ["right", "worktree"] as const) {
      const m = await mount();
      const r = await m.start(m[where], "release", "REL-1");
      expect(r.refused, r.text).toBe(false);
      expect(r.created).toBe(1);
    }
  });

  it("leaves a start with no task, or a task the queue does not hold, as it is", async () => {
    const m = await mount();
    for (const task of [null, "NOT-IN-THE-QUEUE"]) {
      const r = await m.start(m.sibling, "other", task);
      expect(r.refused, r.text).toBe(false);
      expect(r.created).toBe(1);
    }
  });
});
