import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { editQueueLine, pickQueue, readQueue, setQueueHeaderKey } from "./queue.js";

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

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

const config = (parameters: number, comparison: number): string =>
  json({
    lint: {
      rules: {
        "max-parameters": { max: parameters },
        "negated-comparison": { max: comparison },
      },
    },
  });

const arm = (name: string, note: string): object => ({ name, note });
const arms = (...list: object[]): string => json({ arms: list });
const ARMS = arms(arm("M-A", "a"), arm("M-B", "b"));

/**
 * A repo whose `cfg.json` and `arms.json` git marks as merged by a driver of its own, and a queue of a running line
 * `A` (with its worktree) and a pending line `B`, whose header names that driver as one that merges by record.
 */
function fixture(
  held: string,
  wanted: string,
  header = "record_merge: [json-record]\n",
): { file: string; wt: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-overlap-json-")));
  dirs.push(root);
  vi.stubEnv("STATE_DIR", path.join(root, "state"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "master");
  fs.writeFileSync(path.join(repo, "cfg.json"), config(5, 1));
  fs.writeFileSync(path.join(repo, "arms.json"), ARMS);
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.json merge=json-record\n");
  fs.writeFileSync(path.join(repo, "a.ts"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const wt = path.join(root, ".wt", "repo", "A");
  git(repo, "worktree", "add", "-q", wt, "-b", "eng/A", "master");
  const file = path.join(root, "q.yaml");
  const line = (id: string, status: string, touch: string): string =>
    `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    repo: ${repo}\n    touches: ${JSON.stringify([touch])}\n    text: Do ${id}.\n`;
  fs.writeFileSync(
    file,
    `batch_size: 9\n${header}tasks:\n${line("A", "running", held)}${line("B", "pending", wanted)}`,
  );
  return { file, wt };
}

/** Commits `text` as `name` on A's branch. */
function branch(wt: string, name: string, text: string): void {
  fs.writeFileSync(path.join(wt, name), text);
  git(wt, "add", "-A");
  git(wt, "commit", "-qm", "change");
}

const dry = (file: string) => pickQueue(file, { dryRun: true });
const admitted = async (file: string): Promise<string[]> =>
  (await dry(file)).admitted.map(t => t.id);
const refusal = async (file: string): Promise<string | undefined> =>
  (await dry(file)).reasons[0]?.why;

const PARAMETERS = "cfg.json § lint.rules.max-parameters";
const COMPARISON = "cfg.json § lint.rules.negated-comparison";
/** What a branch that changes `negated-comparison` is recorded to claim: the deepest record changed. */
const CHANGED = `${COMPARISON}.max`;
const outside = async (file: string): Promise<readonly string[] | undefined> => {
  await pickQueue(file);
  return readQueue(file).lines[0]?.outside;
};

describe("overlap on a JSON file merged record by record", () => {
  it("admits a line that claims another record than the running line claims", async () => {
    const { file } = fixture(COMPARISON, PARAMETERS);
    expect(await admitted(file)).toEqual(["B"]);
  });

  it("admits a line that claims another record than the running line's branch changed", async () => {
    const { file, wt } = fixture("a.ts", PARAMETERS);
    branch(wt, "cfg.json", config(5, 2));
    expect(await admitted(file)).toEqual(["B"]);
    expect(await outside(file)).toEqual([CHANGED]);
  });

  it("holds a line that claims the record the running line's branch changed", async () => {
    const { file, wt } = fixture("a.ts", COMPARISON);
    branch(wt, "cfg.json", config(5, 2));
    expect(await refusal(file)).toBe(
      `overlaps A (touches ${COMPARISON} ~ ${CHANGED}; a record and its parent)`,
    );
  });

  it("holds two lines that claim one record", async () => {
    const { file } = fixture(PARAMETERS, PARAMETERS);
    expect(await refusal(file)).toContain("the same record");
  });

  it("holds a line that claims a record and its parent", async () => {
    const { file } = fixture("cfg.json § lint.rules", PARAMETERS);
    expect(await refusal(file)).toContain("a record and its parent");
  });

  it("keeps a bare entry the whole file, and says how to narrow it", async () => {
    const { file, wt } = fixture("a.ts", "cfg.json");
    branch(wt, "cfg.json", config(5, 2));
    expect(await refusal(file)).toBe(
      `overlaps A (touches cfg.json ~ ${CHANGED}; cfg.json is merged record by record, but a bare entry claims the whole file: name the records it edits (\`cfg.json § <key path>\`))`,
    );
  });

  it("records only the records a branch changed outside the declared one", async () => {
    const { file, wt } = fixture(PARAMETERS, "a.ts");
    branch(wt, "cfg.json", config(7, 2));
    expect(await outside(file)).toEqual([CHANGED]);
  });

  it("names an array's element by its first member", async () => {
    const { file, wt } = fixture("a.ts", "arms.json § arms[name=M-A]");
    branch(wt, "arms.json", arms(arm("M-A", "a"), arm("M-B", "b"), arm("M-C", "c")));
    expect(await admitted(file)).toEqual(["B"]);
    expect(await outside(file)).toEqual(["arms.json § arms[name=M-C]"]);
  });

  it("holds a line that claims the element a branch changed", async () => {
    const { file, wt } = fixture("a.ts", "arms.json § arms[name=M-A]");
    branch(wt, "arms.json", arms(arm("M-A", "changed"), arm("M-B", "b")));
    expect(await admitted(file)).toEqual([]);
    expect(await outside(file)).toEqual(["arms.json § arms[name=M-A].note"]);
  });

  it("claims a record that is not there yet, under a parent that is", async () => {
    const { file, wt } = fixture("a.ts", "cfg.json § lint.rules.new-rule");
    branch(wt, "cfg.json", config(5, 2));
    expect(await admitted(file)).toEqual(["B"]);
  });

  it("counts a path with no parent as the whole file", async () => {
    const { file } = fixture(COMPARISON, "cfg.json § lnit.rules.max-parameters");
    expect(await refusal(file)).toContain(
      'cfg.json has no record "lnit.rules.max-parameters", nor a parent to add it to, so the entry counts as the whole file',
    );
  });

  it("counts a branch's file that does not parse as the whole file", async () => {
    const { file, wt } = fixture("a.ts", PARAMETERS);
    branch(wt, "cfg.json", "{ not json\n");
    expect(await admitted(file)).toEqual([]);
    expect(await outside(file)).toEqual(["cfg.json"]);
  });

  it("claims nothing for a change of layout only", async () => {
    const { file, wt } = fixture("a.ts", "cfg.json");
    branch(wt, "cfg.json", JSON.stringify(JSON.parse(config(5, 1))));
    expect(await admitted(file)).toEqual(["B"]);
  });

  it("keeps the whole-file rule where the header names no record merge", async () => {
    const { file, wt } = fixture("a.ts", PARAMETERS, "");
    branch(wt, "cfg.json", config(5, 2));
    expect(await refusal(file)).toContain("cfg.json is not merged record by record");
    expect(await outside(file)).toEqual(["cfg.json"]);
  });

  it("records nothing for a file declared by a record that no land merges by record", async () => {
    const { file, wt } = fixture(PARAMETERS, "a.ts", "");
    branch(wt, "cfg.json", config(5, 2));
    expect(await outside(file)).toBeUndefined();
  });

  it("keeps the whole-file rule where the header names another driver", async () => {
    const { file } = fixture(COMPARISON, PARAMETERS, "record_merge: other\n");
    expect(await admitted(file)).toEqual([]);
  });

  it("takes record_merge: as a header key", async () => {
    const { file } = fixture(COMPARISON, PARAMETERS, "");
    expect(await admitted(file)).toEqual([]);
    await setQueueHeaderKey(file, "record_merge", ["json-record"]);
    expect(await admitted(file)).toEqual(["B"]);
    await expect(setQueueHeaderKey(file, "record_merge", ["a b"])).rejects.toThrow(
      "record_merge is a list of merge driver names",
    );
  });

  it("warns at a write about a record entry that names no record", async () => {
    const { file } = fixture("a.ts", "a.ts");
    const warned = async (touch: string): Promise<readonly string[]> =>
      (await editQueueLine(file, "B", { touches: [touch] })).warnings ?? [];
    expect(await warned("cfg.json § lint.rules.max-paramters")).toEqual([
      "touches cfg.json § lint.rules.max-paramters: no such record yet, so it is claimed as a new one",
    ]);
    expect(await warned("cfg.json § lint..rules")).toEqual([
      'touches cfg.json § lint..rules: "lint..rules" is no key path of cfg.json, so the entry counts as the whole file',
    ]);
    expect(await warned(PARAMETERS)).toEqual([]);
  });
});
