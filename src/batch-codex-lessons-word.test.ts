import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Executor } from "./executor.js";
import { fileLessons } from "./lessons-file.js";
import { Loader } from "./loader.js";

// The Codex worker's and reviewer's `LESSONS:` line through the shipped batch-task states, run as shell: a placeholder
// word instead of JSON is no record, so it files no triage row.
const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A repo on the task's branch, a last message per Codex stage ending in `line`, and the queue of the task. */
function setup(line: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-lessons-")));
  const task = path.basename(dir);
  dirs.push(dir, path.join("/tmp/wf-batch-logs", task));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", `batch/${task}`);
  git("config", "user.name", "t");
  git("config", "user.email", "t@t");
  git("config", "commit.gpgsign", "false");
  git("commit", "-qm", "base", "--allow-empty");

  const wt = path.join(dir, "wt");
  fs.mkdirSync(`${wt}.log`);
  fs.writeFileSync(`${wt}.log/codex-execute.last.md`, `DONE abc report=r.md\n${line}\n`);
  fs.mkdirSync(`${repo}.log`);
  fs.writeFileSync(`${repo}.log/codex-review.last.md`, `VERDICT MERGE ok\n${line}\n`);

  const queue = path.join(dir, "batch", "queue.yaml");
  fs.mkdirSync(path.dirname(queue));
  fs.writeFileSync(
    queue,
    `batch_size: 1\ntasks:\n  - id: ${task}\n    status: running\n    text: x\n`,
  );

  const states = new Loader(TEMPLATES, dir, null).get("batch-task")!.states;
  const run = async (name: string, context: Record<string, string>) => {
    const def = states[name];
    const r = await new Executor().execute(
      { ...def, resource: undefined },
      { context },
      { cwd: repo },
    );
    expect(r.exit_code, r.stderr).toBe(0);
    return r.stdout.replace(/\n$/, "");
  };

  /** What the two extraction states hand to context `lessons` and `review_lessons`. */
  const extract = async (): Promise<[string, string]> => {
    const lessons = await run("batch_codex_work_end", { task, wt, codex_stage: "execute" });
    const review = await run("batch_codex_review_end", {
      task,
      wt: repo,
      reviewed_sha: git("rev-parse", "HEAD"),
      codex_stage: "review",
    });
    return [lessons, review.split("\n")[1] ?? ""];
  };
  return { dir, task, queue, extract };
}

describe("the Codex LESSONS line", () => {
  it.each(["batch_codex_worker_brief", "batch_codex_review_brief"])(
    "%s says to leave the line out when there are no records",
    name => {
      const states = new Loader(TEMPLATES, os.tmpdir(), null).get("batch-task")!.states;
      const brief = states[name].context_set!.codex_brief.replace(/\s+/g, " ");
      expect(brief).toContain("leave the LESSONS line out when there are none");
    },
  );

  it.each(["LESSONS: none", "LESSONS: n/a", "LESSONS: -", "LESSONS:"])(
    "`%s` hands over no records from the worker or the reviewer",
    async line => {
      expect(await setup(line).extract()).toEqual(["", ""]);
    },
  );

  it("a JSON payload is kept from the worker and the reviewer", async () => {
    const json = '{"lessons":[]}';
    expect(await setup(`LESSONS: ${json}`).extract()).toEqual([json, json]);
  });

  it("`LESSONS: none` files no triage row", async () => {
    const e = setup("LESSONS: none");
    const [lessons, review] = await e.extract();
    // The record files as lessons_file writes them: one per non-empty context key.
    const records = [lessons, review].map((value, i) => {
      const file = path.join(e.dir, ["lessons.json", "review-lessons.json"][i]);
      if (value !== "") fs.writeFileSync(file, `${value}\n`);
      return file;
    });
    const triage = path.join(e.dir, "lessons-triage.txt");
    const filed = await fileLessons({ queue: e.queue, task: e.task, records, triage });
    expect(fs.existsSync(triage) ? fs.readFileSync(triage, "utf8") : "").toBe("");
    expect(filed).toMatchObject({ filed: 0, triage: 0 });
  });
});
