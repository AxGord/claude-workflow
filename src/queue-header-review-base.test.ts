// ENG-QUEUE-HEADER-REVIEW-BASE: the cross_check prompt orders a `review_base: <repo>=<sha>` header key
// written before a refill, so a writer must set and clear it: queue_header's setQueueHeaderKey and
// `wf-queue --header-set review_base=…`, with the shape and validation of `base`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addQueueLine,
  editQueueLine,
  lessonsEvery,
  readQueue,
  setQueueHeaderKey,
  setQueueWindow,
} from "./queue.js";
import { cleanupDir } from "./test-helpers.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const REPO = "/work/some-repo";
const queueFile = (head: string): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-review-base-")));
  dirs.push(d);
  const file = path.join(d, "queue.yaml");
  fs.writeFileSync(
    file,
    `${head}tasks:\n  - id: A\n    status: pending\n    difficulty: 3\n    touches: src/a\n    text: x\n`,
  );
  return file;
};
const headerOf = (file: string): string => fs.readFileSync(file, "utf8").split("tasks:")[0];

async function cli(
  ...args: string[]
): Promise<{ code: number | undefined; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(c => (out.push(String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation(c => (err.push(String(c)), true));
  const argv = process.argv;
  process.argv = ["node", "wf-queue", ...args];
  process.exitCode = undefined;
  try {
    vi.resetModules();
    await import("./queue-cli.js");
    for (let i = 0; i < 100 && process.exitCode === undefined; i++)
      await new Promise(r => setTimeout(r, 10));
    return { code: process.exitCode as number | undefined, out: out.join(""), err: err.join("") };
  } finally {
    process.argv = argv;
    process.exitCode = undefined;
  }
}

describe("review_base: a header key a writer can set and clear", () => {
  it("setQueueHeaderKey replaces review_base e0d42afd with 972b7987, then removes it", async () => {
    const file = queueFile(`batch_size: 1\nreview_base:\n  - ${REPO}=e0d42afd\n`);
    const set = await setQueueHeaderKey(file, "review_base", [`${REPO}=972b7987`]);
    expect(set.to).toEqual([`${REPO}=972b7987`]);
    expect(headerOf(file)).toContain(`${REPO}=972b7987`);
    expect(headerOf(file)).not.toContain("e0d42afd");
    expect(readQueue(file).lines.map(l => l.id)).toEqual(["A"]);
    await setQueueHeaderKey(file, "review_base", null);
    expect(headerOf(file)).not.toContain("review_base");
  });

  it("review_base has the validation of base: a path without the sha is refused, nothing written", async () => {
    const file = queueFile("batch_size: 1\n");
    const before = fs.readFileSync(file, "utf8");
    await expect(setQueueHeaderKey(file, "review_base", ["relative=abc"])).rejects.toThrow(
      /list of <absolute repo path>=<sha>/u,
    );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("wf-queue --header-set review_base=/repo=sha sets it, `review_base=` clears it", async () => {
    const file = queueFile(`batch_size: 1\nreview_base: ${REPO}=e0d42afd\n`);
    const set = await cli(file, "--header-set", `review_base=${REPO}=972b7987`);
    expect(set.err).toBe("");
    expect(set.code).toBe(0);
    expect(set.out).toContain(`review_base ${REPO}=e0d42afd → ${REPO}=972b7987`);
    expect(headerOf(file)).toContain(`${REPO}=972b7987`);
    const cleared = await cli(file, "--header-set", "review_base=");
    expect(cleared.code).toBe(0);
    expect(headerOf(file)).not.toContain("review_base");
  });

  it("a set replaces the whole list: two repos go in ONE call, and the cross_check prompt says so", async () => {
    const file = queueFile("batch_size: 1\n");
    await setQueueHeaderKey(file, "review_base", [`${REPO}=aaa111`, "/work/other=bbb222"]);
    expect(headerOf(file)).toContain(`${REPO}=aaa111`);
    expect(headerOf(file)).toContain("/work/other=bbb222");
    await setQueueHeaderKey(file, "review_base", ["/work/other=ccc333"]);
    expect(headerOf(file)).not.toContain(`${REPO}=aaa111`);
    expect(headerOf(file)).toContain("/work/other=ccc333");
    const prompt = fs.readFileSync(path.resolve("templates/batch.yaml"), "utf8");
    expect(prompt).toMatch(/ALL in ONE `queue_header`\s+call/u);
  });
});

describe("lessons_every writers", () => {
  it("CLI sets and clears the interval, refusing invalid values without writing", async () => {
    const file = queueFile("batch_size: 1\n");
    expect((await cli(file, "--header-set", "lessons_every=10")).code).toBe(0);
    expect(lessonsEvery(readQueue(file))).toBe(10);
    const before = fs.readFileSync(file, "utf8");
    for (const bad of ["0", "x", "1.5"]) {
      const result = await cli(file, "--header-set", `lessons_every=${bad}`);
      expect(result.code).toBe(2);
      expect(result.err).toContain("is not a whole number of lands (1 or more)");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    }
    expect((await cli(file, "--header-set", "lessons_every=")).code).toBe(0);
    expect(lessonsEvery(readQueue(file))).toBeUndefined();
  });

  it("add, edit and header writes refuse an invalid existing interval, while a header repair works", async () => {
    const file = queueFile("batch_size: 1\nlessons_every: x\n");
    const before = fs.readFileSync(file, "utf8");
    await expect(addQueueLine(file, { id: "B", difficulty: 3 })).rejects.toThrow("lessons_every");
    await expect(editQueueLine(file, "A", { text: "changed" })).rejects.toThrow("lessons_every");
    await expect(setQueueWindow(file, 2, "reason")).rejects.toThrow("lessons_every");
    await expect(setQueueHeaderKey(file, "overlap", "files")).rejects.toThrow("lessons_every");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    await setQueueHeaderKey(file, "lessons_every", null);
    expect(lessonsEvery(readQueue(file))).toBeUndefined();
  });
});
