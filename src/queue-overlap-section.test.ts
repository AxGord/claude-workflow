import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addQueueLine,
  editQueueLine,
  formatPickSummary,
  pickQueue,
  readQueue,
  starvedLines,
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

const GUIDE = `---
title: guide
---
# Guide

intro

## Alpha

alpha text

### Alpha one

one text

## Beta

beta text

\`\`\`sh
## not a heading
\`\`\`

## Gamma, delta

gamma text
`;

interface Line {
  readonly id: string;
  readonly touches: readonly string[];
  readonly status?: string;
}

/** A repo holding `guide.md` and a queue of `lines`; a line `A` that runs has its worktree on a branch. */
function fixture(lines: readonly Line[]): { file: string; repo: string; wt: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-overlap-section-")));
  dirs.push(root);
  vi.stubEnv("STATE_DIR", path.join(root, "state"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "master");
  fs.writeFileSync(path.join(repo, "guide.md"), GUIDE);
  fs.writeFileSync(path.join(repo, "a.ts"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const wt = path.join(root, ".wt", "repo", "A");
  git(repo, "worktree", "add", "-q", wt, "-b", "eng/A", "master");
  const file = path.join(root, "q.yaml");
  const tasks = lines.map(
    l =>
      `  - id: ${l.id}\n    status: ${l.status ?? "pending"}\n    difficulty: 3\n    repo: ${repo}\n    touches: ${JSON.stringify(l.touches)}\n    text: Do ${l.id}.\n`,
  );
  fs.writeFileSync(file, `batch_size: 9\ntasks:\n${tasks.join("")}`);
  return { file, repo, wt };
}

const running = (...touches: string[]): Line => ({ id: "A", touches, status: "running" });
const pending = (id: string, ...touches: string[]): Line => ({ id, touches });

/** The ids a dry pick admits beside the running line `A` with `held`. */
async function beside(held: string, ...others: string[]): Promise<boolean[]> {
  const out: boolean[] = [];
  for (const other of others) {
    const { file } = fixture([running(held), pending("B", other)]);
    out.push((await pickQueue(file, { dryRun: true })).admitted.length === 1);
  }
  return out;
}

const edit = (wt: string, was: string, now: string): void => {
  const file = path.join(wt, "guide.md");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(was, now));
};

const outsideOf = (file: string): readonly string[] =>
  readQueue(file).lines.find(l => l.id === "A")?.outside ?? [];

describe("overlap of two entries of one Markdown file", () => {
  it("admits a line beside a claim on another section only", async () => {
    expect(await beside("guide.md § Alpha", "guide.md § Beta", "guide.md § Gamma, delta")).toEqual([
      true,
      true,
    ]);
  });

  it("holds the same section, the one that contains it, the one it contains and the whole file", async () => {
    expect(
      await beside(
        "guide.md § Alpha",
        "guide.md § Alpha",
        "guide.md § Alpha one",
        "guide.md § Guide",
        "guide.md",
      ),
    ).toEqual([false, false, false, false]);
    expect(await beside("guide.md", "guide.md § Beta")).toEqual([false]);
  });

  it("counts a heading that is not found as the whole file and says so", async () => {
    const { file } = fixture([
      running("guide.md § Alpha"),
      pending("B", "guide.md § not a heading"),
    ]);
    const r = await pickQueue(file, { dryRun: true });
    expect(r.admitted).toEqual([]);
    expect(formatPickSummary(r, true)).toContain(
      'no heading "not a heading" in guide.md, so the entry counts as the whole file',
    );
  });

  it("reads the headings at the repo's HEAD, not from an edited checkout", async () => {
    const { file, repo } = fixture([running("guide.md § Alpha"), pending("B", "guide.md § Beta")]);
    fs.writeFileSync(path.join(repo, "guide.md"), "# Other\n");
    expect((await pickQueue(file, { dryRun: true })).admitted.map(t => t.id)).toEqual(["B"]);
  });

  it("starves no line on a claim of another section", () => {
    const { file } = fixture([running("guide.md § Alpha"), pending("B", "guide.md § Beta")]);
    const waited = new Map([["B", ["X"]]]);
    expect(starvedLines(readQueue(file), Date.now(), waited)).toEqual([]);
  });

  it("warns on add and edit about a heading that is not found and a section of no Markdown", async () => {
    const { file, repo } = fixture([pending("B", "a.ts")]);
    const added = await addQueueLine(file, {
      id: "C",
      difficulty: 3,
      repo,
      touches: ["guide.md § Gamma, delta", "guide.md § Nope", "a.ts § x"],
      text: "Do C.",
    });
    expect(added.warnings).toEqual([
      'touches guide.md § Nope: no heading "Nope" in guide.md, so the entry counts as the whole file',
      "touches a.ts: only a Markdown file has sections, so the whole file is claimed",
    ]);
    const edited = await editQueueLine(file, "B", { touches: ["guide.md § Gone"] });
    expect(edited.warnings).toEqual([
      'touches guide.md § Gone: no heading "Gone" in guide.md, so the entry counts as the whole file',
    ]);
  });
});

describe("a running line's branch changes in a Markdown file outside its touches", () => {
  it("claims the sections the changed lines fall in, and notes each once", async () => {
    const { file, wt } = fixture([
      running("a.ts"),
      pending("B", "guide.md § Beta"),
      pending("C", "guide.md § Alpha"),
    ]);
    edit(wt, "beta text", "beta changed");
    git(wt, "commit", "-qam", "beta");
    edit(wt, "gamma text", "gamma changed");

    const r = await pickQueue(file);
    expect(r.admitted.map(t => t.id)).toEqual(["C"]);
    expect(outsideOf(file)).toEqual(["guide.md § Beta", "guide.md § Gamma, delta"]);
    edit(wt, "gamma changed", "gamma text");
    await pickQueue(file);
    edit(wt, "gamma text", "gamma changed");
    await pickQueue(file);
    const notes = readQueue(file).lines[0]?.notes.map(n => n.text);
    expect(notes).toEqual(["edits outside touches: guide.md § Beta, guide.md § Gamma, delta"]);
  });

  it("claims nothing for an edit inside a declared section, and the section of one outside it", async () => {
    const { file, wt } = fixture([running("guide.md § Alpha"), pending("B", "a.ts")]);
    edit(wt, "one text", "one changed");
    await pickQueue(file);
    expect(outsideOf(file)).toEqual([]);
    edit(wt, "beta text", "beta text\nmore");
    await pickQueue(file);
    expect(outsideOf(file)).toEqual(["guide.md § Beta"]);
  });

  it("claims nothing beside a declared heading that is not found: it is the whole file", async () => {
    const { file, wt } = fixture([running("guide.md § Nope")]);
    edit(wt, "beta text", "beta changed");
    await pickQueue(file);
    expect(outsideOf(file)).toEqual([]);
  });

  it("claims the whole file for a change under no heading, a new file and a deleted one", async () => {
    const { file, wt } = fixture([running("a.ts")]);
    edit(wt, "title: guide", "title: other");
    fs.writeFileSync(path.join(wt, "new.md"), "# New\n");
    await pickQueue(file);
    expect(outsideOf(file)).toEqual(["guide.md", "new.md"]);
    fs.rmSync(path.join(wt, "guide.md"));
    await pickQueue(file);
    expect(outsideOf(file)).toEqual(["guide.md", "new.md"]);
  });
});
