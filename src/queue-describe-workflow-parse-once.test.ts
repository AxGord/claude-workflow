import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addQueueLine, describeQueue, readQueue } from "./queue.js";
import { stubFiles } from "./test-helpers.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A git project whose research flow is its own file extending research-task, beside other workflow files. */
function project(): { queue: string; workflows: string[] } {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "wf-describe-parse-"));
  dirs.push(proj);
  const dir = path.join(proj, ".claude", "workflows");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(proj, ".claude", "batch"), { recursive: true });
  stubFiles(proj, "R", ...Array.from({ length: 10 }, (_, i) => `R${i}`));
  const workflows = ["survey", "other"].map(name => path.join(dir, `${name}.yaml`));
  fs.writeFileSync(workflows[0], "name: survey\nextends: research-task\n");
  fs.writeFileSync(workflows[1], "name: other\n");
  execFileSync("git", ["-C", proj, "init", "-q"]);
  const queue = path.join(proj, ".claude", "batch", "q.yaml");
  fs.writeFileSync(queue, "batch_size: 3\ntask_workflow: other\ntasks: []\n");
  return { queue, workflows };
}

describe("describing a queue (ENG-MCP-SERVER-CPU-SATURATED)", () => {
  it("reads each workflow file at most once, however many research lines name no workflow", async () => {
    const { queue, workflows } = project();
    const ids = Array.from({ length: 10 }, (_, i) => `R${i}`);
    for (const id of ids)
      await addQueueLine(queue, {
        id,
        difficulty: 3,
        kind: "research",
        touches: [id],
        text: "t",
      });
    const parsed = readQueue(queue);
    const read = vi.spyOn(fs, "readFileSync");

    const view = describeQueue(parsed);

    expect(view.lines.map(l => l.workflow)).toEqual(ids.map(() => "survey"));
    const reads = workflows.map(
      file =>
        read.mock.calls.filter(c => path.basename(String(c[0])) === path.basename(file)).length,
    );
    for (const n of reads) expect(n).toBeLessThanOrEqual(1);
  });

  it("asks the filesystem about the queue's project, a repo and a touched file once per describe", () => {
    const { queue } = project();
    const proj = path.dirname(path.dirname(path.dirname(queue)));
    const repo = `${proj}-sibling`;
    fs.mkdirSync(repo);
    dirs.push(repo);
    fs.writeFileSync(path.join(repo, "a.ts"), "");
    const line = (id: string, status: string) =>
      `  - id: ${id}\n    status: ${status}\n    repo: ${path.basename(repo)}\n    touches: [ a.ts ]\n    text: t\n`;
    const pending = Array.from({ length: 10 }, (_, i) => line(`P${i}`, "pending")).join("");
    fs.writeFileSync(
      queue,
      `batch_size: 3\noverlap: files\ntasks:\n${line("RUN", "running")}${pending}`,
    );
    const parsed = readQueue(queue);
    // a claim's files are asked about under the repo's real path
    const touched = path.join(fs.realpathSync(repo), "a.ts");
    const stat = vi.spyOn(fs, "statSync");
    const real = vi.spyOn(fs, "realpathSync");

    describeQueue(parsed);

    const asked = (spy: { mock: { calls: unknown[][] } }, p: string) =>
      spy.mock.calls.filter(c => c[0] === p).length;
    expect(asked(stat, path.join(path.dirname(queue), ".git"))).toBe(1);
    expect(asked(stat, repo)).toBe(1);
    expect(asked(stat, touched)).toBe(1);
    expect(asked(real, repo)).toBe(1);
  });

  it("reads a changed workflow file on the next describe", async () => {
    const { queue, workflows } = project();
    await addQueueLine(queue, {
      id: "R",
      difficulty: 3,
      kind: "research",
      touches: ["R"],
      text: "t",
    });
    expect(describeQueue(readQueue(queue)).lines[0]?.workflow).toBe("survey");

    fs.writeFileSync(workflows[0], "name: renamed\nextends: research-task\n");

    expect(describeQueue(readQueue(queue)).lines[0]?.workflow).toBe("renamed");
  });
});
