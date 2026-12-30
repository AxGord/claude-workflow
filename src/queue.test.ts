import { execFileSync } from "node:child_process";
import fs from "node:fs";
import YAML from "yaml";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addQueueLine,
  archivePath,
  archiveQueue,
  archiveAfterDays,
  formatPickSummary,
  formatArchive,
  describeQueue,
  editQueueLine,
  explainLines,
  exclusiveHoldOn,
  ignoreProbes,
  owedDueLines,
  formatMark,
  formatTask,
  markAwaiting,
  markQueue,
  parseQueue,
  pickQueue,
  planPick,
  KINDS,
  readQueue,
  resolveQueueFile,
  setQueueHeaderKey,
  formatHeaderKey,
  setQueueWindow,
  textHashOf,
  today,
} from "./queue.js";
import { kindMark } from "./map-layout.js";
import { formatQueueNext } from "./tools.js";
import { convertLine, markdownToYaml } from "./queue-convert.js";
import { stubFiles } from "./test-helpers.js";

/** The old Markdown fixtures, read as the YAML they convert to. */
const parseMd = (text: string, file: string) => parseQueue(markdownToYaml(text), file);
/** A task written as an old `ID | key: value | … | text` line. */
function taskOf(line: string): Record<string, unknown> {
  const t = convertLine(line.trim().startsWith("- [") ? line.trim() : `- [ ] ${line.trim()}`);
  if (!t) throw new Error(`not a line: ${line}`);
  const notes = t.notes.length > 0 ? { notes: t.notes } : {};
  return {
    id: t.id,
    ...(t.status !== "pending" ? { status: t.status } : {}),
    ...t.fields,
    ...notes,
  };
}
const addLine = (file: string, line: string, ...rest: [] | [object] | [object, object]) =>
  addQueueLine(file, taskOf(line), ...(rest as [object?, object?]));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A project (a `.git` dir) with its queue at `.claude/batch/q.yaml` (written as the old Markdown, converted); returns the queue path. */
function queueFile(body: string, header = "batch_size: 2"): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-queue-"));
  dirs.push(root);
  const proj = path.join(root, "proj");
  fs.mkdirSync(path.join(proj, ".git"), { recursive: true });
  fs.mkdirSync(path.join(proj, ".claude", "batch"), { recursive: true });
  stubFiles(proj, "a", "b", "c", "d", "e", "f", "g", "n", "n0", "n1", "n2", "n3");
  const file = path.join(proj, ".claude", "batch", "q.yaml");
  fs.writeFileSync(file, markdownToYaml(`# Batch: t\n${header}\n\n## Tasks\n${body}\n`));
  return file;
}

const plan = (body: string, header?: string) => planPick(readQueue(queueFile(body, header)));
const admittedIds = (body: string, header?: string) => plan(body, header).admitted.map(a => a.id);
const MARK = { pending: " ", running: ">", done: "x", failed: "!", backlog: "~" } as const;
/** Each task's status as the old one-character mark (` ` pending, `>` running, `x` done, `!` failed). */
const marks = (file: string) =>
  Object.fromEntries(readQueue(file).lines.map(l => [l.id, MARK[l.status]] as const));
/** Each task as one row `- [m] ID | key: value | … | note(from): text`, in the file's key order. */
const taskRows = (file: string) =>
  (YAML.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] }).tasks.map(
    t => {
      const parts = Object.entries(t)
        .filter(([k]) => !["id", "status", "ended", "added", "base", "text_hash"].includes(k))
        .flatMap(([k, v]) =>
          k === "notes"
            ? (v as { from: string; text: string }[]).map(n => `note(${n.from}): ${n.text}`)
            : [`${k}: ${Array.isArray(v) ? v.join(", ") : String(v)}`],
        );
      return [
        `- [${MARK[(t.status ?? "pending") as keyof typeof MARK]}] ${String(t.id)}`,
        ...parts,
      ].join(" | ");
    },
  );

describe("queue admission (parity with the picker script)", () => {
  const T = "touches: ";
  // [name, queue body, header, admitted ids]
  const cases: [string, string, string | undefined, string[]][] = [
    [
      "window = batch_size minus the [>] lines",
      `- [>] R1 | ${T}a\n- [ ] A | ${T}b\n- [ ] B | ${T}c`,
      undefined,
      ["A"],
    ],
    [
      "after: waits for [x]; a [>] or [ ] dependency blocks",
      `- [x] D | ${T}d\n- [ ] A | after: D | ${T}a\n- [ ] B | after: A | ${T}b`,
      "batch_size: 3",
      ["A"],
    ],
    [
      "after: an id-like token that names no line, or prose beside the ids, is manual",
      `- [x] D | ${T}d\n- [ ] A | after: X9 | ${T}a\n- [ ] B | after: D when ready | ${T}b`,
      undefined,
      [],
    ],
    [
      "touches: a prefix on a / boundary overlaps; a bare string prefix does not",
      `- [>] R | ${T}src/a\n- [ ] A | ${T}src/a/b.ts\n- [ ] B | ${T}src/ab, ./docs/`,
      "batch_size: 3",
      ["B"],
    ],
    [
      "touches: the running line's path under the candidate's overlaps too",
      `- [>] R | ${T}src/a/b\n- [ ] A | ${T}src/a\n- [ ] B | ${T}src/c`,
      "batch_size: 3",
      ["B"],
    ],
    [
      "touches: a line admitted earlier in the same pick blocks the next",
      `- [ ] A | ${T}src (all of it)\n- [ ] B | ${T}src/x`,
      undefined,
      ["A"],
    ],
    [
      "owner: equal or a .-prefix overlaps, even with disjoint touches",
      `- [>] R | ${T}a | owner: typer\n- [ ] A | ${T}b | owner: typer.flow\n- [ ] B | ${T}c | owner: writer`,
      "batch_size: 3",
      ["B"],
    ],
    [
      "owner: the running owner under the candidate's overlaps too",
      `- [>] R | ${T}a | owner: typer.flow\n- [ ] A | ${T}b | owner: typer\n- [ ] B | ${T}c | owner: writer`,
      "batch_size: 3",
      ["B"],
    ],
    [
      "a line without touches: overlaps everything",
      `- [>] R | ${T}a\n- [ ] A | model: opus\n- [ ] B | ${T}b`,
      "batch_size: 3",
      ["B"],
    ],
    [
      "without touches: it runs alone when nothing else does",
      `- [ ] A | model: opus\n- [ ] B | ${T}b`,
      "batch_size: 3",
      ["A"],
    ],
    [
      "⏸ in a metadata field or after: skips; ⏸ inside long prose is a mention",
      `- [ ] A | ⏸ | ${T}a\n- [ ] B | after: ⏸ | ${T}b\n- [ ] C | ${T}c | ${"x".repeat(170)} | later ⏸ mentioned`,
      "batch_size: 3",
      ["C"],
    ],
    [
      "model — is a parent-run line",
      `- [ ] A | model: — | ${T}a\n- [ ] B | model: sonnet | ${T}b`,
      undefined,
      ["B"],
    ],
    [
      "[x] / [!] lines are neither running nor pending",
      `- [x] A\n- [!] B\n- [ ] C`,
      undefined,
      ["C"],
    ],
  ];
  it.each(cases)("%s", (_name, body, header, expected) => {
    expect(admittedIds(body, header)).toEqual(expected);
  });

  it("exit codes: 0 admitted, 10 wait for a running line, 11 done", () => {
    expect(plan(`- [ ] A | ${"touches: a"}`).code).toBe(0);
    expect(plan(`- [>] R\n- [ ] A | touches: a`).code).toBe(10);
    expect(plan(`- [x] R\n- [ ] A | after: B | touches: a\n- [!] B`).code).toBe(11);
  });

  it("the reasons name why each pending line waits", () => {
    const r = plan(`- [>] R | touches: a\n- [ ] A | touches: a/b\n- [ ] B | after: R | touches: b`);
    expect(r.reasons).toEqual([
      { id: "A", why: "overlaps R (touches a/b ~ a)" },
      { id: "B", why: "after: R (running)" },
    ]);
  });

  it("an admitted line carries model, effort, repo and its free text", () => {
    const r = plan(`- [ ] A | model: sonnet | effort: medium | touches: a | Do the thing. |`);
    expect(r.admitted).toHaveLength(1);
    const a = r.admitted[0];
    expect([a.id, a.model, a.effort, a.text]).toEqual(["A", "sonnet", "medium", "Do the thing."]);
    expect(path.basename(a.repo)).toBe("proj");
    const d = plan(`- [ ] A | touches: a | text`).admitted[0];
    expect([d.model, d.effort]).toEqual(["opus", "-"]);
  });
});

describe("queue repo:", () => {
  it("absolute path; a name via base: or beside the project; an unknown name is not admitted", () => {
    const file = queueFile(
      [
        "- [ ] A | repo: /abs/x | touches: a",
        "- [ ] B | repo: lib | touches: b",
        "- [ ] C | repo: sib | touches: c",
        "- [ ] D | repo: nowhere | touches: d",
      ].join("\n"),
      "batch_size: 4\nbase: /src/lib=abc123",
    );
    fs.mkdirSync(path.join(path.dirname(file), "..", "..", "..", "sib"));
    const r = planPick(readQueue(file));
    expect(Object.fromEntries(r.admitted.map(a => [a.id, a.repo]))).toEqual({
      A: path.resolve("/abs/x"),
      B: "/src/lib",
      C: path.join(path.dirname(file), "..", "..", "..", "sib"),
    });
    expect(r.reasons).toEqual([{ id: "D", why: 'repo: "nowhere" resolves to no directory' }]);
  });
});

describe("queue overlap: files, exclusive:, repos", () => {
  const T = "touches: ";
  const FILES = "batch_size: 5\noverlap: files";
  // [name, queue body, header, admitted ids]
  const cases: [string, string, string, string[]][] = [
    [
      "default (no overlap:) is paths: a directory entry still blocks what lies under it",
      `- [>] R | ${T}src/q\n- [ ] A | ${T}src/q/Foo.hx\n- [ ] B | ${T}src/q/sub\n- [ ] C | ${T}src/z`,
      "batch_size: 5",
      ["C"],
    ],
    [
      "overlap: paths reads as the default",
      `- [>] R | ${T}src/q\n- [ ] A | ${T}src/q/Foo.hx\n- [ ] B | ${T}src/z`,
      "batch_size: 5\noverlap: paths",
      ["B"],
    ],
    [
      "files: a directory entry is a hint and conflicts with nothing",
      `- [>] R | ${T}src/q\n- [ ] A | ${T}src/q/Foo.hx\n- [ ] B | ${T}src\n- [ ] C | ${T}src/q, docs`,
      FILES,
      ["A", "B", "C"],
    ],
    [
      "files: a glob entry is a hint even when its last segment holds a dot",
      `- [>] R | ${T}src/f/Doc*, src/*.hx\n- [ ] A | ${T}src/f/Doc.hx\n- [ ] B | ${T}src/x.hx`,
      FILES,
      ["A", "B"],
    ],
    [
      "files: the same file conflicts (dotfiles and root files are files), another file does not",
      `- [>] R | ${T}src/q/Foo.hx, .gitattributes\n- [ ] A | ${T}src/q/Foo.hx\n- [ ] B | ${T}./.gitattributes\n- [ ] C | ${T}src/q/Bar.hx, hxformat.json`,
      FILES,
      ["C"],
    ],
    [
      "files: a line admitted earlier in the same pick blocks the next on one file",
      `- [ ] A | ${T}hxformat.json, src\n- [ ] B | ${T}hxformat.json\n- [ ] C | ${T}src/c.hx`,
      FILES,
      ["A", "C"],
    ],
    [
      "files: owner: still conflicts with disjoint touches",
      `- [>] R | ${T}src/a | owner: typer\n- [ ] A | ${T}src/a | owner: typer.flow\n- [ ] B | ${T}src/a | owner: writer`,
      FILES,
      ["B"],
    ],
    [
      "files: a line without touches: still overlaps everything",
      `- [>] R | ${T}src/a\n- [ ] A | model: opus\n- [ ] B | ${T}src/b`,
      FILES,
      ["B"],
    ],
    [
      "exclusive: a running exclusive line blocks every line (files mode)",
      `- [>] R | ${T}src/a | exclusive: yes\n- [ ] A | ${T}docs/x.md`,
      FILES,
      [],
    ],
    [
      "exclusive: waits for every running line and holds its repo: the line after it waits too (paths mode)",
      `- [>] R | ${T}a\n- [ ] A | ${T}b | exclusive: rename\n- [ ] B | ${T}c`,
      "batch_size: 5",
      [],
    ],
    [
      "exclusive: admitted alone, then nothing joins it in the same pick",
      `- [ ] A | ${T}a | exclusive: yes\n- [ ] B | ${T}b`,
      FILES,
      ["A"],
    ],
    [
      "exclusive: — (or empty) is not exclusive",
      `- [>] R | ${T}a\n- [ ] A | ${T}b | exclusive: —`,
      FILES,
      ["A"],
    ],
  ];
  it.each(cases)("%s", (_name, body, header, expected) => {
    expect(admittedIds(body, header)).toEqual(expected);
  });

  describe("exclusive hold (ENG-EXCLUSIVE-HOLDS-REPO)", () => {
    const OTHER = "/tmp/wf-other-repo";
    const pick = (tasks: string, header = "batch_size: 5") =>
      planPick(parseQueue(`${header}\ntasks:\n${tasks}`, "/tmp/hold-proj/.claude/batch/q.yaml"));
    const t = (id: string, extra = "", status = "pending") =>
      `  - {id: ${id}, status: ${status}, touches: [${id.toLowerCase()}], repo: /tmp/wf-repo${extra}}\n`;
    const tOther = (id: string, status = "pending") =>
      `  - {id: ${id}, status: ${status}, touches: [${id.toLowerCase()}], repo: ${OTHER}}\n`;
    const four = ["R1", "R2", "R3", "R4"].map(id => t(id, "", "running")).join("");

    it("a window of 5 with 4 running same-repo lines admits only other-repo lines until they end, then the exclusive", () => {
      const tasks = four + t("E", ", exclusive: true") + t("S") + tOther("O");
      const r = pick(tasks);
      expect(r.admitted.map(a => a.id)).toEqual(["O"]);
      expect(r.reasons).toEqual([
        { id: "E", why: "overlaps R1 (exclusive E)" },
        { id: "S", why: "held for exclusive E" },
      ]);
      const ended = ["R1", "R2", "R3", "R4"].map(id => t(id, "", "done")).join("");
      expect(
        pick(ended + t("E", ", exclusive: true") + t("S") + tOther("O")).admitted.map(a => a.id),
      ).toEqual(["E", "O"]);
    });

    it("the same queue with exclusive_hold: no admits the line beside the running ones (today's behaviour)", () => {
      const tasks = four + t("E", ", exclusive: true") + t("S") + tOther("O");
      expect(pick(tasks, "batch_size: 5\nexclusive_hold: no").admitted.map(a => a.id)).toEqual([
        "S",
      ]);
      const one = t("R1", "", "running") + t("E", ", exclusive: true") + t("S");
      expect(pick(one, "batch_size: 5").admitted).toEqual([]);
      const off = pick(one, "batch_size: 5\nexclusive_hold: no");
      expect(off.admitted.map(a => a.id)).toEqual(["S"]);
      expect(off.reasons.map(x => x.why)).toEqual(["overlaps R1 (exclusive E)"]);
      expect(pick(one, "batch_size: 5\nexclusive_hold: yes").admitted).toEqual([]);
    });

    it("holds only the lines after it in priority order; a higher-priority line is admitted", () => {
      const r = pick(
        t("R1", "", "running") +
          t("L") +
          t("E", ", exclusive: true") +
          t("H", ", priority: high") +
          t("S"),
      );
      expect(r.admitted.map(a => a.id)).toEqual(["H", "L"]);
      expect(r.reasons).toEqual([
        { id: "E", why: "overlaps R1 (exclusive E)" },
        { id: "S", why: "held for exclusive E" },
      ]);
    });

    it("a waiting line that is not otherwise admissible holds nothing (after:, parked, parent-run)", () => {
      const run = t("R1", "", "running");
      for (const extra of [", after: [NOPE]", ", parked: true", ", model: —"]) {
        const r = pick(run + t("E", `, exclusive: true${extra}`) + t("S"));
        expect(r.admitted.map(a => a.id)).toEqual(["S"]);
      }
    });

    it("an exclusive line with no running line of its repo is admitted, and holds nothing beside another repo's running line", () => {
      const r = pick(tOther("R", "running") + t("E", ", exclusive: true") + t("S"));
      expect(r.admitted.map(a => a.id)).toEqual(["E"]);
    });

    it("a hand mark to running ignores the hold", () => {
      const q = parseQueue(
        `batch_size: 5\ntasks:\n${t("R1", "", "running") + t("E", ", exclusive: true") + t("S")}`,
        "/tmp/hold-proj/.claude/batch/q.yaml",
      );
      expect(planPick(q, { only: "S" }).admitted.map(a => a.id)).toEqual(["S"]);
    });

    it("--explain names the hold and the summary prints it", () => {
      const r = pick(t("R1", "", "running") + t("E", ", exclusive: true") + t("S"));
      expect(formatQueueNext({ ...r, dryRun: true }, true)).toContain("S: held for exclusive E");
    });
  });

  describe("breaking:", () => {
    const pick = (tasks: string) =>
      planPick(parseQueue(`batch_size: 5\ntasks:\n${tasks}`, "/tmp/q.yaml"));
    const t = (id: string, extra = "", status = "pending") =>
      `  - {id: ${id}, status: ${status}, touches: [${id.toLowerCase()}]${extra}}\n`;
    it("is admitted into an empty window and nothing joins it in the same pick", () => {
      const r = pick(t("A", ", breaking: true") + t("B"));
      expect(r.admitted.map(a => a.id)).toEqual(["A"]);
      expect(r.reasons[0]?.why).toMatch(/breaking A runs alone/);
    });
    it("waits for a running line, whatever its position", () => {
      const r = pick(t("R", "", "running") + t("A", ", breaking: true"));
      expect(r.admitted).toEqual([]);
      expect(r.reasons[0]?.why).toMatch(/window not empty/);
    });
    it("waits behind lines admitted earlier in the same pick", () => {
      const r = pick(t("B") + t("A", ", breaking: true"));
      expect(r.admitted.map(a => a.id)).toEqual(["B"]);
    });
    it("a running breaking line admits nothing", () => {
      const r = pick(t("R", ", breaking: true", "running") + t("A"));
      expect(r.admitted).toEqual([]);
    });
    it("must be true or false", () => {
      expect(() => pick(t("A", ", breaking: maybe"))).toThrow(/breaking/);
    });
  });

  it("the reasons name an exclusive line and a file overlap", () => {
    const r = plan(
      `- [>] R | ${T}a.ts | exclusive: yes\n- [ ] A | ${T}b`,
      "batch_size: 3\noverlap: files",
    );
    expect(r.reasons).toEqual([{ id: "A", why: "overlaps R (exclusive R)" }]);
    const f = plan(`- [>] R | ${T}src/a.ts, src\n- [ ] A | ${T}src/a.ts`, FILES);
    expect(f.reasons).toEqual([{ id: "A", why: "overlaps R (touches src/a.ts ~ src/a.ts)" }]);
    const text = formatQueueNext({ ...r, dryRun: true }, true);
    expect(text).toContain("A: overlaps R (exclusive R)");
  });

  it.each(["paths", "files"])(
    "%s: touches: compare only within one repo; owner: compares across repos",
    mode => {
      const file = queueFile(
        [
          "- [>] R | repo: /abs/engine | touches: src/queue.ts",
          "- [ ] A | touches: src",
          "- [ ] B | repo: /abs/engine | touches: src/queue.ts",
          "- [ ] C | repo: /abs/other | touches: src/queue.ts | owner: q",
          "- [ ] D | repo: /abs/third | touches: x | owner: q.admit",
        ].join("\n"),
        `batch_size: 5\noverlap: ${mode}`,
      );
      const r = planPick(readQueue(file));
      expect(r.admitted.map(a => a.id)).toEqual(["A", "C"]);
      expect(r.reasons).toEqual([
        { id: "B", why: "overlaps R (touches src/queue.ts ~ src/queue.ts)" },
        { id: "D", why: "overlaps C (owner q.admit)" },
      ]);
    },
  );

  it("one repo spelled two ways (absent repo: and its absolute path) is still one repo", () => {
    const file = queueFile(`- [ ] A | touches: src/a.ts`, "batch_size: 3");
    const proj = path.resolve(path.dirname(file), "..", "..");
    fs.appendFileSync(file, `  - id: B\n    repo: ${proj}\n    touches: [src/a.ts]\n`);
    const r = planPick(readQueue(file));
    expect(r.admitted.map(a => a.id)).toEqual(["A"]);
    expect(r.reasons).toEqual([{ id: "B", why: "overlaps A (touches src/a.ts ~ src/a.ts)" }]);
  });

  it("an overlap: value that is neither paths nor files refuses the pick only; a # comment is allowed", async () => {
    const bad = parseMd("# x\nbatch_size: 1\noverlap: file\n## Tasks\n", "q");
    expect(bad.overlap).toBe("paths");
    expect(() => planPick(bad)).toThrow(/overlap: "file" is not one of paths, files/);
    expect(parseMd("# x\nbatch_size: 1\noverlap: files  # why\n## Tasks\n", "q").overlap).toBe(
      "files",
    );
    expect(parseMd("# x\nbatch_size: 1\n## Tasks\n", "q").overlap).toBe("paths");
    // The running lines are not stranded: marks, edits and the pause still go through the engine.
    const file = queueFile(
      `- [>] R | touches: a\n- [ ] A | touches: b`,
      "batch_size: 2\noverlap: file",
    );
    await expect(pickQueue(file)).rejects.toThrow(/overlap: "file"/);
    await expect(pickQueue(file, { dryRun: true })).rejects.toThrow(/overlap: "file"/);
    await markQueue(file, "R", "done", "landed");
    await editQueueLine(file, "A", { exclusive: "yes" });
    await setQueueWindow(file, 0, "typo in the header");
    expect(marks(file)).toEqual({ R: "x", A: " " });
    expect(readQueue(file).batchSize).toBe(0);
    // A bad overlap: header refuses the pick only: a hand mark still goes through.
    await markQueue(file, "A", "running");
    expect(marks(file)).toEqual({ R: "x", A: ">" });
  });

  it("files: an existing dotless file is a file; a missing dotless path or an existing dotted directory is a hint", () => {
    const file = queueFile(
      [
        "- [>] R | touches: Makefile, bin/hxq, lib.d",
        "- [ ] A | touches: Makefile",
        "- [ ] B | touches: bin/hxq",
        "- [ ] C | touches: lib.d",
      ].join("\n"),
      "batch_size: 5\noverlap: files",
    );
    const proj = path.resolve(path.dirname(file), "..", "..");
    fs.writeFileSync(path.join(proj, "Makefile"), "all:\n");
    fs.mkdirSync(path.join(proj, "lib.d"));
    const r = planPick(readQueue(file));
    expect(r.admitted.map(a => a.id)).toEqual(["B", "C"]);
    expect(r.reasons).toEqual([{ id: "A", why: "overlaps R (touches Makefile ~ Makefile)" }]);
    // Once it exists, a dotless path is a file too.
    fs.mkdirSync(path.join(proj, "bin"));
    fs.writeFileSync(path.join(proj, "bin", "hxq"), "");
    expect(planPick(readQueue(file)).admitted.map(a => a.id)).toEqual(["C"]);
  });

  it("a line without touches: overlaps only its own repo; exclusive: stays in its repo, owner: reaches every repo", () => {
    const r = plan(
      [
        "- [>] R | repo: /abs/engine | touches: src/queue.ts",
        "- [ ] A | model: opus",
        "- [ ] B | repo: /abs/engine | model: opus",
        "- [ ] C | repo: /abs/other | touches: x | exclusive: yes",
      ].join("\n"),
      "batch_size: 5",
    );
    expect(r.admitted.map(a => a.id)).toEqual(["A", "C"]);
    expect(r.reasons).toEqual([{ id: "B", why: "overlaps R (no touches:)" }]);
  });

  it("queue_add and queue_edit take exclusive: as a field", async () => {
    const file = queueFile(`- [ ] A | touches: a`);
    await addLine(file, "B | difficulty: 3 | touches: b | exclusive: yes | Move the tree.");
    expect(readQueue(file).lines.find(l => l.id === "B")?.meta.exclusive).toBe("yes");
    await editQueueLine(file, "A", { exclusive: true });
    expect(readQueue(file).lines.find(l => l.id === "A")?.meta.exclusive).toBe("yes");
    await editQueueLine(file, "A", { exclusive: "no" });
    expect(readQueue(file).lines.find(l => l.id === "A")?.meta.exclusive).toBeUndefined();
  });
});

describe("queue workflow:", () => {
  it("names the line's own task workflow; absent or `—` = none; a name that is not one word keeps the line out", () => {
    const r = plan(
      [
        "- [ ] A | workflow: engine-task | touches: a | Do A. |",
        "- [ ] B | workflow: — | touches: b",
        "- [ ] C | touches: c",
        "- [ ] D | workflow: two words | touches: d",
      ].join("\n"),
      "batch_size: 4",
    );
    expect(r.admitted.map(a => [a.id, a.workflow])).toEqual([
      ["A", "engine-task"],
      ["B", undefined],
      ["C", undefined],
    ]);
    expect(r.admitted[0].text).toBe("Do A.");
    expect(r.reasons).toEqual([{ id: "D", why: 'workflow: "two words" is not a workflow name' }]);
    const text = formatQueueNext({ ...r, dryRun: true }, false);
    expect(text).toContain("WOULD ADMIT A | model: opus | effort: - | repo: ");
    expect(text).toMatch(/WOULD ADMIT A \|.*\| workflow: engine-task \| kind: feature\n/);
    expect(text).not.toMatch(/WOULD ADMIT C \|.*workflow/);
  });
});

describe("queue difficulty:", () => {
  it("carries 1..10 to the pick (exec column, queue_next text); `-` = none; anything else keeps the line out", () => {
    const r = plan(
      [
        "- [ ] A | difficulty: 7 | touches: a | Do A. |",
        "- [ ] B | difficulty: - | touches: b",
        "- [ ] C | touches: c",
        "- [ ] D | difficulty: 11 | touches: d",
        "- [ ] E | difficulty: hard | touches: e",
      ].join("\n"),
      "batch_size: 5",
    );
    expect(r.admitted.map(a => [a.id, a.difficulty])).toEqual([
      ["A", 7],
      ["B", undefined],
      ["C", undefined],
    ]);
    expect(r.reasons).toEqual([
      { id: "D", why: 'difficulty "11" is not a whole number 1..10' },
      { id: "E", why: 'difficulty "hard" is not a whole number 1..10' },
    ]);
    expect(formatTask(r.admitted[0])).toBe(`A\topus\t-\t${r.admitted[0].repo}\t-\t7\tfeature`);
    expect(formatTask(r.admitted[2])).toMatch(/\t-\t-\tfeature$/);
    const text = formatQueueNext({ ...r, dryRun: true }, false);
    expect(text).toMatch(/WOULD ADMIT A \|.*\| difficulty: 7 \| kind: feature\n/);
    expect(text).not.toMatch(/WOULD ADMIT C \|.*difficulty/);
  });

  it("queue_add and queue_edit accept 1..10 and refuse anything else", async () => {
    const file = queueFile("- [ ] A | touches: a");
    await addLine(file, "B | difficulty: 3 | touches: b");
    await expect(addLine(file, "C | difficulty: 0 | touches: c")).rejects.toThrow(
      'C: difficulty "0" is not a whole number 1..10',
    );
    await editQueueLine(file, "A", { difficulty: "10" });
    await expect(editQueueLine(file, "A", { difficulty: "2.5" })).rejects.toThrow(
      'A: difficulty "2.5" is not a whole number 1..10',
    );
    expect(taskRows(file)).toEqual([
      "- [ ] A | difficulty: 10 | touches: a",
      "- [ ] B | difficulty: 3 | touches: b",
    ]);
  });

  const REQUIRED = "difficulty: <1-10> is required on a pending line";

  it("queue_add refuses a pending line with no difficulty, naming the id; backlog, parked and model: — need none", async () => {
    const file = queueFile("- [ ] A | difficulty: 2 | touches: a");
    const before = fs.readFileSync(file, "utf8");
    await expect(addLine(file, "B | touches: b")).rejects.toThrow(`B: ${REQUIRED}`);
    await expect(addQueueLine(file, { id: "B", difficulty: "-", touches: "b" })).rejects.toThrow(
      `B: ${REQUIRED}`,
    );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    await addQueueLine(file, { id: "C", status: "backlog", touches: "c" });
    await addQueueLine(file, { id: "D", parked: true, touches: "d" });
    await addQueueLine(file, { id: "E", model: "—", touches: "e" });
    expect(readQueue(file).lines.map(l => l.id)).toEqual(["A", "C", "D", "E"]);
  });

  it("queue_edit refuses an edit that leaves a pending line with no difficulty, and one that does not change a line written before the rule", async () => {
    const file = queueFile(
      "- [ ] A | difficulty: 2 | touches: a\n- [ ] P ⏸ | touches: p\n- [ ] M | model: — | touches: m\n- [ ] L | touches: l",
    );
    await expect(editQueueLine(file, "A", { difficulty: "" })).rejects.toThrow(`A: ${REQUIRED}`);
    await expect(editQueueLine(file, "A", { difficulty: "-" })).rejects.toThrow(`A: ${REQUIRED}`);
    await expect(editQueueLine(file, "P", { parked: "no" })).rejects.toThrow(`P: ${REQUIRED}`);
    await expect(editQueueLine(file, "M", { model: "sonnet" })).rejects.toThrow(`M: ${REQUIRED}`);
    expect(readQueue(file).lines.find(l => l.id === "A")?.meta.difficulty).toBe("2");
    await editQueueLine(file, "P", { parked: "no", difficulty: 3 });
    await editQueueLine(file, "M", { model: "sonnet", difficulty: 3 });
    // a line already without one stays editable: the refusal is on the write that makes it so
    await editQueueLine(file, "L", { model: "haiku" }, "a note");
    expect(readQueue(file).lines.find(l => l.id === "L")?.meta.model).toBe("haiku");
  });

  it("queue_mark promoted refuses a backlog line with no difficulty and leaves it backlog", async () => {
    const file = queueFile("- [ ] A | touches: a\n- [ ] B | difficulty: 4 | touches: b");
    await markQueue(file, "A", "shelved");
    await markQueue(file, "B", "shelved");
    await expect(markQueue(file, "A", "promoted")).rejects.toThrow(`A: ${REQUIRED}`);
    await markQueue(file, "B", "promoted");
    expect(marks(file)).toEqual({ A: "~", B: " " });
  });
});

describe("queue kind:", () => {
  it("bug, feature and research reach the pick and queue_next; absent or `-` reads as feature; anything else keeps the line out", () => {
    const r = plan(
      [
        "- [ ] A | kind: bug | touches: a",
        "- [ ] B | kind: feature | touches: b",
        "- [ ] C | kind: research | touches: c",
        "- [ ] D | touches: d",
        "- [ ] E | kind: - | touches: e",
        "- [ ] F | kind: chore | touches: f",
      ].join("\n"),
      "batch_size: 9",
    );
    expect(r.admitted.map(a => [a.id, a.kind])).toEqual([
      ["A", "bug"],
      ["B", "feature"],
      ["C", "research"],
      ["D", "feature"],
      ["E", "feature"],
    ]);
    expect(r.reasons).toEqual([
      { id: "F", why: 'kind: "chore" is not one of bug, feature, research' },
    ]);
    expect(formatTask(r.admitted[0])).toMatch(/\t-\t-\tbug$/);
    expect(formatTask(r.admitted[3])).toMatch(/\t-\t-\tfeature$/);
    const text = formatQueueNext({ ...r, dryRun: true }, false);
    expect(text).toMatch(/WOULD ADMIT A \|.*\| kind: bug\n/);
    expect(text).toMatch(/WOULD ADMIT C \|.*\| kind: research\n/);
    expect(text).toMatch(/WOULD ADMIT D \|.*\| kind: feature\n/);
  });

  it("queue_add and queue_edit accept the three values and refuse anything else", async () => {
    const file = queueFile("- [ ] A | touches: a");
    await addLine(file, "B | difficulty: 3 | kind: bug | touches: b");
    await expect(addLine(file, "C | difficulty: 3 | kind: chore | touches: c")).rejects.toThrow(
      'C: kind: "chore" is not one of bug, feature, research',
    );
    await editQueueLine(file, "A", { kind: "research" });
    await expect(editQueueLine(file, "A", { kind: "x" })).rejects.toThrow(
      'A: kind: "x" is not one of bug, feature, research',
    );
    expect(taskRows(file)).toEqual([
      "- [ ] A | kind: research | touches: a",
      "- [ ] B | difficulty: 3 | kind: bug | touches: b",
    ]);
  });
});

describe("queue priority:", () => {
  it("a high line far down is admitted before a normal one on top; equal priorities keep file order", () => {
    const r = plan(
      [
        "- [ ] A | touches: a",
        "- [ ] B | touches: b",
        "- [ ] C | priority: low | touches: c",
        "- [ ] D | priority: high | touches: d",
        "- [ ] E | priority: urgent | touches: e",
        "- [ ] F | priority: high | touches: f",
      ].join("\n"),
      "batch_size: 4",
    );
    expect(r.admitted.map(a => [a.id, a.priority])).toEqual([
      ["E", "urgent"],
      ["D", "high"],
      ["F", "high"],
      ["A", undefined],
    ]);
    expect(r.reasons.map(x => x.id)).toEqual(["B", "C"]);
    expect(formatQueueNext({ ...r, dryRun: true }, false)).toMatch(
      /WOULD ADMIT D \|.*\| priority: high\n/,
    );
  });

  it("queue_add and queue_edit accept the four values and refuse anything else", async () => {
    const file = queueFile("- [ ] A | touches: a");
    await addLine(file, "B | difficulty: 3 | priority: high | touches: b");
    await expect(addLine(file, "C | difficulty: 3 | priority: soon | touches: c")).rejects.toThrow(
      'C: priority: "soon" is not one of urgent, high, normal, low',
    );
    await editQueueLine(file, "A", { priority: "low" });
    await expect(editQueueLine(file, "A", { priority: "x" })).rejects.toThrow(/not one of/);
  });
});

describe("queue pause (batch_size: 0)", () => {
  it("admits nothing; 12 when nothing runs, 10 while a line still runs; the comment is shown", () => {
    const header = "batch_size: 0  # пауза: машина занята, было 4";
    const idle = plan(`- [ ] A | touches: a`, header);
    expect(idle.admitted).toEqual([]);
    expect(idle.code).toBe(12);
    expect(idle.batchComment).toBe("пауза: машина занята, было 4");
    const text = formatQueueNext({ ...idle, dryRun: false }, true);
    expect(text).toContain("window 0 — paused: пауза: машина занята, было 4");
    expect(text).toContain("A: paused (batch_size 0)");
    expect(plan(`- [>] R | touches: r\n- [ ] A | touches: a`, header).code).toBe(10);
  });

  it("a task key this server does not know reads, picks, marks and round-trips, and is named", async () => {
    const file = queueFile("- [ ] A | touches: a");
    const doc = YAML.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
    doc.tasks[0].future = "x";
    fs.writeFileSync(file, YAML.stringify(doc));
    expect(readQueue(file).lines[0].unknownKeys).toEqual(["future"]);
    expect(admittedIds("- [ ] B")).toEqual(["B"]);
    const dry = await pickQueue(file, { dryRun: true });
    expect(dry.admitted.map(a => a.id)).toEqual(["A"]);
    expect(formatQueueNext(dry, false)).toContain(
      "unknown key future on A: ignored by this server",
    );
    const r = await markQueue(file, "A", "running");
    expect(formatMark(r)).toContain("unknown key future on A: ignored by this server");
    expect(fs.readFileSync(file, "utf8")).toContain("future: x");
    await expect(addQueueLine(file, { id: "C", future: "y" })).rejects.toThrow(
      'unknown key "future"',
    );
  });

  it("a header without batch_size, a bad tasks: list or a bad task is an error", () => {
    expect(() => parseQueue("batch_size: n\ntasks: []\n", "q")).toThrow(/batch_size/);
    expect(() => parseQueue("tasks: []\n", "q")).toThrow(/batch_size/);
    expect(() => parseQueue("batch_size: 1\ntasks: {}\n", "q")).toThrow(/tasks: is a list/);
    expect(() => parseQueue("batch_size: 1\ntasks:\n  - id: A\n    status: open\n", "q")).toThrow(
      /status "open"/,
    );
    expect(() => parseQueue("batch_size: 1\ntasks:\n  - id: A\n  - id: A\n", "q")).toThrow(/twice/);
    expect(() => parseQueue("batch_size: [1\n", "q")).toThrow(/not YAML/);
  });
});

describe("queue writes", () => {
  it("a pick marks the admitted lines [>] and changes nothing else; dry run writes nothing", async () => {
    const file = queueFile(`- [ ] A | touches: a | text one |\n- [ ] B | after: A | touches: b`);
    const before = fs.readFileSync(file, "utf8");
    const dry = await pickQueue(file, { dryRun: true });
    expect(dry.admitted.map(a => a.id)).toEqual(["A"]);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    await pickQueue(file);
    expect(fs.readFileSync(file, "utf8")).toBe(
      before.replace("- id: A\n    status: pending", "- id: A\n    status: running"),
    );
  });

  it("queue_mark moves only from the expected status; a note goes to notes:", async () => {
    const file = queueFile(`- [>] A | touches: a\n- [ ] B | touches: b`);
    await expect(markQueue(file, "B", "done")).rejects.toThrow("B is pending, expected running");
    await expect(markQueue(file, "Z", "done")).rejects.toThrow("no task Z");
    await expect(markQueue(file, "A;rm", "done")).rejects.toThrow("refused task id");
    expect(await markQueue(file, "A", "done", "LANDED abc")).toEqual({
      id: "A",
      from: "running",
      to: "done",
    });
    await markQueue(file, "B", "running");
    await markQueue(file, "B", "released");
    expect(taskRows(file)).toEqual([
      "- [x] A | touches: a | note(mark): LANDED abc",
      "- [ ] B | touches: b",
    ]);
    await markQueue(file, "B", "shelved");
    expect(planPick(readQueue(file)).pending).toBe(0);
    await expect(markQueue(file, "B", "promoted")).rejects.toThrow(
      "B: difficulty: <1-10> is required on a pending line",
    );
    await editQueueLine(file, "B", { difficulty: 4 });
    await markQueue(file, "B", "promoted");
    await markQueue(file, "B", "running");
    await markQueue(file, "B", "failed");
    expect(marks(file)).toEqual({ A: "x", B: "!" });
  });

  it("queue_mark running refuses a line the picker would not admit; force marks it and notes the reason", async () => {
    const file = queueFile(
      `- [>] R | touches: a/b\n- [ ] O | touches: a/b/c\n- [ ] W | after: Z | touches: w\n- [ ] P ⏸ | touches: p\n- [ ] OK | touches: ok`,
    );
    await expect(markQueue(file, "O", "running")).rejects.toThrow(
      "O would not be admitted: overlaps R",
    );
    await expect(markQueue(file, "W", "running")).rejects.toThrow(
      "W would not be admitted: after:",
    );
    await expect(markQueue(file, "P", "running")).rejects.toThrow(
      "P would not be admitted: parked",
    );
    expect(marks(file)).toEqual({ R: ">", O: " ", W: " ", P: " ", OK: " " });
    await markQueue(file, "OK", "running");
    await markQueue(file, "O", "running", undefined, { force: "disjoint in fact" });
    const o = readQueue(file).lines.find(l => l.id === "O");
    expect(o?.status).toBe("running");
    expect(o?.notes[0]?.text).toContain("forced running over: overlaps R");
    expect(o?.notes[0]?.text).toContain("disjoint in fact");
  });

  it("queue_mark running ignores a pause and model —, refuses exclusive and breaking lines", async () => {
    const paused = queueFile(`- [ ] A | model: — | touches: a`, "batch_size: 0");
    await markQueue(paused, "A", "running");
    expect(marks(paused)).toEqual({ A: ">" });
    const ex = queueFile(`- [>] R | touches: r\n- [ ] E | touches: e | exclusive: yes`);
    await expect(markQueue(ex, "E", "running")).rejects.toThrow("E would not be admitted");
    const br = queueFile(`- [>] R | touches: r\n- [ ] B | touches: b`);
    await editQueueLine(br, "B", { breaking: "true" });
    await expect(markQueue(br, "B", "running")).rejects.toThrow(/breaking: window not empty/);
  });

  it("a note is data: `|`, `key:`, ⏸ and line breaks stay text and touch no field", async () => {
    const file = queueFile(`- [>] A | touches: a`);
    await markQueue(file, "A", "done", "x | touches: b\nafter: B ⏸", { from: "driver" });
    const a = readQueue(file).lines[0];
    expect(a.meta).toEqual({ touches: "a", ended: today() });
    expect(a.paused).toBe(false);
    expect(a.notes).toEqual([
      {
        from: "driver",
        date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) as unknown,
        text: "x | touches: b\nafter: B ⏸",
      },
    ]);
  });

  it("a hand edit made between the read and the write is kept: the pick plans again", async () => {
    const file = queueFile(`- [ ] A | touches: a`);
    const real = fs.readFileSync;
    let reads = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor, o?: never) => {
      const text = real(p, o);
      if (p === file && ++reads === 1)
        fs.appendFileSync(file, "  - id: HAND\n    status: pending\n    touches: [h]\n");
      return text;
    }) as typeof fs.readFileSync);
    const r = await pickQueue(file);
    expect(reads).toBeGreaterThan(2);
    expect(r.admitted.map(a => a.id)).toEqual(["A", "HAND"]);
    expect(marks(file)).toEqual({ A: ">", HAND: ">" });
  });

  it("a dead holder's lock (stale mtime) is taken over", async () => {
    const file = queueFile(`- [ ] A | touches: a`);
    fs.mkdirSync(`${file}.lock`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    expect((await pickQueue(file)).admitted.map(a => a.id)).toEqual(["A"]);
  });

  it("parallel picks never admit one line twice", async () => {
    const body = Array.from({ length: 6 }, (_, i) => `- [ ] T${i} | touches: d${i}`).join("\n");
    const file = queueFile(body, "batch_size: 4");
    const results = await Promise.all(Array.from({ length: 5 }, () => pickQueue(file)));
    const ids = results.flatMap(r => r.admitted.map(a => a.id));
    expect(ids.sort()).toEqual(["T0", "T1", "T2", "T3"]);
    expect(Object.values(marks(file)).filter(m => m === ">")).toHaveLength(4);
  });

  it("waits for a lock directory beside the queue (the picker script's lock) to go", async () => {
    const file = queueFile(`- [ ] A | touches: a`);
    fs.mkdirSync(`${file}.lock`);
    let done = false;
    const pick = pickQueue(file).then(r => {
      done = true;
      return r;
    });
    await new Promise(r => setTimeout(r, 150));
    expect(done).toBe(false);
    expect(marks(file).A).toBe(" ");
    fs.rmdirSync(`${file}.lock`);
    expect((await pick).admitted.map(a => a.id)).toEqual(["A"]);
  });
});

describe("queue line writes (queue_add / queue_edit / queue_header)", () => {
  it("add: last, after_id / before_id; a backlog task; comments and order of the file stay", async () => {
    const file = queueFile(`- [ ] A | touches: a\n- [x] B | touches: b`);
    fs.writeFileSync(file, `# the queue\n${fs.readFileSync(file, "utf8")}# trailing comment\n`);
    const c = await addLine(file, "C | difficulty: 3 | touches: c | brief |");
    expect(c.id).toBe("C");
    expect(fs.readFileSync(file, "utf8").split("\n")[c.lineNo - 1]).toBe("  - id: C");
    await addLine(file, "- [ ] D | difficulty: 3 | after: B | touches: d |", { after: "A" });
    await addLine(file, "E | difficulty: 3 | touches: e | owner: x", { before: "A" });
    await addQueueLine(file, {
      id: "F",
      status: "backlog",
      touches: "f",
      text: "later",
      notes: [{ from: "user", date: "2026-01-02", text: "kept date" }, { text: "today" }],
    });
    expect(taskRows(file)).toEqual([
      "- [ ] E | difficulty: 3 | touches: e | owner: x",
      "- [ ] A | touches: a",
      "- [ ] D | difficulty: 3 | after: B | touches: d",
      "- [x] B | touches: b",
      "- [ ] C | difficulty: 3 | touches: c | text: brief",
      "- [~] F | touches: f | text: later | note(user): kept date | note(parent): today",
    ]);
    const f = readQueue(file).lines.find(l => l.id === "F");
    expect(f?.notes[0].date).toBe("2026-01-02");
    expect(f?.notes[1].date).toMatch(/^\d{4}-\d\d-\d\d$/);
    const text = fs.readFileSync(file, "utf8");
    expect(text.startsWith("# the queue\n")).toBe(true);
    expect(text).toContain("# trailing comment");
    expect(text).toContain("    text: |-\n      brief\n");
    expect(planPick(readQueue(file)).admitted.map(a => a.id)).toEqual(["E", "A"]);
  });

  it("add refuses what a pick would misread or never admit", async () => {
    const file = queueFile(`- [ ] A | touches: a\n- [ ] B | after: A | touches: b`);
    const before = fs.readFileSync(file, "utf8");
    const refusals: [string, string, { after?: string; before?: string }?][] = [
      ["A | touches: z", "A is already in"],
      ["C | after: A, X9 | touches: c", "after: X9 — no such task"],
      ["C | after: C | touches: c", "closes a cycle C → C"],
      ["C | workflow: two words", "is not a workflow name"],
      ["C | repo: nowhere-such", "resolves to no directory"],
      ["- [x] C | touches: c", "a new task is pending or backlog, not done"],
      ["C | touches: c", "no task Z", { after: "Z" }],
      ["C | touches: c", "exclude each other", { after: "A", before: "B" }],
    ];
    for (const [line, why, pos] of refusals)
      await expect(addLine(file, line, pos)).rejects.toThrow(why);
    await expect(addQueueLine(file, { id: "C;rm" })).rejects.toThrow("refused task id");
    await expect(addQueueLine(file, { id: "C", toches: ["c"] })).rejects.toThrow(
      'unknown key "toches"',
    );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    // Prose beside the ids is a condition for a human, as in a pick: allowed.
    await addLine(file, "C | difficulty: 3 | after: B + a week of data | touches: c");
    expect(planPick(readQueue(file)).reasons.find(x => x.id === "C")?.why).toContain("manual");
  });

  it("an add and a mark racing on one file both land", async () => {
    const body = Array.from({ length: 4 }, (_, i) => `- [>] R${i} | touches: r${i}`).join("\n");
    const file = queueFile(body, "batch_size: 4");
    await Promise.all([
      ...Array.from({ length: 4 }, (_, i) => markQueue(file, `R${i}`, "done", `landed ${i}`)),
      ...Array.from({ length: 4 }, (_, i) =>
        addLine(file, `N${i} | difficulty: 3 | after: R${i} | touches: n${i}`),
      ),
    ]);
    const m = marks(file);
    expect(Object.keys(m).sort()).toEqual(["N0", "N1", "N2", "N3", "R0", "R1", "R2", "R3"]);
    for (let i = 0; i < 4; i++) {
      expect(m[`R${i}`]).toBe("x");
      expect(m[`N${i}`]).toBe(" ");
    }
    expect(taskRows(file)).toContain("- [x] R2 | touches: r2 | note(mark): landed 2");
  });

  it("a mark written between an op's read and its write is kept: add, edit and header plan again", async () => {
    const ops: [string, (file: string) => Promise<unknown>, string][] = [
      [
        "add",
        f => addLine(f, "N | difficulty: 3 | touches: n"),
        "- [ ] N | difficulty: 3 | touches: n",
      ],
      [
        "edit",
        f => editQueueLine(f, "B", { model: "sonnet" }),
        "- [ ] B | model: sonnet | touches: b",
      ],
      ["header", f => setQueueWindow(f, 0, "pause"), "- [ ] B | touches: b"],
    ];
    for (const [name, op, row] of ops) {
      const file = queueFile(`- [>] A | touches: a\n- [ ] B | touches: b`);
      const real = fs.readFileSync;
      let reads = 0;
      const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((
        p: fs.PathOrFileDescriptor,
        o?: never,
      ) => {
        const text = real(p, o);
        // An exec's mark lands right after the op's first read, outside its lock.
        if (p === file && ++reads === 1)
          fs.writeFileSync(
            file,
            String(text).replace("- id: A\n    status: running", "- id: A\n    status: done"),
          );
        return text;
      }) as typeof fs.readFileSync);
      await op(file);
      spy.mockRestore();
      expect(reads, name).toBeGreaterThan(2);
      const rows = taskRows(file);
      expect(rows, name).toContain("- [x] A | touches: a");
      expect(rows, name).toContain(row);
      if (name === "header") expect(readQueue(file).batchSize).toBe(0);
    }
  });

  it('edit: a set field keeps its place, a new one goes in key order, "" removes, a note goes to notes:', async () => {
    const file = queueFile(
      `- [>] A | LANDED x | model: opus | touches: a | brief text |\n- [ ] B | touches: b | model: haiku`,
    );
    const a = await editQueueLine(
      file,
      "A",
      { model: "sonnet", effort: "high" },
      "requeued by hand",
    );
    expect(a.task).toMatch(
      /^id: A\nstatus: running\nmodel: sonnet\neffort: high\ntouches: \[ a \]\ntext: \|-\n {2}brief text\nnotes:\n/,
    );
    expect(taskRows(file)[0]).toBe(
      "- [>] A | model: sonnet | effort: high | touches: a | text: brief text | note(mark): LANDED x | note(parent): requeued by hand",
    );
    await editQueueLine(file, "B", { model: "", after: "A", text: "two\nlines" });
    expect(taskRows(file)[1]).toBe("- [ ] B | after: A | touches: b | text: two\nlines");
    await editQueueLine(file, "B", { after: ["A"], touches: null, parked: true });
    expect(readQueue(file).lines[1].paused).toBe(true);
    expect(readQueue(file).lines[1].meta.touches).toBeUndefined();
    expect(marks(file)).toEqual({ A: ">", B: " " });
    const before = fs.readFileSync(file, "utf8");
    const refusals: [string, Record<string, unknown>, string | undefined, string][] = [
      ["A", { status: "done" }, undefined, 'unknown field "status"'],
      ["A", { model: "a\nb" }, undefined, "a value is one line"],
      ["A", { after: "Q1" }, undefined, "after: Q1 — no such task"],
      ["A", { after: "B" }, undefined, "closes a cycle A → B → A"],
      ["A", {}, undefined, "nothing to edit"],
      ["Z", { model: "x" }, undefined, "no task Z"],
    ];
    for (const [id, set, note, why] of refusals)
      await expect(editQueueLine(file, id, set, note)).rejects.toThrow(why);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("header: batch_size with its reason; the pause reads back as a pause", async () => {
    const file = queueFile(`- [ ] A | touches: a`, "batch_size: 2  # two at once");
    expect(readQueue(file).batchComment).toBe("two at once");
    expect(await setQueueWindow(file, 0, "user review, was 2")).toEqual({
      from: 2,
      to: 0,
      reason: "user review, was 2",
    });
    const q = readQueue(file);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^batch_size: 0\nreason: user review, was 2\n/);
    expect(q.batchComment).toBe("user review, was 2");
    expect(planPick(q).code).toBe(12);
    await expect(setQueueWindow(file, 1, " ")).rejects.toThrow("the reason is one non-empty line");
    await expect(setQueueWindow(file, -1, "x")).rejects.toThrow("whole number");
    await setQueueWindow(file, 3, "resumed");
    expect(readQueue(file).batchSize).toBe(3);
  });

  it("setQueueHeaderKey sets, changes and removes archive_after_days; the window and the other keys stay; an unknown key or a bad value is refused (ENG-QUEUE-HEADER-KEYS)", async () => {
    const file = queueFile(`- [ ] A | touches: a`, "batch_size: 2");
    await setQueueWindow(file, 3, "three");
    const win = () => `${readQueue(file).batchSize}/${readQueue(file).batchComment}`;
    expect(await setQueueHeaderKey(file, "archive_after_days", 30)).toEqual({
      key: "archive_after_days",
      from: undefined,
      to: 30,
    });
    expect(readQueue(file).header.archive_after_days).toBe("30");
    const text = fs.readFileSync(file, "utf8");
    expect(text.indexOf("archive_after_days:")).toBeGreaterThan(-1);
    expect(text.indexOf("archive_after_days:")).toBeLessThan(text.indexOf("tasks:"));
    expect(archiveAfterDays(readQueue(file))).toBe(30);
    expect(win()).toBe("3/three");
    expect((await setQueueHeaderKey(file, "archive_after_days", 7)).from).toBe("30");
    expect(readQueue(file).header.archive_after_days).toBe("7");
    expect((await setQueueHeaderKey(file, "archive_after_days", null)).to).toBeUndefined();
    expect(readQueue(file).header.archive_after_days).toBeUndefined();
    expect(archiveAfterDays(readQueue(file))).toBeUndefined();
    expect(win()).toBe("3/three");
    const before = fs.readFileSync(file, "utf8");
    for (const key of ["batch_size", "reason", "nokey"])
      await expect(setQueueHeaderKey(file, key, 1)).rejects.toThrow("not a header key a tool sets");
    for (const bad of [0, -1, 1.5])
      await expect(setQueueHeaderKey(file, "archive_after_days", bad)).rejects.toThrow(
        "whole number ≥ 1",
      );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("setQueueHeaderKey sets and removes exclusive_hold (yes | no) and refuses any other value (ENG-EXCLUSIVE-HOLDS-REPO)", async () => {
    const file = queueFile(`- [ ] A | touches: a`, "batch_size: 2");
    expect(exclusiveHoldOn(readQueue(file))).toBe(true);
    expect(await setQueueHeaderKey(file, "exclusive_hold", "no")).toEqual({
      key: "exclusive_hold",
      from: undefined,
      to: "no",
    });
    expect(readQueue(file).header.exclusive_hold).toBe("no");
    expect(exclusiveHoldOn(readQueue(file))).toBe(false);
    expect((await setQueueHeaderKey(file, "exclusive_hold", "yes")).from).toBe("no");
    expect(exclusiveHoldOn(readQueue(file))).toBe(true);
    await setQueueHeaderKey(file, "exclusive_hold", "no");
    expect((await setQueueHeaderKey(file, "exclusive_hold", null)).to).toBeUndefined();
    expect(readQueue(file).header.exclusive_hold).toBeUndefined();
    const before = fs.readFileSync(file, "utf8");
    for (const bad of ["maybe", 1, 0])
      await expect(setQueueHeaderKey(file, "exclusive_hold", bad)).rejects.toThrow("yes or no");
    await expect(setQueueHeaderKey(file, "archive_after_days", "no")).rejects.toThrow(
      "whole number ≥ 1",
    );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("setQueueHeaderKey sets, changes and removes the run's keys base, land_test, record_file, land_branch and overlap, and refuses a bad value (ENG-TASKFILE-WRITE-HOOK)", async () => {
    const file = queueFile(`- [ ] A | touches: a`, "batch_size: 2");
    const repo = path.dirname(path.dirname(path.dirname(file)));
    expect(await setQueueHeaderKey(file, "land_test", "npm test")).toEqual({
      key: "land_test",
      from: undefined,
      to: "npm test",
    });
    expect((await setQueueHeaderKey(file, "land_test", "npm run check")).from).toBe("npm test");
    expect(await setQueueHeaderKey(file, "record_file", "records.md")).toMatchObject({
      to: "records.md",
    });
    await setQueueHeaderKey(file, "land_branch", "integration");
    await setQueueHeaderKey(file, "overlap", "files");
    await setQueueHeaderKey(file, "base", [`${repo}=abc123`, "/other=def456"]);
    const q = readQueue(file);
    expect(q.header).toMatchObject({
      land_test: "npm run check",
      record_file: "records.md",
      land_branch: "integration",
      overlap: "files",
    });
    expect(q.baseRepos).toEqual([repo, "/other"]);
    expect(q.overlap).toBe("files");
    expect(formatHeaderKey(await setQueueHeaderKey(file, "base", [`${repo}=1`]))).toBe(
      `base ${repo}=abc123, /other=def456 → ${repo}=1`,
    );
    const text = fs.readFileSync(file, "utf8");
    expect(text.indexOf("land_test:")).toBeLessThan(text.indexOf("tasks:"));
    for (const key of ["land_test", "record_file", "land_branch", "overlap", "base"])
      expect((await setQueueHeaderKey(file, key, null)).to).toBeUndefined();
    expect(readQueue(file).header.land_test).toBeUndefined();
    expect(readQueue(file).baseRepos).toEqual([]);
    const before = fs.readFileSync(file, "utf8");
    for (const [key, bad] of [
      ["overlap", "sideways"],
      ["base", ["relative=abc"]],
      ["base", []],
      ["base", ["/repo"]],
      ["land_test", ""],
      ["land_test", "a\nb"],
      ["land_test", 3],
      ["record_file", "  "],
    ] as const)
      await expect(setQueueHeaderKey(file, key, bad)).rejects.toThrow(key);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  it("mark done and failed write the day the line ended (`ended`); a retry removes it; other marks leave it out", async () => {
    const file = queueFile(
      `- [>] A | touches: a\n- [>] B | touches: b\n- [ ] C | touches: c`,
      "batch_size: 5",
    );
    await markQueue(file, "A", "done");
    await markQueue(file, "B", "failed", "gate red");
    const doc = YAML.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
    expect(doc.tasks.map(t => t.ended)).toEqual([today(), today(), undefined]);
    expect(describeQueue(readQueue(file)).lines.map(l => l.ended)).toEqual([
      today(),
      today(),
      undefined,
    ]);
    // the key is known: no "unknown keys" notice, and it sits before the text
    expect(readQueue(file).lines[0].unknownKeys).toEqual([]);
    expect(Object.keys(doc.tasks[0])).toEqual(["id", "status", "touches", "ended"]);
    await markQueue(file, "B", "running", undefined, { retry: true });
    await markQueue(file, "C", "running");
    await markQueue(file, "C", "released");
    const after = YAML.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
    expect(after.tasks.map(t => t.ended)).toEqual([today(), undefined, undefined]);
  });

  it("ended is read-only state: queue_add and queue_edit refuse to set it", async () => {
    const file = queueFile(`- [ ] A | touches: a`);
    await expect(
      addQueueLine(file, { id: "N", touches: "n", ended: "2026-01-01" }),
    ).rejects.toThrow("ended is written by queue_mark");
    await expect(editQueueLine(file, "A", { ended: "2026-01-01" })).rejects.toThrow(
      "ended is written by queue_mark",
    );
    expect(readQueue(file).lines.map(l => l.id)).toEqual(["A"]);
  });

  it("mark retry: failed → running only with retry and `running`", async () => {
    const file = queueFile(`- [!] A | failed once | touches: a\n- [ ] B | touches: b`);
    await expect(markQueue(file, "A", "running")).rejects.toThrow("retry: true restarts");
    await expect(markQueue(file, "A", "done", undefined, { retry: true })).rejects.toThrow(
      "with `running` only",
    );
    await expect(markQueue(file, "B", "running", undefined, { retry: true })).rejects.toThrow(
      "B is pending, expected failed",
    );
    expect(await markQueue(file, "A", "running", "retry 2", { retry: true })).toEqual({
      id: "A",
      from: "failed",
      to: "running",
    });
    expect(taskRows(file)[0]).toBe(
      "- [>] A | touches: a | text: failed once | note(mark): retry 2",
    );
  });

  it("mark retry raises the line's difficulty: by one, capped at 10; a line without one is unchanged", async () => {
    const file = queueFile(
      [
        "- [!] A | difficulty: 4 | touches: a | Do A. |",
        "- [!] B | touches: b | difficulty: 10",
        "- [!] C | difficulty: - | touches: c",
        "- [!] D | touches: d",
        "- [>] E | difficulty: 2 | touches: e",
      ].join("\n"),
      "batch_size: 5",
    );
    const a = await markQueue(file, "A", "running", "retry 1", { retry: true });
    expect(a).toEqual({ id: "A", from: "failed", to: "running", difficulty: { from: 4, to: 5 } });
    expect(formatMark(a)).toBe("A: failed → running (difficulty 4 → 5)");
    const b = await markQueue(file, "B", "running", undefined, { retry: true });
    expect(b.difficulty).toEqual({ from: 10, to: 10 });
    expect(formatMark(b)).toBe("B: failed → running (difficulty 10: already the cap)");
    for (const id of ["C", "D"]) {
      const r = await markQueue(file, id, "running", undefined, { retry: true });
      expect(r.difficulty).toBeUndefined();
      expect(formatMark(r)).toBe(`${id}: failed → running`);
    }
    // only a retry raises it
    await markQueue(file, "E", "done");
    expect(taskRows(file)).toEqual([
      "- [>] A | difficulty: 5 | touches: a | text: Do A. | note(mark): retry 1",
      "- [>] B | difficulty: 10 | touches: b",
      "- [>] C | difficulty: - | touches: c",
      "- [>] D | touches: d",
      "- [x] E | difficulty: 2 | touches: e",
    ]);
    expect(planPick(readQueue(file)).running).toEqual(["A", "B", "C", "D"]);
  });
});

describe("wf-queue CLI", () => {
  const argv = process.argv;
  afterEach(() => {
    process.argv = argv;
    process.exitCode = undefined;
  });

  async function cli(...args: string[]): Promise<{ code: unknown; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(c => (out.push(String(c)), true));
    vi.spyOn(process.stderr, "write").mockImplementation(c => (err.push(String(c)), true));
    process.argv = ["node", "wf-queue", ...args];
    process.exitCode = undefined;
    vi.resetModules();
    await import("./queue-cli.js");
    for (let i = 0; i < 100 && process.exitCode === undefined; i++)
      await new Promise(r => setTimeout(r, 10));
    vi.restoreAllMocks();
    return { code: process.exitCode, out: out.join(""), err: err.join("") };
  }

  it("wf-queue --header-set writes the run's keys; base takes comma separated entries (ENG-TASKFILE-WRITE-HOOK)", async () => {
    const file = queueFile(`- [ ] A | touches: a`, "batch_size: 2");
    expect((await cli(file, "--header-set", "land_test=npm test")).out).toBe(
      "land_test (none) → npm test\n",
    );
    expect((await cli(file, "--header-set", "base=/a=1,/b=2")).out).toBe(
      "base (none) → /a=1, /b=2\n",
    );
    expect(readQueue(file).baseRepos).toEqual(["/a", "/b"]);
    expect((await cli(file, "--header-set", "overlap=files")).code).toBe(0);
    expect((await cli(file, "--header-set", "overlap=x")).code).toBe(2);
    expect((await cli(file, "--header-set", "base=rel=1")).code).toBe(2);
    expect((await cli(file, "--header-set", "land_test=")).out).toBe(
      "land_test npm test → (none)\n",
    );
  });

  it("wf-queue --header-set reserve_slots=N sets the reserve, 0 keeps the key at 0, empty removes it, a non-number is refused (ENG-QUEUE-RESERVE-SLOTS)", async () => {
    const file = queueFile(`- [ ] A | touches: a`, "batch_size: 2");
    expect((await cli(file, "--header-set", "reserve_slots=1")).out).toBe(
      "reserve_slots (none) → 1\n",
    );
    expect(readQueue(file).reserveSlots).toBe(1);
    expect((await cli(file, "--header-set", "reserve_slots=0")).out).toBe("reserve_slots 1 → 0\n");
    expect(readQueue(file).reserveSlots).toBe(0);
    expect((await cli(file, "--header-set", "reserve_slots=x")).code).toBe(2);
    expect((await cli(file, "--header-set", "reserve_slots=-1")).code).toBe(2);
    expect((await cli(file, "--header-set", "reserve_slots=")).out).toBe(
      "reserve_slots 0 → (none)\n",
    );
  });

  it("--add and --edit refuse a pending line with no difficulty: exit 2, the id named, the file unchanged", async () => {
    const file = queueFile("- [ ] A | difficulty: 2 | touches: a");
    const before = fs.readFileSync(file, "utf8");
    const add = await cli(file, "--add", "{id: B, touches: [b]}");
    expect(add.code).toBe(2);
    expect(add.err).toContain("B: difficulty: <1-10> is required on a pending line");
    const edit = await cli(file, "--edit", "A", "--set", "difficulty=");
    expect(edit.code).toBe(2);
    expect(edit.err).toContain("A: difficulty: <1-10> is required on a pending line");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect((await cli(file, "--add", "{id: C, status: backlog, touches: [c]}")).code).toBe(0);
  });

  it("--queue NAME, --path and no file resolve the project's queues; --add says when it creates", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-queue-cli-"));
    dirs.push(root);
    fs.mkdirSync(path.join(root, ".git"));
    stubFiles(root, "a", "b", "c");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const def = path.join(root, ".claude", "batch", "queue.yaml");
    const named = path.join(root, ".claude", "batch", "wave.yaml");
    const made = await cli("--add", "{id: A, difficulty: 3, touches: [a]}");
    expect(made.out).toBe(`A: added at line 3; the queue did not exist — created ${def}\n`);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    expect((await cli("--path")).out).toBe(def);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    expect((await cli("--queue", "wave", "--path")).out).toBe(named);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    expect(
      (await cli("--queue", "wave", "--add", "{id: B, difficulty: 3, touches: [b]}")).out,
    ).toContain("created");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    expect(
      (await cli("--queue", "wave", "--add", "{id: C, difficulty: 3, touches: [c]}")).out,
    ).toBe("C: added at line 9\n");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    expect((await cli("--queue", "wave", "--add", "C | touches: c")).code).toBe(2);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    expect((await cli("--queue")).code).toBe(2);
    const typo = path.join(root, "typo.yaml");
    expect((await cli(typo, "--add", "{id: D}")).code).toBe(2);
    expect(fs.existsSync(typo)).toBe(false);
  });

  it("prints the admitted lines, routes by exit code, marks and reads the header", async () => {
    const file = queueFile(
      `- [ ] A | model: haiku | touches: a\n- [ ] B | after: A | workflow: engine-task | touches: b`,
      "batch_size: 2\nland_test: npm test",
    );
    const repo = path.resolve(file, "../../..");
    const first = await cli(file, "--explain");
    expect(first.code).toBe(0);
    expect(first.out).toBe(`A\thaiku\t-\t${repo}\t-\t-\tfeature\n`);
    expect(first.err).toContain("B: after: A (pending)");
    expect((await cli(file)).code).toBe(10);
    expect((await cli(file, "--done", "A", "--note", "landed abc", "--from", "land")).out).toBe(
      "A: running → done\n",
    );
    expect(readQueue(file).lines[0].notes.map(n => [n.from, n.text])).toEqual([
      ["land", "landed abc"],
    ]);
    expect((await cli(file, "--header", "land_test")).out).toBe("npm test");
    const second = await cli(file);
    expect(second.code).toBe(0);
    expect(second.out).toBe(`B\topus\t-\t${repo}\tengine-task\t-\tfeature\n`);
    await cli(file, "--failed", "B");
    expect((await cli(file)).code).toBe(11);
    expect((await cli(file, "--bogus")).code).toBe(2);
  });

  it("--drop closes a line by decision: the reason is required, and the answer reads `→ dropped` (ENG-QUEUE-STATUS-DROPPED)", async () => {
    const file = queueFile(`- [ ] A | touches: a\n- [ ] B | touches: b`);
    const refused = await cli(file, "--drop", "A");
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("dropped needs a note");
    expect((await cli(file, "--drop", "A", "--note", "premise refuted")).out).toBe(
      "A: pending → dropped\n",
    );
    expect(readQueue(file).lines.map(l => l.status)).toEqual(["dropped", "pending"]);
  });

  it("--convert --into an existing queue appends under its lock and says how many; none is an error", async () => {
    const file = queueFile(`- [ ] A | touches: a`);
    const md = path.join(path.dirname(file), "old.md");
    fs.writeFileSync(md, "batch_size: 1\n## Tasks\n- [ ] T9 (2026-10-22) FLAKE: x\n- [x] D | y\n");
    fs.mkdirSync(`${file}.lock`);
    const run = cli("--convert", md, "--into", file);
    await new Promise(r => setTimeout(r, 100));
    expect(readQueue(file).lines).toHaveLength(1);
    fs.rmdirSync(`${file}.lock`);
    expect((await run).out).toBe(`appended 1 task(s) to ${file}\n`);
    expect(readQueue(file).lines.map(l => [l.id, l.status])).toEqual([
      ["A", "pending"],
      ["T9", "backlog"],
    ]);
    fs.writeFileSync(md, "batch_size: 1\n## Tasks\n- [x] D | y\n");
    const none = await cli("--convert", md, "--into", file);
    expect(none.code).toBe(2);
    expect(none.err).toContain("no open task to append");
  });

  it("adds, edits, sets the window and retries a failed line", async () => {
    const file = queueFile(`- [!] A | touches: a`, "batch_size: 2");
    const added = await cli(
      file,
      "--add",
      "{id: B, difficulty: 3, touches: [b], text: x}",
      "--before",
      "A",
    );
    expect(added.out).toMatch(/^B: added at line \d+\n$/);
    expect((await cli(file, "--add", "{id: C, after: [Q7]}")).code).toBe(2);
    expect(
      (await cli(file, "--edit", "B", "--set", "model=sonnet", "--set", "after=")).out,
    ).toMatch(
      /^id: B\nstatus: pending\ndifficulty: 3\nmodel: sonnet\ntouches: \[ b \]\nadded: \S+\ntext_hash: [0-9a-f]{12}\ntext: \|-\n {2}x\n$/,
    );
    expect((await cli(file, "--edit", "B", "--set", "nokey")).code).toBe(2);
    expect((await cli(file, "--batch-size", "0", "--reason", "pause for review")).out).toBe(
      "batch_size 2 → 0  # pause for review\n",
    );
    expect((await cli(file, "--batch-size", "1")).code).toBe(2);
    expect((await cli(file, "--header-set", "archive_after_days=14", "--reason", "why")).out).toBe(
      "archive_after_days (none) → 14  # why\n",
    );
    expect(readQueue(file)).toMatchObject({ batchSize: 0, header: { archive_after_days: "14" } });
    expect((await cli(file, "--header-set", "archive_after_days=")).out).toBe(
      "archive_after_days 14 → (none)\n",
    );
    expect(readQueue(file).header.archive_after_days).toBeUndefined();
    expect((await cli(file, "--header-set", "exclusive_hold=no")).out).toBe(
      "exclusive_hold (none) → no\n",
    );
    expect(readQueue(file).header.exclusive_hold).toBe("no");
    expect((await cli(file, "--header-set", "exclusive_hold=")).out).toBe(
      "exclusive_hold no → (none)\n",
    );
    expect((await cli(file, "--header-set", "exclusive_hold=maybe")).code).toBe(2);
    for (const bad of [
      "nokey=3",
      "batch_size=1",
      "archive_after_days=0",
      "archive_after_days=x",
      "archive_after_days",
    ])
      expect((await cli(file, "--header-set", bad)).code).toBe(2);
    expect((await cli(file, "--running", "A")).code).toBe(2);
    expect((await cli(file, "--running", "A", "--retry")).out).toBe("A: failed → running\n");
    await cli(file, "--failed", "A");
    expect((await cli(file, "--edit", "A", "--set", "difficulty=6")).code).toBe(0);
    expect((await cli(file, "--running", "A", "--retry")).out).toBe(
      "A: failed → running (difficulty 6 → 7)\n",
    );
    expect((await cli(file, "--done", "A", "--retry")).code).toBe(2);
    expect(marks(file)).toEqual({ B: " ", A: ">" });
  });

  it("--add and --edit write base and text_hash too", async () => {
    const { file, proj } = gitQueue();
    const first = git(proj, "rev-parse", "HEAD");
    expect((await cli(file, "--add", "{id: A, difficulty: 3, touches: [a], text: one}")).code).toBe(
      0,
    );
    expect(fieldsOf(file, "A")).toMatchObject({ base: first });
    const second = commit(proj, "second");
    expect((await cli(file, "--edit", "A", "--set", "text=two")).code).toBe(0);
    expect(fieldsOf(file, "A")).toMatchObject({ base: second });
  });
});

describe("explainLines", () => {
  const full = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `W${i}`, why: "window full" }));
  const content = [
    { id: "A", why: "after: X[>]" },
    { id: "B", why: "overlaps X (touches a ~ a)" },
  ];
  const cases: [string, Parameters<typeof explainLines>[0], boolean | "all", string[]][] = [
    ["off", [...content, ...full(3)], false, []],
    [
      "mixed: content first, then folded",
      [full(1)[0], content[0], ...full(7).slice(1), content[1]],
      true,
      [
        "  A: after: X[>]",
        "  B: overlaps X (touches a ~ a)",
        "  7 lines: window full — first: W0, W1, W2, W3, W4 …",
      ],
    ],
    ["one blank stays by name", [...full(1)], true, ["  W0: window full"]],
    [
      "five blanks, no ellipsis",
      full(5),
      true,
      ["  5 lines: window full — first: W0, W1, W2, W3, W4"],
    ],
    [
      "all keeps file order",
      [full(1)[0], content[0]],
      "all",
      ["  W0: window full", "  A: after: X[>]"],
    ],
  ];
  it.each(cases)("%s", (_n, reasons, mode, expected) => {
    expect(explainLines(reasons, mode)).toEqual(expected);
  });
});

describe("queue names", () => {
  function project(): { root: string; main: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-queue-name-"));
    dirs.push(root);
    const main = path.join(root, "main");
    fs.mkdirSync(path.join(main, ".git", "worktrees", "wt"), { recursive: true });
    fs.mkdirSync(path.join(main, "sub"), { recursive: true });
    stubFiles(main, "a", "b");
    return { root, main };
  }

  it("no file and no queue: the project's default queue, from a subdirectory", () => {
    const { main } = project();
    const want = path.join(main, ".claude", "batch", "queue.yaml");
    expect(resolveQueueFile({}, main)).toBe(want);
    expect(resolveQueueFile({}, path.join(main, "sub"))).toBe(want);
  });

  it("a name is .claude/batch/<name>.yaml; a path is taken as it is; a path-like name is refused", () => {
    const { root, main } = project();
    expect(resolveQueueFile({ queue: "wave-D" }, main)).toBe(
      path.join(main, ".claude", "batch", "wave-D.yaml"),
    );
    expect(resolveQueueFile({ file: "/x/y/q.yaml" }, main)).toBe(path.resolve("/x/y/q.yaml"));
    expect(() => resolveQueueFile({ queue: "../evil" }, main)).toThrow("refused queue name");
    expect(() => resolveQueueFile({ queue: "wave-D.yaml" }, main)).toThrow(
      'the stem without .yaml: "wave-D"',
    );
    expect(() => resolveQueueFile({ queue: "wave-D.md" }, main)).toThrow(
      'the stem without .md: "wave-D"',
    );
    expect(() => resolveQueueFile({ queue: "WAVE.MD" }, main)).toThrow("refused queue name");
    expect(() => resolveQueueFile({ file: "/a.md", queue: "b" }, main)).toThrow("not both");
    expect(root).toBeTruthy();
  });

  it("a linked worktree resolves to its main checkout", () => {
    const { root, main } = project();
    const wt = path.join(root, "wt");
    fs.mkdirSync(wt);
    fs.writeFileSync(
      path.join(wt, ".git"),
      `gitdir: ${path.join(main, ".git", "worktrees", "wt")}\n`,
    );
    expect(resolveQueueFile({ queue: "q" }, wt)).toBe(
      path.join(main, ".claude", "batch", "q.yaml"),
    );
  });

  it("the first queue_add creates the default queue; a read of a missing queue names the path", async () => {
    const { main } = project();
    const file = resolveQueueFile({}, main);
    expect(() => readQueue(file)).toThrow(file);
    const r = await addLine(file, "A | difficulty: 3 | touches: a | first |", {}, { create: true });
    expect(r.created).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^batch_size: 1\ntasks:\n {2}- id: A\n/);
    expect(readQueue(file).lines.map(l => l.id)).toEqual(["A"]);
    expect((await addLine(file, "B | difficulty: 3 | touches: b")).created).toBeUndefined();
  });

  it("a full file path that does not exist is never created", async () => {
    const { main } = project();
    const file = path.join(main, "typo.yaml");
    await expect(
      addLine(file, "A | difficulty: 3 | touches: a", {}, { create: false }),
    ).rejects.toThrow(file);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a refused first line leaves no queue behind", async () => {
    const { main } = project();
    const file = resolveQueueFile({ queue: "new" }, main);
    await expect(
      addLine(file, "A | difficulty: 0 | touches: a", {}, { create: true }),
    ).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a task session in another repo marks the dispatcher's queue through the absolute path", async () => {
    const { root, main } = project();
    const file = resolveQueueFile({ queue: "q" }, main);
    await addLine(file, "A | difficulty: 3 | touches: a", {}, { create: true });
    await markQueue(file, "A", "running");
    const other = path.join(root, "other");
    fs.mkdirSync(path.join(other, ".git"), { recursive: true });
    expect(resolveQueueFile({ file }, other)).toBe(file);
    expect(resolveQueueFile({ queue: "q" }, other)).not.toBe(file);
    await markQueue(resolveQueueFile({ file }, other), "A", "done");
    expect(readQueue(file).lines[0].status).toBe("done");
  });

  it("a refused first line cannot delete a line another call wrote", async () => {
    const { main } = project();
    const file = resolveQueueFile({ queue: "race" }, main);
    const bad = addLine(file, "A | difficulty: 0 | touches: a", {}, { create: true });
    const good = addLine(file, "B | difficulty: 3 | touches: b", {}, { create: true });
    await expect(bad).rejects.toThrow();
    await good;
    expect(readQueue(file).lines.map(l => l.id)).toEqual(["B"]);
  });
});

describe("describeQueue", () => {
  const q = parseMd(
    [
      "# x",
      "batch_size: 1",
      "## Tasks",
      "- [>] A | repo: /tmp | touches: src/a.ts | text of a is long enough to be prose here",
      "- [ ] B | repo: /tmp | touches: src/a.ts | text of b is long enough to be prose here",
      "- [ ] C | repo: /tmp | touches: src/c.ts | text of c is long enough to be prose here",
      "- [ ] D | repo: /tmp | after: B | text of d is long enough to be prose here",
      "- [ ] E | repo: /tmp | model: — | text of e is long enough to be prose here",
      "- [ ] F | repo: /tmp | exclusive: yes | text of f is long enough to be prose here",
      "",
    ].join("\n"),
    "/tmp/q.md",
  );
  const reasons = Object.fromEntries(describeQueue(q).lines.map(l => [l.id, l.reason]));

  it("gives a real reason to every pending line past the window", () => {
    expect(reasons.A).toBeUndefined();
    expect(reasons.B).toMatch(/^overlaps A/);
    expect(reasons.C).toBe("ready");
    expect(reasons.D).toBe("after: B (pending)");
    expect(reasons.E).toBe("parent-run (model —)");
    expect(reasons.F).toMatch(/^overlaps /);
  });

  it("wait: a pending line the picker keeps out carries the Next row's tail, cut from its refusal; a ready line and a non-pending one carry none", () => {
    const wait = Object.fromEntries(describeQueue(q).lines.map(l => [l.id, l.wait]));
    expect(wait.B).toBe("waits: A (overlap)");
    expect(wait.D).toBe("after: B (pending)");
    expect(wait.E).toBe("parent-run");
    expect(wait.F).toBe("waits: A (overlap)");
    expect(wait.C).toBeUndefined();
    expect(wait.A).toBeUndefined();
    const parked = describeQueue(
      parseMd(
        [
          "# x",
          "batch_size: 2",
          "## Tasks",
          "- [>] A | repo: /tmp | touches: src/a.ts | text of a is long enough to be prose here",
          "- [ ] P ⏸ | repo: /tmp | touches: src/p.ts | text of p is long enough to be prose here",
          "",
        ].join("\n"),
        "/tmp/q.md",
      ),
    ).lines;
    expect(parked.find(l => l.id === "P")?.wait).toBe("parked");
  });

  it("admitOrder: every pending line carries its place in the picker's visiting order (priority, then file order), whatever keeps it out; other lines carry none", () => {
    const md = (id: string, rest: string) =>
      `- [ ] ${id} | repo: /tmp | ${rest} | text of ${id} is long enough to be prose here`;
    const lines = describeQueue(
      parseMd(
        [
          "# x",
          "batch_size: 1",
          "## Tasks",
          "- [>] RUN | repo: /tmp | exclusive: yes | text of run is long enough to be prose here",
          md("P-LOW", "touches: src/a.ts | priority: low"),
          md("P-NORMAL", "touches: src/b.ts"),
          md("P-AFTER", "after: P-LOW | priority: urgent"),
          md("P-HIGH", "touches: src/c.ts | priority: high"),
          "- [x] DONE | repo: /tmp | text of done is long enough to be prose here",
          "",
        ].join("\n"),
        "/tmp/q.md",
      ),
    ).lines;
    const order = lines
      .filter(l => l.admitOrder !== undefined)
      .sort((a, b) => (a.admitOrder ?? 0) - (b.admitOrder ?? 0))
      .map(l => l.id);
    expect(order).toEqual(["P-AFTER", "P-HIGH", "P-NORMAL", "P-LOW"]);
    expect(lines.find(l => l.id === "RUN")?.admitOrder).toBeUndefined();
    expect(lines.find(l => l.id === "DONE")?.admitOrder).toBeUndefined();
  });

  it("unblockOrder: with nothing admittable, the lines only the running ones keep out, in the order the picker admits them once those end", () => {
    const unblock = (md: string[]) =>
      describeQueue(
        parseMd(["# x", "batch_size: 1", "## Tasks", ...md, ""].join("\n"), "/tmp/q.md"),
      )
        .lines.filter(l => l.unblockOrder !== undefined)
        .sort((a, b) => (a.unblockOrder ?? 0) - (b.unblockOrder ?? 0))
        .map(l => l.id);
    const body = (id: string, rest: string) =>
      `- [ ] ${id} | repo: /tmp | ${rest} | text of ${id} is long enough to be prose here`;
    // a running exclusive line holds its repo: the two free lines are listed (priority, then file order), `after:` a pending line is not
    expect(
      unblock([
        "- [>] RUN | repo: /tmp | exclusive: yes | text of run is long enough to be prose here",
        body("P-LOW", "touches: src/a.ts | priority: low"),
        body("P-HIGH", "touches: src/b.ts | priority: high"),
        body("P-AFTER", "after: P-LOW"),
        "- [ ] P-PARKED ⏸ | repo: /tmp | touches: src/c.ts | text of parked is long enough to be prose here",
        body("P-PARENT", "touches: src/d.ts | model: —"),
        "- [~] BACKLOG | repo: /tmp | touches: src/e.ts | text of backlog is long enough to be prose here",
      ]),
    ).toEqual(["P-HIGH", "P-LOW"]);
    // `after:` a running line is unblocked by it
    expect(
      unblock([
        "- [>] RUN | repo: /tmp | touches: src/a.ts | text of run is long enough to be prose here",
        body("P-1", "after: RUN | touches: src/b.ts"),
      ]),
    ).toEqual(["P-1"]);
    // Ready work keeps its claim even when the running line that also blocked a task finishes.
    expect(
      unblock([
        "- [>] RUN | repo: /tmp | touches: src/a.ts | text of run is long enough to be prose here",
        body("FREE", "touches: src/b.ts"),
        body("HELD", "touches: src/a.ts"),
        body("STILL-HELD", "touches: src"),
        body("AFTER-FREE", "after: FREE | touches: other.ts"),
      ]),
    ).toEqual(["HELD"]);
    expect(
      describeQueue(
        parseMd(
          [
            "# x",
            "batch_size: 0",
            "## Tasks",
            "- [>] RUN | repo: /tmp | exclusive: yes | text of run is long enough to be prose here",
            body("P", "touches: src/a.ts"),
            "",
          ].join("\n"),
          "/tmp/q.md",
        ),
      ).lines.some(l => l.unblockOrder !== undefined),
    ).toBe(false);
    expect(
      unblock([
        "- [>] RUN | repo: /tmp | exclusive: yes | text of run is long enough to be prose here",
      ]),
    ).toEqual([]);
  });

  it("archivedIds are the ids moved to the archive, absent without one", () => {
    expect(describeQueue(q).archivedIds).toBeUndefined();
    expect(
      describeQueue({ ...q, archived: new Map([["Z", "done" as const]]) }).archivedIds,
    ).toEqual(["Z"]);
  });

  it("landBranch is the header's land_branch, absent when the header names none", () => {
    expect(describeQueue(q).landBranch).toBeUndefined();
    const lq = parseMd(
      [
        "# x",
        "batch_size: 1",
        "land_branch: golf-int",
        "## Tasks",
        "- [ ] A | repo: /tmp | text of a is long enough to be prose here",
        "",
      ].join("\n"),
      "/tmp/q.md",
    );
    expect(describeQueue(lq).landBranch).toBe("golf-int");
  });

  it("afterIds are the ids the picker resolves: a known id inside parentheses is prose", () => {
    const aq = parseMd(
      [
        "# x",
        "batch_size: 1",
        "## Tasks",
        "- [ ] A | repo: /tmp | text of a is long enough to be prose here",
        "- [ ] B | repo: /tmp | text of b is long enough to be prose here",
        "- [ ] C | repo: /tmp | after: B (once A is read, nested (A)) | text of c is long enough to be prose here",
        "",
      ].join("\n"),
      "/tmp/q.md",
    );
    const ids = Object.fromEntries(describeQueue(aq).lines.map(l => [l.id, l.afterIds]));
    expect(ids).toEqual({ A: [], B: [], C: ["B"] });
  });

  it("carries each line's kind and its glyph: feature when absent, one glyph per kind", () => {
    const kq = parseQueue(
      YAML.stringify({
        batch_size: 1,
        tasks: [
          { id: "A", status: "pending", repo: "/tmp", text: "a" },
          { id: "B", status: "pending", kind: "bug", repo: "/tmp", text: "b" },
          { id: "C", status: "pending", kind: "research", repo: "/tmp", text: "c" },
          { id: "D", status: "pending", kind: "feature", repo: "/tmp", text: "d" },
          { id: "E", status: "pending", kind: "-", repo: "/tmp", text: "e" },
          { id: "F", status: "pending", kind: "nonsense", repo: "/tmp", text: "f" },
        ],
      }),
      "/tmp/kq.yaml",
    );
    const lines = describeQueue(kq).lines;
    expect(lines.map(l => [l.id, l.kind, l.mark])).toEqual([
      ["A", "feature", "◆"],
      ["B", "bug", "※"],
      ["C", "research", "⚑"],
      ["D", "feature", "◆"],
      ["E", "feature", "◆"],
      ["F", "feature", "◆"],
    ]);
  });

  it("every kind the queue accepts has its own glyph in the views' helper", () => {
    const marks = KINDS.map(k => kindMark({ kind: k }));
    expect(new Set(marks).size).toBe(KINDS.length);
    expect(marks).not.toContain(" ");
  });

  it("keeps the window reason in the real pick", () => {
    expect(planPick(q).reasons.find(r => r.id === "C")?.why).toBe("window full");
  });
});

describe("touches: tracked in the repo", () => {
  /** A real git repo with `.claude/` ignored and a `src/` dir; returns a queue file inside it. */
  function ignoredRepo(task: string): { file: string; repo: string } {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wf-queue-ign-"));
    dirs.push(repo);
    execFileSync("git", ["init", "-q", repo]);
    fs.writeFileSync(path.join(repo, ".gitignore"), ".claude/\n");
    fs.mkdirSync(path.join(repo, "src"));
    const file = path.join(repo, "q.yaml");
    fs.writeFileSync(file, `batch_size: 2\ntasks:\n${task}`);
    return { file, repo };
  }

  it("an ignored .claude/ entry is not admitted and is named; a new file in an existing dir is", () => {
    const { file, repo } = ignoredRepo(
      `  - id: A\n    status: pending\n    repo: ${"REPO"}\n    touches: [ .claude/workflows/x.yaml ]\n    text: a\n` +
        `  - id: B\n    status: pending\n    repo: ${"REPO"}\n    touches: [ src/new.ts ]\n    text: b\n`,
    );
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("REPO", repo));
    const r = planPick(readQueue(file));
    expect(r.admitted.map(a => a.id)).toEqual(["B"]);
    expect(r.reasons.find(x => x.id === "A")?.why).toMatch(
      /parent-run.*\.claude\/workflows\/x\.yaml/,
    );
  });

  it("queue_add warns on an ignored entry and on a file in a missing directory", async () => {
    const { file, repo } = ignoredRepo("  []\n");
    fs.writeFileSync(file, "batch_size: 2\ntasks: []\n");
    fs.mkdirSync(path.join(repo, ".claude", "w"), { recursive: true });
    const r = await addQueueLine(file, {
      id: "A",
      difficulty: 3,
      repo,
      touches: [".claude/w/x.yaml", "nodir/y.ts", "src/ok.ts"],
      text: "a",
    });
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings?.join("\n")).toMatch(/git-ignored/);
    expect(r.warnings?.join("\n")).toMatch(/nodir does not exist/);
    const e = await editQueueLine(file, "A", { touches: ["src/ok.ts"] });
    expect(e.warnings).toBeUndefined();
  });

  it("a plan over many entries of one repo spawns git once", () => {
    const rows = [1, 2, 3, 4, 5].map(
      n =>
        `  - id: T${n}\n    status: pending\n    repo: REPO\n    touches: [ src/a${n}.ts, src/b${n}.ts ]\n    text: t\n`,
    );
    const { file, repo } = ignoredRepo(rows.join(""));
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("REPO", repo));
    ignoreProbes.count = 0;
    planPick(readQueue(file), { ignoreWindow: true });
    expect(ignoreProbes.count).toBe(1);
  });

  it("an entry past a symlink costs only itself: the other ignored entries stay ignored", () => {
    const { file, repo } = ignoredRepo(
      `  - id: A\n    status: pending\n    repo: REPO\n    touches: [ lnk/passwd, .claude/b.yaml ]\n    text: a\n`,
    );
    fs.symlinkSync(os.tmpdir(), path.join(repo, "lnk"));
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("REPO", repo));
    const r = planPick(readQueue(file));
    expect(r.admitted.map(a => a.id)).toEqual([]);
    expect(r.reasons.find(x => x.id === "A")?.why).toMatch(/parent-run.*\.claude\/b\.yaml/);
  });

  it("an entry outside the repo does not hide an ignored one on another line", () => {
    const { file, repo } = ignoredRepo(
      `  - id: A\n    status: pending\n    repo: REPO\n    touches: [ .claude/x.yaml ]\n    text: a\n` +
        `  - id: B\n    status: pending\n    repo: REPO\n    touches: [ ../x.ts, /abs/y.ts ]\n    text: b\n`,
    );
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("REPO", repo));
    const r = planPick(readQueue(file));
    expect(r.reasons.find(x => x.id === "A")?.why).toMatch(/parent-run/);
  });
});

describe("queue status dropped (ENG-QUEUE-STATUS-DROPPED)", () => {
  /** A YAML queue in a fresh project; returns its path. */
  function yamlQueue(tasks: string, header = "batch_size: 2"): string {
    const file = queueFile("");
    fs.writeFileSync(file, `${header}\ntasks:\n${tasks}`);
    return file;
  }
  const line = (id: string, status: string, extra = "") =>
    `  - id: ${id}\n    status: ${status}\n    difficulty: 3\n    text: brief of ${id}\n${extra}`;
  const statusOf = (file: string) =>
    Object.fromEntries(readQueue(file).lines.map(l => [l.id, l.status] as const));

  it("marks a pending, backlog, running or awaiting line dropped with a note, no force, and writes `ended:`", async () => {
    const file = yamlQueue(
      line("P", "pending") + line("B", "backlog") + line("R", "running") + line("W", "running"),
      "batch_size: 5",
    );
    await markAwaiting(file, "W", {
      since: "2026-11-29T00:00:00.000Z",
      session: "s1",
      state: "ask",
      question: "q?",
      show: [],
    });
    expect(statusOf(file).W).toBe("awaiting");
    const results = [];
    for (const id of ["P", "B", "R", "W"])
      results.push(await markQueue(file, id, "dropped", "premise refuted"));
    expect(results.map(r => formatMark(r))).toEqual([
      "P: pending → dropped",
      "B: backlog → dropped",
      "R: running → dropped",
      "W: awaiting → dropped",
    ]);
    const doc = YAML.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] };
    expect(doc.tasks.map(t => [t.status, t.ended, t.human_wait])).toEqual(
      ["P", "B", "R", "W"].map(() => ["dropped", today(), undefined]),
    );
    expect(readQueue(file).lines.map(l => l.notes.map(n => n.text))).toEqual(
      ["P", "B", "R", "W"].map(() => ["premise refuted"]),
    );
  });

  it("dropped needs a reason; a done or dropped line is refused, a failed one is re-marked (ended: today)", async () => {
    const file = yamlQueue(line("A", "pending") + line("D", "done") + line("F", "failed"));
    await expect(markQueue(file, "A", "dropped")).rejects.toThrow("dropped needs a note");
    await expect(markQueue(file, "A", "dropped", "  ")).rejects.toThrow("a note is not blank");
    expect(statusOf(file).A).toBe("pending");
    await expect(markQueue(file, "D", "dropped", "no")).rejects.toThrow(
      "D is done, expected pending | running | awaiting | backlog | failed",
    );
    expect(formatMark(await markQueue(file, "F", "dropped", "closed by the parent"))).toBe(
      "F: failed → dropped",
    );
    expect(statusOf(file)).toEqual({ A: "pending", D: "done", F: "dropped" });
    expect(readQueue(file).lines[2].meta.ended).toBe(today());
    await markQueue(file, "A", "dropped", "gone");
    await expect(markQueue(file, "A", "dropped", "again")).rejects.toThrow("A is dropped");
    await expect(markQueue(file, "A", "running")).rejects.toThrow("A is dropped, expected pending");
    await expect(markQueue(file, "A", "running", undefined, { retry: true })).rejects.toThrow(
      "A is dropped, expected failed",
    );
  });

  it("a split line is not dropped: its slices close it, and an after: on it keeps following them", async () => {
    const file = yamlQueue(
      line("S", "failed", "    split_into: [S1, S2]\n") +
        line("S1", "done") +
        line("S2", "pending") +
        line("AS", "pending", "    after: [S]\n"),
    );
    await expect(markQueue(file, "S", "dropped", "n")).rejects.toThrow(
      "S was split into S1, S2: it is closed by its slices",
    );
    expect(statusOf(file).S).toBe("failed");
    expect(planPick(readQueue(file)).reasons.find(r => r.id === "AS")?.why).toContain("S2");
  });

  it("the picker never admits a dropped line, and it holds no window slot", () => {
    const file = yamlQueue(line("X", "dropped") + line("A", "pending"), "batch_size: 1");
    const p = planPick(readQueue(file));
    expect(p.admitted.map(a => a.id)).toEqual(["A"]);
    expect(p.running).toEqual([]);
    expect(p.pending).toBe(1);
  });

  it("an after: on a dropped line waits like one on a failed line, and says the line is dropped", () => {
    const file = yamlQueue(
      line("X", "dropped") +
        line("F", "failed") +
        line("AX", "pending", "    after: [X]\n") +
        line("AF", "pending", "    after: [F]\n"),
    );
    const p = planPick(readQueue(file));
    expect(p.admitted).toEqual([]);
    expect(p.reasons.find(r => r.id === "AX")?.why).toBe("after: X (dropped)");
    expect(p.reasons.find(r => r.id === "AF")?.why).toBe("after: F (failed)");
    expect(planPick(readQueue(file)).code).toBe(11);
  });

  it("describeQueue shows a dropped line with its own status, its day and its reason", async () => {
    const file = yamlQueue(line("X", "running"));
    await markQueue(file, "X", "dropped", "closed by the parent");
    const [v] = describeQueue(readQueue(file)).lines;
    expect([v.status, v.ended, v.lastNote, v.reason]).toEqual([
      "dropped",
      today(),
      "closed by the parent",
      undefined,
    ]);
  });

  it("the archive moves an old dropped line, keeps one an open line names, and an archived one still blocks", async () => {
    const NOW = new Date(2026, 10, 9, 12);
    const old = (id: string) => line(id, "dropped", "    ended: 2026-09-01\n");
    const file = yamlQueue(old("D1") + old("D2") + line("OPEN", "pending", "    after: [D2]\n"));
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW });
    expect(r.moved).toEqual(["D1"]);
    expect(r.keptNamed).toEqual(["D2"]);
    expect(formatArchive(r)).toContain("kept (failed or dropped, named by an open after:): D2");
    await addQueueLine(file, { id: "AFTERD", difficulty: 3, after: ["D1"], text: "x" });
    const p = planPick(readQueue(file));
    expect(p.admitted).toEqual([]);
    expect(p.reasons.find(x => x.id === "AFTERD")?.why).toContain("D1 (dropped, archived)");
  });

  it("a window until a line is refused once it is dropped, and dropping the line ends the window", async () => {
    const file = yamlQueue(line("X", "running") + line("Y", "dropped"), "batch_size: 2");
    await expect(setQueueWindow(file, 4, "why", "Y done")).rejects.toThrow(
      "Y is dropped: a window until its mark would never end",
    );
    await setQueueWindow(file, 4, "wider", "X done");
    const r = await markQueue(file, "X", "dropped", "n");
    expect(r.windowRestored?.to).toBe(2);
    expect(readQueue(file).batchSize).toBe(2);
  });

  it("an OWED-DUE line is for a done or failed line, not a dropped one", () => {
    const file = yamlQueue(
      line("X", "dropped", "    on_end_tell_parent: do it\n") +
        line("F", "failed", "    on_end_tell_parent: do it\n"),
    );
    expect(owedDueLines(readQueue(file))).toEqual([
      "OWED-DUE: task=F status=failed sha=none: do it",
    ]);
  });
});

describe("queue archive", () => {
  const NOW = new Date(2026, 10, 9, 12);
  /** A YAML queue in a fresh project; returns its path. */
  function yamlQueue(tasks: string): string {
    const file = queueFile("");
    fs.writeFileSync(file, `batch_size: 2\ntasks:\n${tasks}`);
    return file;
  }
  const old = (id: string, extra = "") =>
    `  - id: ${id}\n    status: done\n    ended: 2026-09-01\n    text: |-\n      brief of ${id}\n      second line\n${extra}`;
  const FILE = `${old("A")}${old("F", "    notes:\n      - from: mark\n        date: 2026-09-01\n        text: n\n").replace("done", "failed")}  - id: NEW\n    status: done\n    ended: 2026-11-08\n  - id: NOEND\n    status: done\n  - id: OPEN\n    after: [A]\n    text: waits\n`;

  describe("archive_after_days (ENG-QUEUE-AUTO-ARCHIVE)", () => {
    const day = (ago: number) => {
      const d = new Date();
      d.setDate(d.getDate() - ago);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const line = (id: string, ended: string) =>
      `  - id: ${id}\n    status: done\n    ended: ${ended}\n    text: x\n`;
    const tasks = () =>
      `${line("OLD", day(40))}${line("FRESH", day(2))}  - id: NEXT\n    after: [OLD]\n    text: y\n`;
    const withKey = (key: string) => {
      const file = yamlQueue(tasks());
      if (key !== "")
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("tasks:", `${key}\ntasks:`));
      return file;
    };

    it("a pick archives the lines older than the key, before admitting", async () => {
      const file = withKey("archive_after_days: 30");
      const r = await pickQueue(file);
      expect(r.archived).toEqual(["OLD"]);
      expect(r.admitted.map(a => a.id)).toEqual(["NEXT"]);
      expect(readQueue(file).lines.map(l => l.id)).toEqual(["FRESH", "NEXT"]);
      expect(fs.readFileSync(archivePath(file), "utf8")).toContain("id: OLD");
      expect(formatPickSummary(r, false)).toContain("archived 1 old line(s)");
    });
    it("no key, no archiving", async () => {
      const file = withKey("");
      const r = await pickQueue(file);
      expect(r.archived).toBeUndefined();
      expect(readQueue(file).lines).toHaveLength(3);
      expect(fs.existsSync(archivePath(file))).toBe(false);
    });
    it("a dry-run pick archives nothing", async () => {
      const file = withKey("archive_after_days: 30");
      const r = await pickQueue(file, { dryRun: true });
      expect(r.archived).toBeUndefined();
      expect(readQueue(file).lines).toHaveLength(3);
    });
    it("a value that is not a whole number of days refuses the pick and writes nothing", async () => {
      const file = withKey("archive_after_days: soon");
      const before = fs.readFileSync(file, "utf8");
      await expect(pickQueue(file)).rejects.toThrow("archive_after_days");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    });
  });
  describe("lessons_every (ENG-DISPATCHER-FOLLOWUPS item 6)", () => {
    const withKey = (key: string): string => {
      const file = yamlQueue("  - id: A\n    text: x\n    difficulty: 3\n");
      if (key !== "")
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("tasks:", `${key}\ntasks:`));
      return file;
    };
    it("a value that is not a whole number of lands refuses the pick, dry-run too, and writes nothing", async () => {
      for (const bad of ["often", "0", "-2", "2.5"]) {
        const file = withKey(`lessons_every: ${bad}`);
        const before = fs.readFileSync(file, "utf8");
        await expect(pickQueue(file)).rejects.toThrow("lessons_every");
        await expect(pickQueue(file, { dryRun: true })).rejects.toThrow("lessons_every");
        expect(fs.readFileSync(file, "utf8")).toBe(before);
      }
    });
    it("a whole number, or no key, picks as before", async () => {
      for (const key of ["lessons_every: 3", ""]) {
        const file = withKey(key);
        expect((await pickQueue(file)).admitted.map(a => a.id)).toEqual(["A"]);
      }
    });
  });
  describe("stale_task_after (ENG-DISPATCHER-SURFACES-STALE-TASKS)", () => {
    const withKey = (key: string): string => {
      const file = yamlQueue("  - id: A\n    text: x\n    difficulty: 3\n");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("tasks:", `${key}\ntasks:`));
      return file;
    };
    it("a value that is not a whole number of minutes refuses the pick", async () => {
      for (const bad of ["often", "0", "-2", "2.5"]) {
        const file = withKey(`stale_task_after: ${bad}`);
        await expect(pickQueue(file)).rejects.toThrow("stale_task_after");
        await expect(pickQueue(file, { dryRun: true })).rejects.toThrow("stale_task_after");
      }
    });
    it("a whole number picks as before", async () => {
      expect((await pickQueue(withKey("stale_task_after: 30"))).admitted.map(a => a.id)).toEqual([
        "A",
      ]);
    });
  });
  it("archive then pick admits a line whose after: is archived", async () => {
    const file = yamlQueue(FILE);
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW });
    expect(r.moved).toEqual(["A", "F"]);
    expect(readQueue(file).lines.map(l => l.id)).not.toContain("A");
    expect(planPick(readQueue(file)).admitted.map(a => a.id)).toContain("OPEN");
  });
  it("an archived failed line still blocks an after: that names it, and a failed line an open line names stays", async () => {
    const file = yamlQueue(FILE.replace("after: [A]", "after: [F]"));
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW });
    expect(r.moved).toEqual(["A"]);
    expect(r.keptNamed).toEqual(["F"]);
    expect(readQueue(file).lines.map(l => l.id)).toContain("F");
  });

  it("an archived failed line is not read as passing: an after: naming it waits", async () => {
    const file = yamlQueue(FILE);
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW });
    expect(r.moved).toContain("F");
    await addQueueLine(file, { id: "AFTERF", difficulty: 3, after: ["F"], text: "x" });
    const p = planPick(readQueue(file));
    expect(p.admitted.map(x => x.id)).not.toContain("AFTERF");
    expect(p.reasons.find(x => x.id === "AFTERF")?.why).toContain("F (failed, archived)");
  });

  it("re-adding an archived id is refused; marking one says it is archived", async () => {
    const file = yamlQueue(FILE);
    await archiveQueue(file, { olderThanDays: 30, now: NOW });
    await expect(addQueueLine(file, { id: "A", text: "again" })).rejects.toThrow("archived");
    await expect(markQueue(file, "A", "running")).rejects.toThrow("is archived (done)");
    await expect(
      addQueueLine(file, { id: "N2", difficulty: 3, after: ["A"], text: "ok" }),
    ).resolves.toMatchObject({ id: "N2" });
  });

  it("a second run moves nothing and writes nothing", async () => {
    const file = yamlQueue(FILE);
    await archiveQueue(file, { olderThanDays: 30, now: NOW });
    const q = fs.readFileSync(file, "utf8");
    const a = fs.readFileSync(archivePath(file), "utf8");
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW });
    expect(r.moved).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe(q);
    expect(fs.readFileSync(archivePath(file), "utf8")).toBe(a);
  });

  it("the move loses no byte of a line: each moved line is the same text in the archive", async () => {
    const file = yamlQueue(FILE);
    await archiveQueue(file, { olderThanDays: 30, now: NOW });
    const arch = fs.readFileSync(archivePath(file), "utf8");
    expect(arch).toContain(old("A"));
    expect(arch).toContain(
      old(
        "F",
        "    notes:\n      - from: mark\n        date: 2026-09-01\n        text: n\n",
      ).replace("done", "failed"),
    );
    const kept = fs.readFileSync(file, "utf8");
    expect(kept).not.toContain("brief of A");
    expect(kept).toContain("id: NEW");
  });

  it("a line with no ended: stays unless include_unended; a recent one stays; dry run writes nothing", async () => {
    const file = yamlQueue(FILE);
    const before = fs.readFileSync(file, "utf8");
    const dry = await archiveQueue(file, { olderThanDays: 30, now: NOW, dryRun: true });
    expect(dry).toMatchObject({ moved: ["A", "F"], unended: 1, dryRun: true });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.existsSync(archivePath(file))).toBe(false);
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW, includeUnended: true });
    expect(r.moved).toEqual(["A", "F", "NOEND"]);
    expect(readQueue(file).lines.map(l => l.id)).toEqual(["NEW", "OPEN"]);
    expect(formatArchive(r)).toContain("archived 3 line(s)");
  });

  it("the age edge: ended exactly N days ago stays, one day older moves", async () => {
    const file = yamlQueue(
      "  - id: E1\n    status: done\n    ended: 2026-10-10\n  - id: E2\n    status: done\n    ended: 2026-10-09\n",
    );
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW });
    expect(r.moved).toEqual(["E2"]);
  });

  it("a crash between the two writes (line in both files) heals on the next run", async () => {
    const file = yamlQueue(FILE);
    await archiveQueue(file, { olderThanDays: 30, now: NOW });
    const arch = fs.readFileSync(archivePath(file), "utf8");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace("tasks:\n", `tasks:\n${old("A")}`),
    );
    const r = await archiveQueue(file, { olderThanDays: 30, now: NOW });
    expect(r.moved).toEqual(["A"]);
    expect(fs.readFileSync(archivePath(file), "utf8")).toBe(arch);
    expect(readQueue(file).lines.map(l => l.id)).not.toContain("A");
  });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
const commit = (repo: string, msg: string): string => {
  git(repo, "commit", "--allow-empty", "-m", msg);
  return git(repo, "rev-parse", "HEAD");
};
/** A real git project with one commit and an empty queue; returns the queue file and the project. */
function gitQueue(): { file: string; proj: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-queue-base-"));
  dirs.push(root);
  const proj = path.join(root, "proj");
  fs.mkdirSync(path.join(proj, ".claude", "batch"), { recursive: true });
  git(proj, "init", "-q");
  commit(proj, "first");
  stubFiles(proj, "a", "b", "c");
  const file = path.join(proj, ".claude", "batch", "q.yaml");
  fs.writeFileSync(file, "batch_size: 2\ntasks: []\n");
  return { file, proj };
}
const fieldsOf = (file: string, id: string): Record<string, unknown> =>
  (YAML.parse(fs.readFileSync(file, "utf8")) as { tasks: Record<string, unknown>[] }).tasks.find(
    t => t.id === id,
  ) ?? {};

describe("queue line base: and text_hash:", () => {
  it("add writes the repo's HEAD as base and the hash of text, touches and owner", async () => {
    const { file, proj } = gitQueue();
    const head = git(proj, "rev-parse", "HEAD");
    await addQueueLine(file, {
      id: "A",
      difficulty: 3,
      touches: ["a/b", "c"],
      owner: "x.y",
      text: "Do A.",
    });
    const t = fieldsOf(file, "A");
    expect(t.base).toBe(head);
    expect(t.text_hash).toBe(textHashOf("Do A.", "a/b, c", "x.y"));
    expect(t.text_hash).toMatch(/^[0-9a-f]{12}$/);
    // the keys are known: no notice, the line is admitted, the view carries them
    const q = readQueue(file);
    expect(q.lines[0].unknownKeys).toEqual([]);
    expect(planPick(q, { dryRun: true }).admitted.map(a => a.id)).toEqual(["A"]);
    expect(describeQueue(q).lines[0]).toMatchObject({ base: head, textHash: t.text_hash });
    // a different brief hashes differently, an equal one equally
    expect(textHashOf("Do B.", "a/b, c", "x.y")).not.toBe(t.text_hash);
    expect(textHashOf(" Do A.\n", "a/b, c", "x.y")).toBe(t.text_hash);
  });

  it("add takes HEAD of the line's own repo: when it has one", async () => {
    const { file, proj } = gitQueue();
    const other = path.join(path.dirname(proj), "other");
    fs.mkdirSync(other);
    git(other, "init", "-q");
    const otherHead = commit(other, "o");
    commit(proj, "second");
    stubFiles(other, "a");
    await addQueueLine(file, { id: "A", difficulty: 3, repo: other, touches: "a", text: "t" });
    expect(fieldsOf(file, "A").base).toBe(otherHead);
  });

  it("a repo that is not git leaves base out, still writes the hash, and raises no error", async () => {
    const file = queueFile(`- [ ] A | touches: a`);
    await addQueueLine(file, { id: "N", difficulty: 3, touches: "n", text: "brief" });
    const t = fieldsOf(file, "N");
    expect("base" in t).toBe(false);
    expect(t.text_hash).toBe(textHashOf("brief", "n", ""));
    // an edit of the brief there drops no error either
    await editQueueLine(file, "N", { text: "other" });
    expect("base" in fieldsOf(file, "N")).toBe(false);
    expect(fieldsOf(file, "N").text_hash).toBe(textHashOf("other", "n", ""));
    // a base left from a repo that is no longer readable does not outlive the brief it was written for
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace("text_hash:", "base: 0123456789abcdef\n    text_hash:"),
    );
    expect(fieldsOf(file, "N").base).toBe("0123456789abcdef");
    await editQueueLine(file, "N", { text: "third" });
    expect("base" in fieldsOf(file, "N")).toBe(false);
  });

  it("an edit of text, touches or owner rewrites both; priority, model and a note do not", async () => {
    const { file, proj } = gitQueue();
    const first = git(proj, "rev-parse", "HEAD");
    await addQueueLine(file, { id: "A", difficulty: 3, touches: "a", owner: "o", text: "one" });
    const h1 = fieldsOf(file, "A").text_hash;
    const second = commit(proj, "second");
    await editQueueLine(file, "A", { priority: "high", model: "sonnet", difficulty: 3 }, "note");
    expect(fieldsOf(file, "A")).toMatchObject({ base: first, text_hash: h1 });
    // the same brief set again is not a change
    await editQueueLine(file, "A", { text: "one", touches: ["a"], owner: "o" });
    expect(fieldsOf(file, "A")).toMatchObject({ base: first, text_hash: h1 });
    await editQueueLine(file, "A", { text: "two" });
    const h2 = fieldsOf(file, "A").text_hash;
    expect(fieldsOf(file, "A")).toMatchObject({ base: second });
    expect(h2).toBe(textHashOf("two", "a", "o"));
    expect(h2).not.toBe(h1);
    const third = commit(proj, "third");
    await editQueueLine(file, "A", { touches: ["a", "b"] });
    expect(fieldsOf(file, "A")).toMatchObject({
      base: third,
      text_hash: textHashOf("two", "a, b", "o"),
    });
    const fourth = commit(proj, "fourth");
    await editQueueLine(file, "A", { owner: "p" });
    expect(fieldsOf(file, "A")).toMatchObject({
      base: fourth,
      text_hash: textHashOf("two", "a, b", "p"),
    });
    // the keys sit before the text
    expect(Object.keys(fieldsOf(file, "A")).slice(-4)).toEqual([
      "base",
      "text_hash",
      "text",
      "notes",
    ]);
  });

  it("a line written before (no base, no hash) stays unknown until its brief is edited", async () => {
    const { file, proj } = gitQueue();
    fs.writeFileSync(
      file,
      "batch_size: 2\ntasks:\n  - id: OLD\n    touches: [ o ]\n    text: |-\n      old brief\n",
    );
    const q = readQueue(file);
    expect(q.lines[0].unknownKeys).toEqual([]);
    expect(describeQueue(q).lines[0].base).toBeUndefined();
    expect(describeQueue(q).lines[0].textHash).toBeUndefined();
    expect(planPick(q, { dryRun: true }).admitted.map(a => a.id)).toEqual(["OLD"]);
    await editQueueLine(file, "OLD", { priority: "high" });
    expect(Object.keys(fieldsOf(file, "OLD"))).not.toContain("base");
    expect(Object.keys(fieldsOf(file, "OLD"))).not.toContain("text_hash");
    await editQueueLine(file, "OLD", { text: "new brief" });
    expect(fieldsOf(file, "OLD")).toMatchObject({
      base: git(proj, "rev-parse", "HEAD"),
      text_hash: textHashOf("new brief", "o", ""),
    });
  });

  it("a mark keeps both; neither key can be set by add or edit", async () => {
    const { file } = gitQueue();
    await addQueueLine(file, { id: "A", difficulty: 3, touches: "a", text: "t" });
    const before = fieldsOf(file, "A");
    await markQueue(file, "A", "running");
    await markQueue(file, "A", "done");
    expect(fieldsOf(file, "A")).toMatchObject({ base: before.base, text_hash: before.text_hash });
    for (const k of ["base", "text_hash"]) {
      await expect(addQueueLine(file, { id: "N", touches: "n", [k]: "x" })).rejects.toThrow(
        `${k} is written by queue_add / queue_edit`,
      );
      await expect(editQueueLine(file, "A", { [k]: "x" })).rejects.toThrow(
        `${k} is written by queue_add / queue_edit`,
      );
    }
    expect(readQueue(file).lines.map(l => l.id)).toEqual(["A"]);
  });
});
