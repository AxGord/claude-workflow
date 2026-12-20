import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "hooks",
  "workflow-start.mjs",
);

describe("workflow-start.mjs without jq", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("does its whole work on an empty PATH: no jq, no sh (its children run on its own node)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-hook-nojq-"));
    dirs.push(root);
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    const env = {
      HOME: path.join(root, "home"),
      USERPROFILE: path.join(root, "home"),
      STATE_DIR: path.join(root, "state"),
      CLAUDE_CONFIG_DIR: path.join(root, "config"),
      CLAUDE_PLUGIN_ROOT: path.join(root, "plugin"),
      CLAUDE_SKILLS_DIR: path.join(root, "skills"),
      PATH: bin,
    };
    for (const d of [env.HOME, env.STATE_DIR, env.CLAUDE_CONFIG_DIR, env.CLAUDE_PLUGIN_ROOT])
      fs.mkdirSync(d, { recursive: true });
    const at = "2026-10-28T00:00:00.000Z";
    fs.writeFileSync(
      path.join(env.STATE_DIR, "aaaa1111.json"),
      JSON.stringify({
        session_id: "aaaa1111",
        claude_session_id: "abc123",
        suspended_at: at,
        active_frame: 0,
        stack: [{ workflow: "batch", current_state: "collect" }],
      }),
    );

    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ source: "resume", session_id: "abc123" }) + "\n",
      env,
      encoding: "utf8",
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    // the conversation stamp and the resume listing, which once needed jq
    expect(fs.readFileSync(path.join(env.STATE_DIR, `claude-session-${process.pid}`), "utf8")).toBe(
      "abc123\n",
    );
    expect(r.stdout).toContain(
      'aaaa1111: batch @ collect → mcp__plugin_workflow_wf__resume({ session_id: "aaaa1111" })',
    );
    expect(r.stdout).not.toMatch(/jq/i);
  });

  it("is no install prerequisite in README and the getting-started page: the hooks run on node alone", () => {
    const root = path.resolve(path.dirname(HOOK), "..");
    for (const doc of ["README.md", path.join("docs", "getting-started.md")]) {
      const text = fs.readFileSync(path.join(root, doc), "utf8");
      expect(text, doc).toMatch(/Prerequisites[^\n]*Node\.js 22/);
      expect(text, doc).not.toMatch(/`jq`[^\n]*on your `PATH`/);
    }
  });
});
