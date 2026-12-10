import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

it("picks up a newer root from the original transcript after an unrelated resume in the idle gap", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-handover-idle-gap-"));
  const storage = new Storage(dir, { eventLog: false });
  const originalConversation = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const firstRestart = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const secondRestart = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const unrelatedConversation = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const originalRoot = "aaaa1111";
  const newerRoot = "bbbb2222";

  // The hook stamps the new conversation and passes the transcript UUID to pickup.
  const resume = async (transcriptConversation: string, owner: string) => {
    await fs.writeFile(path.join(dir, `claude-session-${process.pid}`), owner + "\n");
    return cliReport(["pickup", dir, transcriptConversation, String(process.pid)]);
  };

  const at = new Date().toISOString();
  const suspendedRoot = (id: string, owner: string): SessionState => ({
    session_id: id,
    claude_session_id: owner,
    context: { claude_code_pid: 1 },
    suspended_at: at,
    started_at: at,
    updated_at: at,
    history: [],
    overrides: {},
    active_frame: 0,
    stack: [{ workflow: "example", current_state: "work", state_visits: {}, total_transitions: 0 }],
  });

  try {
    await storage.write(originalRoot, suspendedRoot(originalRoot, originalConversation));
    expect(await resume(originalConversation, firstRestart)).toContain(
      `picked up: ${originalRoot}`,
    );
    expect(storage.read(originalRoot)?.claude_session_id).toBe(firstRestart);

    await storage.update(originalRoot, session => session && { ...session, stack: [] });
    storage.pruneTerminal(0);
    expect(storage.list()).toEqual([]);
    expect(await resume(unrelatedConversation, unrelatedConversation)).toBe("");

    await storage.write(newerRoot, suspendedRoot(newerRoot, firstRestart));
    const report = await resume(originalConversation, secondRestart);
    expect(report).toContain(`picked up: ${newerRoot}`);
    expect(storage.read(newerRoot)?.claude_session_id).toBe(secondRestart);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
