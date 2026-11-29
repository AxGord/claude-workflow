import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CuratorError, parseCuratorConfig } from "./curator.js";
import { applyPlan, applyQueueAdds, mergeApplied, parsePlan } from "./curator-apply.js";
import { readQueue } from "./queue.js";

// ENG-CURATOR-DIRECT-QUEUES-TOOL-FIXES: under `edits: direct` a proposed tool fix (a `queue-add` op) is added to the
// project's queue by the run itself (queue_add's path), and `memory_meaning_edits: direct` lets a verified memory
// edit that changes a rule's meaning apply; creating a new memory note stays a proposal.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cur-qa-")));
  dirs.push(d);
  return d;
}

const fix = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  difficulty: 4,
  touches: ["src/check.ts"],
  workflow: "w",
  text: "a tool that holds the check",
  ...extra,
});

const planOf = (ops: unknown[]) =>
  parsePlan(JSON.stringify({ jobs: { skills: { found: 1 } }, ops, proposals: [], decisions: [] }), [
    "skills",
  ]);

const qop = (id: string, task: unknown) => ({
  id: `op-${id}`,
  job: "skills",
  op: "queue-add",
  task,
  reason: "a tool can hold it",
});

function queueFile(root: string): string {
  const f = path.join(root, "queue.yaml");
  fs.writeFileSync(
    f,
    "batch_size: 1\ntasks:\n  - {id: TAKEN, status: done, difficulty: 3, touches: [a], text: old}\n",
  );
  return f;
}

const cfg = (root: string, yaml: string) =>
  parseCuratorConfig(yaml, path.join(root, "curator.yaml"), root);

describe("queue-add op: the plan's shape", () => {
  it("a tool fix needs an id, a difficulty, touches and a text; an engine-task line needs a repo", () => {
    const bad = planOf([
      qop("a", { id: "A", text: "no difficulty, no touches" }),
      qop("b", fix("B", { touches: [] })),
      qop("c", fix("C", { workflow: "engine-task" })),
      qop("d", "not an object"),
    ]);
    expect(bad.plan).toBeUndefined();
    const errs = bad.errors.join("\n");
    expect(errs).toMatch(/ops\[0\]\.task\.difficulty/);
    expect(errs).toMatch(/ops\[0\]\.task\.touches/);
    expect(errs).toMatch(/ops\[1\]\.task\.touches/);
    expect(errs).toMatch(/ops\[2\]\.task\.repo: required with workflow: engine-task/);
    expect(errs).toMatch(/ops\[3\]\.task/);
    const ok = planOf([qop("e", fix("E", { workflow: "engine-task", repo: "/x" }))]);
    expect(ok.errors).toEqual([]);
  });
});

describe("queue-add op: consent", () => {
  it("edits: direct adds the line to the queue under its lock, noted with the run", async () => {
    const root = tmp();
    const queue = queueFile(root);
    const config = cfg(root, "edits: direct\njobs:\n  skills: {}\n");
    const plan = planOf([qop("1", fix("FIX-1"))]).plan!;
    // applyPlan leaves the queue-add to the async pass
    expect(applyPlan(plan, {}, config, { memory: [], skills: [] }, "R1")).toEqual({
      applied: [],
      proposed: [],
    });
    const r = await applyQueueAdds(plan, config, queue, "R1", "2026-11-29");
    expect(r.proposed).toEqual([]);
    expect(r.applied).toEqual([
      { id: "op-1", job: "skills", target: queue, commit: null, queued: "FIX-1" },
    ]);
    const line = readQueue(queue).lines.find(l => l.id === "FIX-1");
    expect(line).toMatchObject({ status: "pending" });
    expect(line?.meta).toMatchObject({ difficulty: "4", touches: "src/check.ts", workflow: "w" });
    expect(line?.notes).toEqual([
      {
        from: "curator",
        date: "2026-11-29",
        text: "added by curator run R1 (op-1): a tool can hold it",
      },
    ]);
  });

  it("the default consent adds nothing: the op is a proposal and the queue file is not touched", async () => {
    const root = tmp();
    const queue = queueFile(root);
    const before = fs.readFileSync(queue, "utf8");
    const config = cfg(root, "jobs:\n  skills: {}\n");
    const plan = planOf([qop("1", fix("FIX-1"))]).plan!;
    const r = mergeApplied(
      applyPlan(plan, {}, config, { memory: [], skills: [] }, "R1"),
      await applyQueueAdds(plan, config, queue, "R1"),
    );
    expect(r.applied).toEqual([]);
    expect(r.proposed.map(p => [p.id, p.why])).toEqual([
      ["op-1", "consent: propose (the default; `edits: direct` in the config applies)"],
    ]);
    expect(fs.readFileSync(queue, "utf8")).toBe(before);
  });

  it("a refused add (a taken id, an unknown `kind:`) stays a proposal with the queue's refusal; the good one is added", async () => {
    const root = tmp();
    const queue = queueFile(root);
    const config = cfg(root, "edits: direct\njobs:\n  skills: {}\n");
    const plan = planOf([
      qop("1", fix("TAKEN")),
      qop("2", fix("FIX-2", { kind: "weird" })),
      qop("3", fix("FIX-3")),
    ]).plan!;
    const r = await applyQueueAdds(plan, config, queue, "R1");
    expect(r.applied.map(a => a.queued)).toEqual(["FIX-3"]);
    expect(r.proposed.map(p => p.id)).toEqual(["op-1", "op-2"]);
    expect(r.proposed[0]?.why).toMatch(/^not added: .*TAKEN/);
    expect(readQueue(queue).lines.map(l => l.id)).toEqual(["TAKEN", "FIX-3"]);
  });

  it("a run with no queue file proposes the line", async () => {
    const root = tmp();
    const config = cfg(root, "edits: direct\njobs:\n  skills: {}\n");
    const plan = planOf([qop("1", fix("FIX-1"))]).plan!;
    const r = await applyQueueAdds(plan, config, undefined, "R1");
    expect(r.applied).toEqual([]);
    expect(r.proposed[0]?.why).toBe("not added: the run has no queue file");
  });
});

describe("memory_meaning_edits", () => {
  const setup = () => {
    const root = tmp();
    const mem = path.join(root, "mem");
    fs.mkdirSync(mem);
    fs.writeFileSync(path.join(mem, "MEMORY.md"), "- [A](a.md)\n");
    fs.writeFileSync(path.join(mem, "a.md"), "Always a.\n");
    const state = path.join(root, "state");
    const edit = {
      id: "m1",
      job: "memory",
      op: "replace",
      file: path.join(mem, "a.md"),
      old: "Always a.",
      new: "Never a.",
      meaning: true,
      reason: "a rule now holds it",
    };
    const create = {
      id: "m2",
      job: "memory",
      op: "replace",
      file: path.join(mem, "new.md"),
      old: "",
      new: "A new note.",
      meaning: true,
      reason: "new",
    };
    const plan = parsePlan(
      JSON.stringify({
        jobs: { memory: { found: 2 } },
        ops: [edit, create],
        proposals: [],
        decisions: [],
      }),
      ["memory"],
    ).plan!;
    return { root, mem, state, plan };
  };

  it("the key is propose or direct, default propose", () => {
    expect(cfg("/p", "jobs: {}\n").memoryMeaningEdits).toBe("propose");
    expect(cfg("/p", "memory_meaning_edits: direct\njobs: {}\n").memoryMeaningEdits).toBe("direct");
    expect(() => cfg("/p", "memory_meaning_edits: always\njobs: {}\n")).toThrow(CuratorError);
  });

  it("direct applies a verified meaning edit; the default keeps it proposed; a new note is a proposal either way; no verdict, no edit", () => {
    const { root, mem, state, plan } = setup();
    const targets = { memory: [mem], skills: [] };
    const keep = cfg(root, `edits: direct\njobs:\n  memory: {dirs: [${mem}]}\n`);
    const r0 = applyPlan(plan, { m1: "ok", m2: "ok" }, keep, targets, "R1", state);
    expect(r0.applied).toEqual([]);
    expect(r0.proposed.find(p => p.id === "m1")?.why).toMatch(/^changes a memory rule's meaning/);
    expect(fs.readFileSync(path.join(mem, "a.md"), "utf8")).toBe("Always a.\n");

    const direct = cfg(
      root,
      `edits: direct\nmemory_meaning_edits: direct\njobs:\n  memory: {dirs: [${mem}]}\n`,
    );
    const none = applyPlan(plan, {}, direct, targets, "R1", state);
    expect(none.applied).toEqual([]);
    expect(none.proposed.find(p => p.id === "m1")?.why).toBe("verifier: not verified");

    const r = applyPlan(plan, { m1: "ok", m2: "ok" }, direct, targets, "R1", state);
    expect(r.applied.map(a => a.id)).toEqual(["m1"]);
    expect(fs.readFileSync(path.join(mem, "a.md"), "utf8")).toBe("Never a.\n");
    expect(r.proposed.map(p => [p.id, p.why])).toEqual([
      ["m2", "creates a new memory note: proposed only"],
    ]);
    expect(fs.existsSync(path.join(mem, "new.md"))).toBe(false);
  });

  it("memory_meaning_edits: direct without edits: direct applies nothing", () => {
    const { root, mem, state, plan } = setup();
    const c = cfg(root, `memory_meaning_edits: direct\njobs:\n  memory: {dirs: [${mem}]}\n`);
    const r = applyPlan(plan, { m1: "ok" }, c, { memory: [mem], skills: [] }, "R1", state);
    expect(r.applied).toEqual([]);
    expect(fs.readFileSync(path.join(mem, "a.md"), "utf8")).toBe("Always a.\n");
  });
});
