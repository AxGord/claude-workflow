import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Storage } from "./storage.js";
import { pickUpConversation } from "./takeover.js";

it("restamps the picked-up session tree when a resume is followed by a fork", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wf-pickup-fork-"));
  try {
    const plugin = path.join(dir, "plugin");
    const state = path.join(dir, "state");
    await fs.mkdir(plugin);
    execFileSync(process.execPath, [
      "node_modules/typescript7/bin/tsc",
      "--outDir",
      path.join(plugin, "build"),
    ]);
    await fs.symlink(path.resolve("node_modules"), path.join(plugin, "node_modules"));
    await fs.copyFile("package.json", path.join(plugin, "package.json"));
    const storage = new Storage(state, { eventLog: false });
    const at = new Date().toISOString();
    const base = {
      claude_session_id: "conversation-A",
      context: { claude_code_pid: 1 },
      suspended_at: at,
      started_at: at,
      updated_at: at,
      history: [],
      overrides: {},
      active_frame: 0,
      stack: [
        { workflow: "engine-task", current_state: "work", state_visits: {}, total_transitions: 0 },
      ],
    };
    await storage.write("aaaa1111", { ...base, session_id: "aaaa1111" });
    await storage.write("bbbb2222", {
      ...base,
      session_id: "bbbb2222",
      parent_session_id: "aaaa1111",
    });
    await storage.write("cccc3333", {
      ...base,
      session_id: "cccc3333",
      context: { claude_code_pid: process.pid },
      suspended_at: undefined,
    });

    const hook = path.resolve("hooks/workflow-start.mjs");
    // both runs are children of one process that is not this one, as two SessionStarts of one Claude Code are
    const sequence = `const { spawnSync } = require("node:child_process");
      for (const p of [{ source: "resume", session_id: "conversation-A" }, { source: "fork", session_id: "conversation-B" }]) {
        const r = spawnSync(process.execPath, [process.argv[1]], { input: JSON.stringify(p) + "\\n", stdio: ["pipe", "inherit", "inherit"] });
        if (r.status !== 0) process.exit(r.status ?? 1);
      }`;
    const run = spawnSync(process.execPath, ["-e", sequence, hook], {
      cwd: dir,
      env: {
        ...process.env,
        STATE_DIR: state,
        CLAUDE_PLUGIN_ROOT: plugin,
        CLAUDE_SKILLS_DIR: path.join(dir, "skills"),
        CLAUDE_CONFIG_DIR: dir,
        WORKFLOW_DIR: dir,
      },
      encoding: "utf8",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("WORKFLOW SESSIONS PICKED UP");
    const names = await fs.readdir(state);
    const marker = names.find(name => name.startsWith("claude-session-"));
    expect(marker).toBeDefined();
    expect((await fs.readFile(path.join(state, marker!), "utf8")).trim()).toBe("conversation-B");
    expect([
      storage.read("aaaa1111")?.claude_session_id,
      storage.read("bbbb2222")?.claude_session_id,
    ]).toEqual(["conversation-B", "conversation-B"]);
    expect(names.some(name => name.startsWith("pickup-wake-conversation-B-"))).toBe(true);
    expect(storage.read("cccc3333")?.claude_session_id).toBe("conversation-A");
    expect(
      JSON.parse(await fs.readFile(path.join(state, "conversation-handovers"), "utf8")),
    ).toEqual(
      expect.arrayContaining([expect.arrayContaining(["conversation-A", "conversation-B"])]),
    );
    await storage.update("aaaa1111", cur => cur && { ...cur, suspended_at: at });
    await storage.update("bbbb2222", cur => cur && { ...cur, suspended_at: at });
    const picked = await pickUpConversation(
      storage,
      "conversation-A",
      process.pid,
      at,
      "conversation-C",
    );
    expect(picked.map(s => s.session_id)).toEqual(["aaaa1111"]);
    expect(storage.read("bbbb2222")?.claude_session_id).toBe("conversation-C");
    expect(storage.read("cccc3333")?.claude_session_id).toBe("conversation-A");

    const freshState = path.join(dir, "fresh-state");
    const fresh = new Storage(freshState, { eventLog: false });
    await fresh.write("dddd4444", {
      ...base,
      session_id: "dddd4444",
      context: { claude_code_pid: process.pid },
      suspended_at: undefined,
    });
    const fork = spawnSync(process.execPath, [hook], {
      cwd: dir,
      input: '{"source":"fork","session_id":"conversation-B"}\n',
      encoding: "utf8",
      env: {
        ...process.env,
        STATE_DIR: freshState,
        CLAUDE_PLUGIN_ROOT: plugin,
        CLAUDE_SKILLS_DIR: path.join(dir, "skills"),
        CLAUDE_CONFIG_DIR: dir,
        WORKFLOW_DIR: dir,
      },
    });
    expect(fork.status, fork.stderr).toBe(0);
    expect(fresh.read("dddd4444")?.claude_session_id).toBe("conversation-A");
    expect(await fs.readdir(freshState)).not.toContain("conversation-handovers");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
