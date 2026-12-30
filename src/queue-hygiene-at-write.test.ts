import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCuratorConfig } from "./curator.js";
import { applyHygieneFills, doneLine } from "./curator-apply.js";
import { type CountInput, countJob, hygieneFindings } from "./curator-counts.js";
import {
  addQueueLine,
  addQueueLines,
  editQueueLine,
  formatAddBatch,
  QueueError,
  readQueue,
} from "./queue.js";
import { singleValue } from "./queue-hygiene.js";
import { stubFiles } from "./test-helpers.js";

// ENG-QUEUE-HYGIENE-AT-WRITE: the project's curator hygiene rules (`require`, `rules`, `forbid_words`) are applied
// when a line is written. A rule whose pattern admits exactly one value fills the missing key in (and the answer
// says so); any other violation refuses the write and names the rule. The curator's hygiene job applies the same
// fills to the lines already in the queue and lists them under Done.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Project {
  readonly root: string;
  readonly queue: string;
  readonly engine: string;
}

/** A project (a git root) with a curator config whose hygiene job is `hygiene(engine)`, a queue and an engine repo dir. */
function project(hygiene: (engine: string) => string, extra = "edits: direct\n"): Project {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-hyg-")));
  dirs.push(root);
  fs.mkdirSync(path.join(root, ".git"));
  const engine = path.join(root, "engine");
  fs.mkdirSync(path.join(engine, ".git"), { recursive: true });
  fs.mkdirSync(path.join(root, ".claude", "batch"), { recursive: true });
  stubFiles(root, "a");
  stubFiles(engine, "a");
  fs.writeFileSync(
    path.join(root, ".claude", "curator.yaml"),
    `${extra}jobs:\n  hygiene:\n${hygiene(engine)
      .split("\n")
      .map(l => `    ${l}`)
      .join("\n")}\n`,
  );
  const queue = path.join(root, ".claude", "batch", "q.yaml");
  fs.writeFileSync(queue, "batch_size: 2\ntasks: []\n");
  return { root, queue, engine };
}

const RULES = (engine: string): string =>
  [
    "require: [touches]",
    "rules:",
    `  - { match: { kind: "^research$" }, require: { workflow: "^research-task$" } }`,
    `  - { match: { id: "^ENG-" }, require: { workflow: "^engine-task$", repo: '^${esc(engine)}$' } }`,
    "forbid_words: [acme]",
  ].join("\n");

const base = { difficulty: 3, touches: ["a"], text: "a brief" };

const refusal = async (go: () => Promise<unknown>): Promise<string> => {
  try {
    await go();
  } catch (err) {
    expect(err).toBeInstanceOf(QueueError);
    return (err as Error).message;
  }
  throw new Error("the write was not refused");
};

describe("singleValue: a pattern that admits exactly one value", () => {
  it("reads ^literal$ with escaped characters, and nothing else", () => {
    expect(singleValue("^research-task$")).toBe("research-task");
    expect(singleValue("^/a/b\\.c$")).toBe("/a/b.c");
    for (const p of ["^/", "research-task", "^a|b$", "^(a)$", "^a.$", "^a*$", "^$", "^\\d$", 7])
      expect(singleValue(p)).toBeNull();
  });
});

describe("queue_add applies the hygiene rules", () => {
  it("a research line without a workflow gets research-task, and the answer says so", async () => {
    const p = project(RULES);
    const r = await addQueueLine(p.queue, { id: "R1", kind: "research", ...base });
    expect(r.filled).toEqual(['workflow: research-task (matches {"kind":"^research$"})']);
    expect(readQueue(p.queue).lines[0]?.meta.workflow).toBe("research-task");
  });

  it("an ENG line gets its repo and engine-task", async () => {
    const p = project(RULES);
    const r = await addQueueLine(p.queue, { id: "ENG-A", ...base });
    expect(r.filled?.map(f => f.split(" ")[0])).toEqual(["workflow:", "repo:"]);
    expect(readQueue(p.queue).lines[0]?.meta).toMatchObject({
      workflow: "engine-task",
      repo: p.engine,
    });
  });

  it("a value the line sets itself is kept, and a wrong one refuses the write naming the rule", async () => {
    const p = project(RULES);
    const ok = await addQueueLine(p.queue, {
      id: "R1",
      kind: "research",
      workflow: "research-task",
      ...base,
    });
    expect(ok.filled).toBeUndefined();
    const why = await refusal(() =>
      addQueueLine(p.queue, { id: "R2", kind: "research", workflow: "other", ...base }),
    );
    expect(why).toMatch(/R2: refused by the hygiene rules of .*curator\.yaml/);
    expect(why).toMatch(/workflow is "other", wants \/\^research-task\$\//);
    expect(readQueue(p.queue).lines.map(l => l.id)).toEqual(["R1"]);
  });

  it("a forbidden word, a missing required key and a non-literal pattern each refuse and write nothing", async () => {
    const p = project(e =>
      RULES(e).replace(
        "rules:\n",
        'rules:\n  - { match: { id: "^BAD-" }, require: { owner: "^x" } }\n',
      ),
    );
    const word = await refusal(() =>
      addQueueLine(p.queue, { id: "W", ...base, text: "ACME corp" }),
    );
    expect(word).toMatch(/holds "acme"/);
    const touches = await refusal(() =>
      addQueueLine(p.queue, { id: "T", difficulty: 3, text: "t" }),
    );
    expect(touches).toMatch(/no touches:/);
    const open = await refusal(() => addQueueLine(p.queue, { id: "BAD-1", ...base }));
    expect(open).toMatch(/matches \{"id":"\^BAD-"\}: owner is null, wants \/\^x\//);
    expect(readQueue(p.queue).lines).toEqual([]);
  });

  it("a project without a hygiene job, and a backlog line's missing touches, are not judged", async () => {
    const p = project(() => "require: [touches]");
    await addQueueLine(p.queue, { id: "B", status: "backlog", difficulty: 3, text: "t" });
    const none = project(() => "enabled: false");
    await addQueueLine(none.queue, { id: "N", difficulty: 3, text: "no touches, no rules" });
    expect(readQueue(none.queue).lines.map(l => l.id)).toEqual(["N"]);
  });

  it("queue_add_batch fills each line, and refuses the whole list naming the failing line", async () => {
    const p = project(RULES);
    const r = await addQueueLines(p.queue, [
      { id: "R1", kind: "research", ...base },
      { id: "ENG-B", ...base },
    ]);
    expect(r.filled.map(f => f.id)).toEqual(["R1", "ENG-B"]);
    expect(formatAddBatch(r)).toMatch(
      /; R1 filled by the project's hygiene rules: workflow: research-task/,
    );
    const why = await refusal(() =>
      addQueueLines(p.queue, [
        { id: "OK", ...base },
        { id: "W", ...base, text: "acme" },
      ]),
    );
    expect(why).toMatch(/nothing written/);
    expect(why).toMatch(/line 2 \(W\): refused by the hygiene rules/);
    expect(readQueue(p.queue).lines.map(l => l.id)).toEqual(["R1", "ENG-B"]);
  });
});

describe("queue_edit applies the hygiene rules", () => {
  const withLine = (p: Project, line: string): void =>
    fs.writeFileSync(p.queue, `batch_size: 2\ntasks:\n  - ${line}\n`);

  it("an edit that makes a line a research line fills its workflow", async () => {
    const p = project(RULES);
    withLine(p, "{id: L, status: pending, difficulty: 3, touches: [a], text: t}");
    const r = await editQueueLine(p.queue, "L", { kind: "research" });
    expect(r.filled).toEqual(['workflow: research-task (matches {"kind":"^research$"})']);
    expect(readQueue(p.queue).lines[0]?.meta).toMatchObject({
      kind: "research",
      workflow: "research-task",
    });
  });

  it("an edit that writes a forbidden word or a wrong value is refused; one that leaves an old violation alone goes through", async () => {
    const p = project(RULES);
    withLine(p, "{id: L, status: pending, difficulty: 3, text: t}");
    // L already lacks touches: a priority edit does not make that worse
    await editQueueLine(p.queue, "L", { priority: "high" });
    const word = await refusal(() => editQueueLine(p.queue, "L", {}, "Acme asked"));
    expect(word).toMatch(/holds "acme"/);
    const wrong = await refusal(() =>
      editQueueLine(p.queue, "L", { kind: "research", workflow: "x" }),
    );
    expect(wrong).toMatch(/workflow is "x", wants/);
    expect(readQueue(p.queue).lines[0]?.meta.priority).toBe("high");
    expect(readQueue(p.queue).lines[0]?.notes).toEqual([]);
  });
});

describe("the curator's hygiene job applies a single-value fill", () => {
  const written = (p: Project): void =>
    fs.writeFileSync(
      p.queue,
      [
        "batch_size: 2",
        "tasks:",
        "  - {id: R, status: pending, difficulty: 3, kind: research, touches: [a], text: r}",
        "  - {id: J, status: pending, difficulty: 3, touches: [a], text: j}",
        "  - {id: ENG-J, status: pending, difficulty: 3, touches: [a], text: e}",
        "  - {id: RUN, status: running, difficulty: 3, kind: research, touches: [a], text: running}",
        "",
      ].join("\n"),
    );
  const config = (p: Project, edits: string) =>
    parseCuratorConfig(
      fs
        .readFileSync(path.join(p.root, ".claude", "curator.yaml"), "utf8")
        .replace("edits: direct", edits),
      path.join(p.root, ".claude", "curator.yaml"),
      p.root,
    );

  it("fills the pending lines, reports them as Done, and leaves a running line alone", async () => {
    const p = project(RULES);
    written(p);
    const job = config(p, "edits: direct").jobs[0];
    const fills = hygieneFindings(readQueue(p.queue), job, p.root, new Set(), true).filter(
      f => f.fill,
    );
    expect(fills.map(f => f.id)).toEqual(["R", "ENG-J", "ENG-J"]);
    const r = await applyHygieneFills(config(p, "edits: direct"), p.queue, "RUN-1", ["hygiene"]);
    expect(r.proposed).toEqual([]);
    expect(r.applied.map(a => a.filled?.split(":")[0])).toEqual(["R", "ENG-J"]);
    expect(r.applied.map(doneLine)[0]).toMatch(
      /^- hygiene-fill-R \(hygiene\) filled R: workflow: research-task/,
    );
    const lines = readQueue(p.queue).lines;
    expect(lines.find(l => l.id === "R")?.meta.workflow).toBe("research-task");
    expect(lines.find(l => l.id === "ENG-J")?.meta).toMatchObject({
      workflow: "engine-task",
      repo: p.engine,
    });
    expect(lines.find(l => l.id === "R")?.notes[0]).toMatchObject({ from: "curator" });
    expect(lines.find(l => l.id === "RUN")?.meta.workflow).toBeUndefined();
  });

  it("applies nothing under edits: propose, nor when the hygiene job is not among the run's jobs", async () => {
    const p = project(RULES);
    written(p);
    const before = fs.readFileSync(p.queue, "utf8");
    const propose = await applyHygieneFills(config(p, "edits: propose"), p.queue, "R", ["hygiene"]);
    expect(propose.applied).toEqual([]);
    const other = await applyHygieneFills(config(p, "edits: direct"), p.queue, "R", ["memory"]);
    expect(other.applied).toEqual([]);
    expect(fs.readFileSync(p.queue, "utf8")).toBe(before);
  });
});

describe("a hygiene finding carries `fill` only when the apply step will apply it", () => {
  const queueOf = (p: Project) => {
    fs.writeFileSync(
      p.queue,
      [
        "batch_size: 2",
        "tasks:",
        "  - {id: R, status: pending, difficulty: 3, kind: research, touches: [a], text: r}",
        "  - {id: RUN, status: running, difficulty: 3, kind: research, touches: [a], text: running}",
        "",
      ].join("\n"),
    );
    return readQueue(p.queue);
  };
  const countsOf = (p: Project, edits: string) => {
    const config = parseCuratorConfig(
      fs
        .readFileSync(path.join(p.root, ".claude", "curator.yaml"), "utf8")
        .replace("edits: direct", edits),
      path.join(p.root, ".claude", "curator.yaml"),
      p.root,
    );
    const input = {
      ctx: { config, state: { jobs: {} } },
      job: config.jobs[0],
      queue: queueOf(p),
      ledger: [],
      liveTasks: new Set<string>(),
    } as unknown as CountInput;
    return (countJob(input).json as { findings: { id: string; check: string; fill?: unknown }[] })
      .findings;
  };

  it("under edits: direct only the pending line's finding has a fill; the running line's stays a plain finding", () => {
    const rule = countsOf(project(RULES), "edits: direct").filter(f => f.check === "rule");
    expect(rule.map(f => [f.id, f.fill !== undefined])).toEqual([
      ["R", true],
      ["RUN", false],
    ]);
  });

  it("under edits: propose (the default) no finding has a fill, so the judge proposes each", () => {
    const rule = countsOf(project(RULES), "edits: propose").filter(f => f.check === "rule");
    expect(rule.map(f => [f.id, f.fill !== undefined])).toEqual([
      ["R", false],
      ["RUN", false],
    ]);
  });
});

describe("queue_edit reports what it changed", () => {
  it("a key set to the value it already holds is no change", async () => {
    const p = project(RULES);
    fs.writeFileSync(
      p.queue,
      "batch_size: 2\ntasks:\n  - {id: L, status: pending, difficulty: 3, touches: [a], workflow: w, text: t}\n",
    );
    expect((await editQueueLine(p.queue, "L", { workflow: "w" })).changed).toEqual([]);
    expect((await editQueueLine(p.queue, "L", { workflow: "v" })).changed).toEqual(["workflow"]);
  });
});
