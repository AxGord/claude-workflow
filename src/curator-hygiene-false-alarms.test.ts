import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCuratorConfig } from "./curator.js";
import { hygieneFindings } from "./curator-counts.js";
import { addQueueLine, editQueueLine, parseQueue } from "./queue.js";

// ENG-CURATOR-HYGIENE-FALSE-ALARMS: the hygiene job reported lines that break no check.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const findings = (lines: string[]): string[] => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cur-hyg-")));
  dirs.push(project);
  const queue = parseQueue(
    ["batch_size: 2", "tasks:", ...lines].join("\n"),
    path.join(project, "q.yaml"),
  );
  const job = parseCuratorConfig(
    "jobs:\n  hygiene:\n    require: [touches, difficulty]\n    forbid_words: [acme]\n",
    "c.yaml",
    project,
  ).jobs[0];
  return hygieneFindings(queue, job, project, new Set()).map(f => `${f.id} ${f.check}`);
};

// longer than any prefix a comparison could keep: a user call quoted at the head of split lines
const QUOTE = "User, quoted: please split this work into several lines. ".repeat(6);

describe("curator hygiene job: false alarms", () => {
  it("lines that share only their opening quote are no duplicate; the same whole text is", () => {
    expect(
      findings([
        `  - {id: A, status: pending, difficulty: 3, touches: [a], text: "${QUOTE}Part one: the parser."}`,
        `  - {id: B, status: pending, difficulty: 3, touches: [b], text: "${QUOTE}Part two: the writer."}`,
        `  - {id: C, status: pending, difficulty: 3, touches: [c], text: "${QUOTE}Part one: the parser."}`,
      ]),
    ).toEqual(["C duplicate"]);
  });

  it("a parked line needs none of the required keys", () => {
    expect(
      findings([
        "  - {id: PARKED, status: pending, parked: true, text: one}",
        "  - {id: LIVE, status: pending, text: two}",
      ]),
    ).toEqual(["LIVE require", "LIVE require"]);
  });

  it("a write asks no required key of a parked line, and unparking it without them is refused", async () => {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cur-hyg-")));
    dirs.push(project);
    fs.mkdirSync(path.join(project, ".git"));
    fs.mkdirSync(path.join(project, ".claude", "batch"), { recursive: true });
    fs.writeFileSync(
      path.join(project, ".claude", "curator.yaml"),
      "jobs:\n  hygiene:\n    require: [touches]\n",
    );
    const file = path.join(project, ".claude", "batch", "q.yaml");
    fs.writeFileSync(file, "batch_size: 2\ntasks: []\n");

    await addQueueLine(file, { id: "P", parked: true, difficulty: 3, text: "later" });
    await expect(editQueueLine(file, "P", { parked: false })).rejects.toThrow(/no touches:/);
  });

  it("a forbidden word in a done line is not reported; in a parked or failed line it is", () => {
    expect(
      findings([
        "  - {id: DONE, status: done, difficulty: 3, touches: [a], text: acme one}",
        "  - {id: PARKED, status: backlog, parked: true, text: acme two}",
        "  - {id: FAILED, status: failed, difficulty: 3, touches: [c], text: acme three}",
      ]),
    ).toEqual(["PARKED forbidden-word", "FAILED forbidden-word"]);
  });
});
