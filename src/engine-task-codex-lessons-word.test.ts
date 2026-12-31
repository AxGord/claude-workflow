import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { Executor } from "./executor.js";
import { fileLessons } from "./lessons-file.js";
import type { StateDefinition } from "./types.js";

// The Codex worker's and reviewer's `LESSONS:` line through engine-task's own states, run as shell: a placeholder
// word instead of JSON is no record, so it files no triage row.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { states } = parse(
  fs.readFileSync(path.join(ROOT, ".claude/workflows/engine-task.yaml"), "utf8"),
  { merge: true },
) as { states: Record<string, StateDefinition> };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A last message per Codex stage ending in `line`, and the queue of the task. */
function setup(line: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-et-lessons-")));
  const task = path.basename(dir);
  dirs.push(dir);

  const wt = path.join(dir, "wt");
  fs.mkdirSync(`${wt}-logs`);
  fs.writeFileSync(`${wt}-logs/codex-execute.last.md`, `DONE abc\n${line}\n`);
  fs.writeFileSync(`${wt}-logs/codex-review.last.md`, `${line}\nMERGE\n`);

  const queue = path.join(dir, "batch", "queue.yaml");
  fs.mkdirSync(path.dirname(queue));
  fs.writeFileSync(
    queue,
    `batch_size: 1\ntasks:\n  - id: ${task}\n    status: running\n    text: x\n`,
  );

  const run = async (name: string, codex_stage: string): Promise<string> => {
    const def = states[name];
    const r = await new Executor().execute(
      { ...def, resource: undefined },
      { context: { wt, codex_stage } },
      { cwd: dir },
    );
    expect(r.exit_code, r.stderr).toBe(0);
    return r.stdout.replace(/\n$/, "");
  };

  /** What the two extraction states hand to context `lessons` and `review_lessons`. */
  const extract = async (): Promise<[string, string]> => [
    await run("work_codex_end", "execute"),
    await run("review_codex_lessons", "review"),
  ];
  return { dir, task, queue, extract };
}

describe("engine-task's Codex LESSONS line", () => {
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
