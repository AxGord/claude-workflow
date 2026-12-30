import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatPickSummary, pickQueue, readQueue, setQueueHeaderKey } from "./queue.js";
import { layoutLimits } from "./queue-layout.js";

const dirs: string[] = [];
const { timeoutMs } = layoutLimits;
afterEach(() => {
  vi.unstubAllEnvs();
  layoutLimits.timeoutMs = timeoutMs;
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
 * The fake command: a file whose words are those of the base is `layout`, any other `declarations`. `MODE` picks a
 * failure. Each run appends the files it was asked about to `LOG`.
 */
const FAKE = `
const fs = require("node:fs");
const [mode, log, base, ...files] = process.argv.slice(2);
fs.appendFileSync(log, files.join(" ") + "\\n");
if (mode === "fail") { console.error("boom"); process.exit(3); }
if (mode === "hang") setTimeout(() => {}, 60_000);
else if (mode === "garbage") console.log("no idea");
else {
  console.log("changed against " + base + ": " + files.length + " file(s)");
  for (const f of mode === "silent-b" ? files.filter(f => f !== "b.ts") : files) {
    // every file of the base holds "x = 1"
    const same = fs.readFileSync(f, "utf8").split(/\\s+/).join(" ").trim() === "x = 1";
    console.log("M " + f + "  " + (same ? "layout" : "declarations  +1 -1\\n    ~ x"));
  }
}
`;

interface Fixture {
  file: string;
  wt: string;
  /** Sets `layout_check:` to the fake command in `mode`. */
  check: (mode?: string) => Promise<unknown>;
  /** The file lists the command was asked about, one entry per run. */
  asked: () => string[];
}

/**
 * A repo whose `.ts` files merge by the driver `tree`, a running line A (`touches: a.ts`) with its worktree, and
 * the pending lines B (b.ts), C (c.ts) and D (d.txt, no structural driver).
 */
function fixture(touchesA = "a.ts"): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-overlap-layout-")));
  dirs.push(root);
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "master");
  write(repo, ".gitattributes", "*.ts merge=tree\n*.md merge=tree\n");
  for (const f of ["a.ts", "b.ts", "c.ts", "d.txt"]) write(repo, f, "x = 1\n");
  write(repo, "n.md", "# One\n\nx\n\n# Two\n\ny\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const wt = path.join(root, ".wt", "repo", "A");
  git(repo, "worktree", "add", "-q", wt, "-b", "eng/A", "master");

  vi.stubEnv("STATE_DIR", path.join(root, "state"));
  const fake = path.join(root, "fake.cjs");
  const log = path.join(root, "asked.log");
  fs.writeFileSync(fake, FAKE);

  const line = (id: string, status: string, touch: string): string =>
    `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    repo: ${repo}\n    touches: [ ${touch} ]\n    text: Do ${id}.\n`;
  const file = path.join(root, "q.yaml");
  fs.writeFileSync(
    file,
    `batch_size: 4\noverlap: files\ntasks:\n${line("A", "running", touchesA)}${line("B", "pending", "b.ts")}${line("C", "pending", "c.ts")}${line("D", "pending", "d.txt")}`,
  );
  const sh = (p: string): string => `'${p.replaceAll("\\", "/")}'`;
  return {
    file,
    wt,
    check: (mode = "ok") =>
      setQueueHeaderKey(
        file,
        "layout_check",
        `tree=${sh(process.execPath)} ${sh(fake)} ${mode} ${sh(log)}`,
      ),
    asked: () =>
      fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [],
  };
}

const admitted = async (file: string): Promise<string[]> =>
  (await pickQueue(file)).admitted.map(t => t.id);

const recorded = (file: string): readonly string[] =>
  readQueue(file).lines.find(l => l.id === "A")?.outside ?? [];

const REFLOWED = "x =\n\t1\n";

describe("overlap check of files a running line's branch changed in layout only", () => {
  it("claims them without the header key", async () => {
    const { file, wt, asked } = fixture();
    write(wt, "b.ts", REFLOWED);
    expect(await admitted(file)).toEqual(["C", "D"]);
    expect(recorded(file)).toEqual(["b.ts"]);
    expect(asked()).toEqual([]);
  });

  it("claims none under the key, committed or not, and says so under --explain", async () => {
    const { file, wt, check } = fixture();
    await check();
    write(wt, "b.ts", REFLOWED);
    git(wt, "commit", "-qam", "reflow");
    write(wt, "c.ts", REFLOWED);
    const r = await pickQueue(file);
    expect(r.admitted.map(t => t.id)).toEqual(["B", "C", "D"]);
    expect(recorded(file)).toEqual([]);
    expect(formatPickSummary(r, true)).toContain("A: layout only, not claimed: b.ts, c.ts");
    expect(formatPickSummary(r, false)).not.toContain("layout only");
  });

  it("claims a file with a real change, and takes back one that goes from layout to real", async () => {
    const { file, wt, check } = fixture();
    await check();
    write(wt, "b.ts", REFLOWED);
    write(wt, "c.ts", "x = 2\n");
    expect((await pickQueue(file, { dryRun: true })).admitted.map(t => t.id)).toEqual(["B", "D"]);
    write(wt, "b.ts", "x = 3\n");
    expect(await admitted(file)).toEqual(["D"]);
    expect(recorded(file)).toEqual(["b.ts", "c.ts"]);
  });

  it("asks only about content it has no answer for", async () => {
    const { file, wt, check, asked } = fixture();
    await check();
    write(wt, "b.ts", REFLOWED);
    write(wt, "c.ts", "x = 2\n");
    await pickQueue(file);
    await pickQueue(file);
    expect(asked()).toEqual(["b.ts c.ts"]);
    write(wt, "c.ts", "x = 3\n");
    await pickQueue(file);
    expect(asked()).toEqual(["b.ts c.ts", "c.ts"]);
  });

  it.each([
    ["fail", "ended with exit 3: boom"],
    ["garbage", "printed nothing it can read"],
    ["hang", "timed out"],
  ])("claims every file when the command answers %s, and says why", async (mode, why) => {
    const { file, wt, check } = fixture();
    await check(mode);
    layoutLimits.timeoutMs = mode === "hang" ? 500 : timeoutMs;
    write(wt, "b.ts", REFLOWED);
    const r = await pickQueue(file);
    expect(r.admitted.map(t => t.id)).toEqual(["C", "D"]);
    expect(recorded(file)).toEqual(["b.ts"]);
    const summary = formatPickSummary(r, true);
    expect(summary).toContain(`layout_check of A ${why}`);
    expect(summary).toContain("still claimed: b.ts");
  });

  it("claims a file the command does not name", async () => {
    const { file, wt, check } = fixture();
    await check("silent-b");
    write(wt, "b.ts", REFLOWED);
    write(wt, "c.ts", REFLOWED);
    const r = await pickQueue(file);
    expect(r.admitted.map(t => t.id)).toEqual(["C", "D"]);
    expect(formatPickSummary(r, true)).toContain("did not name the file: still claimed: b.ts");
  });

  it("claims a file no structural merge driver of the key merges, a new one and a deleted one", async () => {
    const { file, wt, check, asked } = fixture();
    await check();
    write(wt, "d.txt", REFLOWED);
    write(wt, "new.ts", "n\n");
    fs.rmSync(path.join(wt, "c.ts"));
    expect(await admitted(file)).toEqual(["B"]);
    expect(recorded(file)).toEqual(["c.ts", "d.txt", "new.ts"]);
    expect(asked()).toEqual([]);
  });

  it("keeps a declared file claimed, without asking about it", async () => {
    const { file, wt, check, asked } = fixture("a.ts, b.ts");
    await check();
    write(wt, "b.ts", REFLOWED);
    expect(await admitted(file)).toEqual(["C", "D"]);
    expect(asked()).toEqual([]);
  });

  it("does not ask about a file declared by one of its sections", async () => {
    const { file, wt, check, asked } = fixture('a.ts, "n.md § One"');
    await check();
    write(wt, "n.md", "# One\n\nx\n\n# Two\n\nchanged\n");
    await pickQueue(file);
    expect(recorded(file)).toEqual(["n.md § Two"]);
    expect(asked()).toEqual([]);
  });

  it("refuses a header value that names no driver, and releases nothing by one written by hand", async () => {
    const { file, wt } = fixture();
    await expect(setQueueHeaderKey(file, "layout_check", "node x.js")).rejects.toThrow(
      "layout_check is <driver>",
    );
    fs.writeFileSync(file, `layout_check: node x.js\n${fs.readFileSync(file, "utf8")}`);
    write(wt, "b.ts", REFLOWED);
    const r = await pickQueue(file);
    expect(r.admitted.map(t => t.id)).toEqual(["C", "D"]);
    expect(formatPickSummary(r, true)).toContain("layout_check: is not");
  });
});
