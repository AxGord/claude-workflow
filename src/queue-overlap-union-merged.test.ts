import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatPickSummary, pickQueue, unionProbes } from "./queue.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "ignore" },
  );
};

/** A repo whose .gitattributes marks CHANGELOG.md `merge=union`, and a queue of two lines touching the given files. */
function queueOf(touchesA: string[], touchesB: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-overlap-union-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, ".gitattributes"), "CHANGELOG.md merge=union\n");
  for (const f of ["CHANGELOG.md", "README.md", "a.ts", "b.ts"])
    fs.writeFileSync(path.join(repo, f), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const line = (id: string, t: string[]): string =>
    `  - id: ${id}\n    status: pending\n    difficulty: 3\n    repo: ${repo}\n    touches: [ ${t.join(", ")} ]\n    text: Do ${id}.\n`;
  const file = path.join(root, "q.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 3\noverlap: files\ntasks:\n${line("A", touchesA)}${line("B", touchesB)}`,
  );
  return file;
}

describe("overlap check and merge=union files", () => {
  it("admits two lines that share only a merge=union file, and says it ignored the file", async () => {
    const r = await pickQueue(queueOf(["a.ts", "CHANGELOG.md"], ["b.ts", "CHANGELOG.md"]), {
      dryRun: true,
    });
    expect(r.admitted.map(t => t.id)).toEqual(["A", "B"]);
    expect(formatPickSummary(r, true)).toContain("ignored (merge=union): CHANGELOG.md");
  });

  it("reads the attribute once per pick, not once per pair", async () => {
    const file = queueOf(["a.ts", "CHANGELOG.md"], ["b.ts", "CHANGELOG.md"]);
    unionProbes.count = 0;
    await pickQueue(file, { dryRun: true });
    expect(unionProbes.count).toBe(1);
  });

  it("skips the file under the default overlap: paths too", async () => {
    const file = queueOf(["a.ts", "CHANGELOG.md"], ["b.ts", "CHANGELOG.md"]);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("overlap: files\n", ""));
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted.map(t => t.id)).toEqual(["A", "B"]);
  });

  it("a directory claim over a merge=union file still blocks, only two claims on the file itself are skipped", async () => {
    const file = queueOf(["docs"], ["docs/decisions.md"]);
    const root = path.dirname(file);
    const repo = path.join(root, "repo");
    fs.mkdirSync(path.join(repo, "docs"));
    fs.writeFileSync(path.join(repo, "docs", "decisions.md"), "x\n");
    fs.writeFileSync(
      path.join(repo, ".gitattributes"),
      "CHANGELOG.md merge=union\ndocs/decisions.md merge=union\n",
    );
    const line = (id: string, status: string, t: string): string =>
      `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    repo: ${repo}\n    touches: [ ${t} ]\n    text: Do ${id}.\n`;
    fs.writeFileSync(
      file,
      `batch_size: 4\ntasks:\n${line("RUN", "running", "docs")}${line("B", "pending", "docs/decisions.md")}${line("C", "pending", "docs/decisions.md")}`,
    );
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted).toEqual([]);
    expect(r.reasons.map(x => x.why.startsWith("overlaps RUN"))).toEqual([true, true]);
  });

  it("still conflicts on a shared file that is not merge=union", async () => {
    const r = await pickQueue(queueOf(["a.ts", "README.md"], ["b.ts", "README.md"]), {
      dryRun: true,
    });
    expect(r.admitted.map(t => t.id)).toEqual(["A"]);
    expect(r.reasons.find(x => x.id === "B")?.why).toContain("README.md");
  });
});
