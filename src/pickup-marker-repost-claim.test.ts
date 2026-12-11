import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";

it("retains the prepared pickup claim when another root is posted", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pickup-repost-"));
  const owner = "conversation";
  const pid = process.ppid;
  const storage = new Storage(dir, { eventLog: false });
  const at = new Date().toISOString();
  const addRoot = async (id: string) =>
    storage.write(id, {
      session_id: id,
      claude_session_id: owner,
      context: { claude_code_pid: 1 },
      suspended_at: at,
      started_at: at,
      updated_at: at,
      history: [],
      overrides: {},
      stack: [
        { workflow: "example", current_state: "work", state_visits: {}, total_transitions: 0 },
      ],
      active_frame: 0,
    });
  const pickup = () => cliReport(["pickup", dir, owner, String(pid)]);
  const wake = (action: string, token?: string) =>
    cliReport([`${action}-pickup-wake`, dir, owner, ...(token ? [token] : [])]);
  try {
    await fs.writeFile(path.join(dir, `claude-session-${pid}`), owner);
    await addRoot("aaaa1111");
    expect(await pickup()).toContain("aaaa1111");
    const token = await wake("claim");
    expect(token).toBeTruthy();
    const first = await wake("prepare", token);
    expect(first).toContain("aaaa1111");
    await addRoot("bbbb2222");
    expect(await pickup()).toContain("bbbb2222");
    const secondToken = await wake("claim");
    const confirmed = await wake("confirm", token);
    expect(secondToken).toBe("");
    expect(confirmed).toBe("ok");
    const next = await wake("claim");
    const later = next ? await wake("prepare", next) : "";
    const delivered = first + later;
    expect(delivered.match(/picked up: aaaa1111/g)).toHaveLength(1);
    expect(delivered.match(/picked up: bbbb2222/g)).toHaveLength(1);
    expect(await wake("confirm", next)).toBe("ok");
    expect(await wake("claim")).toBe("");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
