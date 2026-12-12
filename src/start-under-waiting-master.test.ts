import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { InMemoryStorage } from "./test-helpers.js";

it("does not lose the master tail when starting its selected project workflow", async () => {
  const uptime = vi.spyOn(os, "uptime").mockImplementation(() => process.uptime());
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "wf-waiting-master-"));
  try {
    const templates = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
    const storage = new InMemoryStorage();
    const engine = new Engine(storage, new Loader(templates, cwd, null), new Executor());
    const master = await engine.start("master", undefined, undefined, cwd);
    await engine.setContext(master.sessionId, "project_workflow", "planning");
    await engine.transition(master.sessionId, "project");

    const before = storage.readAll().length;
    await expect(
      engine.start("planning", undefined, undefined, cwd, undefined, undefined, "intentional root"),
    ).rejects.toThrow(/modify[\s\S]*execute/i);
    expect(storage.readAll()).toHaveLength(before);
    expect(storage.read(master.sessionId)?.stack[0].current_state).toBe("run_project");

    // A linked child start remains supported while the master is waiting.
    const child = await engine.start("planning", undefined, master.sessionId, cwd);
    expect(storage.read(child.sessionId)?.parent_session_id).toBe(master.sessionId);
    expect(storage.read(child.sessionId)?.root_session_id).toBe(master.sessionId);

    // A different workflow can still be started deliberately under the same process.
    const other = await engine.start(
      "coding",
      undefined,
      undefined,
      cwd,
      undefined,
      undefined,
      "different workflow",
    );
    expect(storage.read(other.sessionId)?.root_session_id).toBe(other.sessionId);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    uptime.mockRestore();
  }
});
