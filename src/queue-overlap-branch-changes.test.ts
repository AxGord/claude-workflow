import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  editQueueLine,
  formatPickSummary,
  pickQueue,
  probeGit,
  probeLimits,
  readQueue,
} from "./queue.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): void => {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "ignore" },
  );
};

const write = (dir: string, file: string, text: string): void =>
  fs.writeFileSync(path.join(dir, file), text);

/**
 * A repo, a running line A (`touches: a.ts`) with its worktree on a branch, and two pending lines B (b.ts)
 * and C (c.ts). The worktree sits where the engine puts a line's worktree, and A's session names it in `wt`.
 */
function fixture(): { file: string; wt: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-overlap-branch-")));
  dirs.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "master");
  for (const f of ["a.ts", "b.ts", "c.ts"]) write(repo, f, "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const wt = path.join(root, ".wt", "repo", "A");
  git(repo, "worktree", "add", "-q", wt, "-b", "eng/A", "master");

  const state = path.join(root, "state");
  fs.mkdirSync(state);
  write(
    state,
    "sess-a.json",
    JSON.stringify({ session_id: "sess-a", context: { wt }, stack: [], history: [] }),
  );
  vi.stubEnv("STATE_DIR", state);

  const line = (id: string, status: string, touch: string, extra = ""): string =>
    `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    repo: ${repo}\n    touches: [ ${touch} ]\n${extra}    text: Do ${id}.\n`;
  const file = path.join(root, "q.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 3\noverlap: files\ntasks:\n${line("A", "running", "a.ts", "    claim_session: sess-a\n")}${line("B", "pending", "b.ts")}${line("C", "pending", "c.ts")}`,
  );
  return { file, wt };
}

const driftNotes = (file: string): string[] =>
  (readQueue(file).lines.find(l => l.id === "A")?.notes ?? [])
    .map(n => n.text)
    .filter(t => t.includes("edits outside touches:"));

describe("overlap check and files a running line's branch changed outside its touches", () => {
  it("holds the pending lines that touch them, names them in the pick, and notes each file once", async () => {
    const { file, wt } = fixture();
    write(wt, "b.ts", "changed\n");
    git(wt, "commit", "-qam", "edit outside touches");
    write(wt, "c.ts", "uncommitted\n");

    const first = await pickQueue(file);
    expect(first.admitted.map(t => t.id)).toEqual([]);
    expect(formatPickSummary(first, false)).toContain("edits outside touches:");

    await pickQueue(file);
    const notes = driftNotes(file).join("\n");
    expect(notes.match(/\bb\.ts\b/g)).toHaveLength(1);
    expect(notes.match(/\bc\.ts\b/g)).toHaveLength(1);
    expect(notes).not.toMatch(/\ba\.ts\b/);
  });

  it("holds by the declared touches alone when the branch changed nothing", async () => {
    const { file } = fixture();
    const r = await pickQueue(file);
    expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
    expect(driftNotes(file)).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).not.toContain("outside_touches");
  });

  it("finds the engine's own worktree without a session, and writes nothing on a dry run", async () => {
    const { file, wt } = fixture();
    fs.rmSync(path.join(path.dirname(file), "state", "sess-a.json"));
    write(wt, "b.ts", "changed\n");
    const before = fs.readFileSync(file, "utf8");
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted.map(t => t.id)).toEqual(["C"]);
    expect(r.outsideTouches).toEqual([{ id: "A", files: ["b.ts"] }]);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("keeps declared touches as they are and lets a reverted file go, noting it once", async () => {
    const { file, wt } = fixture();
    write(wt, "b.ts", "changed\n");
    write(wt, "c.ts", "changed\n");
    expect((await pickQueue(file)).admitted).toEqual([]);
    const held = readQueue(file).lines.find(l => l.id === "A");
    expect(held?.meta.touches).toBe("a.ts");
    expect(held?.outside).toEqual(["b.ts", "c.ts"]);

    write(wt, "b.ts", "x\n");
    expect((await pickQueue(file)).admitted.map(t => t.id)).toEqual(["B"]);
    write(wt, "b.ts", "changed\n");
    await pickQueue(file);
    expect(driftNotes(file)).toEqual(["edits outside touches: b.ts, c.ts"]);
  });

  it("leaves out a merge=union file and one a declared directory covers", async () => {
    const { file, wt } = fixture();
    write(wt, ".gitattributes", "log.md merge=union\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-qm", "attrs");
    const repo = path.join(path.dirname(file), "repo");
    git(repo, "merge", "-q", "--ff-only", "eng/A");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace("touches: [ a.ts ]", "touches: [ a.ts, src/ ]"),
    );
    fs.mkdirSync(path.join(wt, "src"));
    write(wt, "src/new.ts", "n\n");
    write(wt, "log.md", "entry\n");
    const r = await pickQueue(file);
    expect(r.outsideTouches).toBeUndefined();
    expect(r.admitted.map(t => t.id)).toEqual(["B", "C"]);
  });

  it("keeps what was recorded when git does not answer", async () => {
    const { file, wt } = fixture();
    write(wt, "b.ts", "changed\n");
    await pickQueue(file);
    const { command, prefix } = probeGit;
    const { timeoutMs } = probeLimits;
    try {
      probeGit.command = process.execPath;
      probeGit.prefix = ["-e", "setTimeout(() => {}, 60_000)", "--"];
      probeLimits.timeoutMs = 200;
      const r = await pickQueue(file);
      expect(formatPickSummary(r, false)).toContain("A's branch changes timed out");
      expect(readQueue(file).lines.find(l => l.id === "A")?.outside).toEqual(["b.ts"]);
    } finally {
      Object.assign(probeGit, { command, prefix });
      probeLimits.timeoutMs = timeoutMs;
    }
  });

  it("refuses `outside_touches` as input", async () => {
    const { file } = fixture();
    await expect(editQueueLine(file, "B", { outside_touches: ["a.ts"] })).rejects.toThrow(
      "outside_touches is written by the engine",
    );
  });
});
