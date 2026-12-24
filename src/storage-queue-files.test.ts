import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const session = (id: string, queueFile: string): SessionState => ({
  session_id: id,
  stack: [],
  active_frame: -1,
  started_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  history: [],
  overrides: {},
  context: { queue_file: queueFile },
});

describe("the dashboard's queue file list (ENG-MCP-SERVER-CPU-SATURATED)", () => {
  it("parses a session file again only after it changed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-queue-files-"));
    dirs.push(dir);
    const storage = new Storage(dir);
    await storage.write("s1", session("s1", "/q/one.yaml"));
    await storage.write("s2", session("s2", "/q/two.yaml"));
    expect(storage.queueFiles()).toEqual(["/q/one.yaml", "/q/two.yaml"]);

    const read = vi.spyOn(storage, "read");
    expect(storage.queueFiles()).toEqual(["/q/one.yaml", "/q/two.yaml"]);
    expect(read).not.toHaveBeenCalled();

    await storage.write("s2", session("s2", "/q/three.yaml"));
    read.mockClear();
    expect(storage.queueFiles()).toEqual(["/q/one.yaml", "/q/three.yaml"]);
    expect(read.mock.calls).toEqual([["s2"]]);

    storage.delete("s1");
    expect(storage.queueFiles()).toEqual(["/q/three.yaml"]);
  });
});
