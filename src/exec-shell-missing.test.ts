import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupDir, createTestEngine } from "./test-helpers.js";

// A host with no shell for the engine to run a command in (Windows without Git for Windows' sh). The lookup itself is
// pinned in posix-shell.test.ts; this file pins what the engine's own exec entry point tells the caller.
vi.mock("./posix-shell.js", async importOriginal => {
  const original = await importOriginal<typeof import("./posix-shell.js")>();
  return {
    ...original,
    shellCommand: () => {
      throw new Error(original.SHELL_MISSING);
    },
  };
});

const { SHELL_MISSING } = await import("./posix-shell.js");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

const WORKFLOW = {
  initial: "plan",
  states: {
    plan: { prompt: "go", transitions: { go: "run" } },
    run: { type: "exec", command: "echo never", on_success: "done", on_error: "broke" },
    done: { terminal: true, outcome: "complete" },
    broke: { terminal: true, outcome: "fail" },
  },
};

describe("an exec with no shell to run in", () => {
  it("the transition reply names what is missing, though the exec routes to a failure terminal with no prompt", async () => {
    const { engine, dir } = createTestEngine({ w: WORKFLOW });
    dirs.push(dir);
    const { sessionId } = await engine.start("w");
    const reply = await engine.transition(sessionId, "go");
    expect(reply.prompt).toContain(SHELL_MISSING);
    expect(reply.prompt).toContain("Workflow failed.");
  });

  it("a non-terminal failure state's reply carries the line before its own prompt", async () => {
    const { engine, dir } = createTestEngine({
      w: {
        ...WORKFLOW,
        states: {
          ...WORKFLOW.states,
          broke: { prompt: "the exec failed", transitions: { stop: "done" } },
        },
      },
    });
    dirs.push(dir);
    const { sessionId } = await engine.start("w");
    const reply = await engine.transition(sessionId, "go");
    expect(reply.prompt.indexOf(SHELL_MISSING)).toBeGreaterThanOrEqual(0);
    expect(reply.prompt.indexOf(SHELL_MISSING)).toBeLessThan(
      reply.prompt.indexOf("the exec failed"),
    );
  });
});
