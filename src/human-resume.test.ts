import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTestEngine, cleanupDir } from "./test-helpers.js";
import { HumanWaitSchema } from "./types.js";
import { runsCommand } from "./trust.js";
import { pickupReport } from "./session-cli.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

async function setup(command?: string) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "human-resume-"));
  dirs.push(cwd);
  const t = createTestEngine({
    look: {
      initial: "work",
      states: {
        work: { prompt: "work", transitions: { next: "hold" } },
        hold: {
          human: { question: "look", ...(command === undefined ? {} : { resume: command }) },
          transitions: { done: "end" },
        },
        end: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(t.dir);
  const started = await t.engine.start("look", undefined, undefined, cwd, undefined, {
    name: "value",
  });
  await t.engine.transition(started.sessionId, "next");
  const s = t.storage.read(started.sessionId)!;
  await t.storage.write(started.sessionId, {
    ...s,
    claude_session_id: "old",
    suspended_at: new Date().toISOString(),
    context: { ...s.context, claude_code_pid: 99999999 },
  });
  return { ...t, cwd, id: started.sessionId };
}

describe("human resume pickup", () => {
  it("runs once before pickup and never on repeated status", async () => {
    const t = await setup("printf '%s\\n' '{{context.name}}' >> resumed");
    await pickupReport(
      t.storage,
      "old",
      process.pid,
      undefined,
      undefined,
      undefined,
      "new",
      undefined,
      s => t.engine.resumeHuman(s),
    );
    expect(fs.readFileSync(path.join(t.cwd, "resumed"), "utf8")).toBe("value\n");
    t.engine.getStatus(t.id);
    t.engine.getStatus(t.id);
    expect(fs.readFileSync(path.join(t.cwd, "resumed"), "utf8")).toBe("value\n");
  });
  it("announces a failure and keeps the wait", async () => {
    const t = await setup("printf 'first\\nlast\\n' >&2; exit 7");
    const report = await pickupReport(
      t.storage,
      "old",
      process.pid,
      undefined,
      undefined,
      undefined,
      "new",
      undefined,
      s => t.engine.resumeHuman(s),
    );
    expect(report).toContain("resume hook failed (exit 7): last");
    expect(t.engine.getStatus(t.id).prompt).toContain("resume hook failed (exit 7): last");
    expect(t.storage.read(t.id)?.human_wait?.state).toBe("hold");
  });
  it("runs on explicit resume and validates and protects the command", async () => {
    const t = await setup("echo once >> resumed");
    const result = await t.engine.resume(t.id);
    expect(result.status.prompt).toContain("HUMAN WAIT");
    expect(fs.readFileSync(path.join(t.cwd, "resumed"), "utf8")).toBe("once\n");
    expect(HumanWaitSchema.safeParse({ question: "look", resume: "" }).success).toBe(false);
    expect(runsCommand({ human: { resume: "echo hi" } })).toBe(true);
  });
  it("keeps a wait without a hook unchanged", async () => {
    const t = await setup();
    const report = await pickupReport(
      t.storage,
      "old",
      process.pid,
      undefined,
      undefined,
      undefined,
      "new",
      undefined,
      s => t.engine.resumeHuman(s),
    );
    expect(report).not.toContain("resume hook failed");
    expect(t.engine.getStatus(t.id).prompt).toContain("HUMAN WAIT");
  });
});
