import { describe, it, expect, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks");

/** Run a hook script with a sandboxed HOME / STATE_DIR / plugin root; its $PPID is this process. */
function runHook(script: string, env: Record<string, string>, payload: object = {}): string {
  const r = spawnSync(process.execPath, [path.join(HOOKS, script)], {
    input: JSON.stringify(payload) + "\n",
    env: { ...process.env, ...env, CLAUDE_SKILLS_DIR: "" },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`${script} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise(r => child.on("exit", r));
  return child.pid!;
}

describe("hooks", () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "wf-hook-"));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function sandbox() {
    const root = tmp();
    const env = {
      HOME: path.join(root, "home"),
      STATE_DIR: path.join(root, "state"),
      CLAUDE_CONFIG_DIR: path.join(root, "config"),
      CLAUDE_PLUGIN_ROOT: path.join(root, "plugin"),
    };
    for (const d of Object.values(env)) fs.mkdirSync(d, { recursive: true });
    return env;
  }

  it("workflow-start.mjs drops context-epoch markers of dead pids, keeps live ones and its own", async () => {
    const env = sandbox();
    const dead = await deadPid();
    const live = process.ppid; // alive, and not the hook's parent
    for (const pid of [dead, live])
      fs.writeFileSync(path.join(env.STATE_DIR, `context-epoch-${pid}`), "1.1\n");
    fs.writeFileSync(path.join(env.STATE_DIR, "context-epoch-notapid"), "x");

    runHook("workflow-start.mjs", env);

    const left = fs
      .readdirSync(env.STATE_DIR)
      .filter(f => f.startsWith("context-epoch-"))
      .sort();
    expect(left).toEqual(
      [`context-epoch-${live}`, `context-epoch-${process.pid}`, "context-epoch-notapid"].sort(),
    );
  });

  const session = (id: string, extra: object) => ({
    session_id: id,
    stack: [{ workflow: "w", current_state: "s", state_visits: {}, total_transitions: 0 }],
    active_frame: 0,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    history: [],
    overrides: {},
    context: {},
    ...extra,
  });
  const writer = (stateDir: string) => (s: { session_id: string }) =>
    fs.writeFileSync(path.join(stateDir, `${s.session_id}.json`), JSON.stringify(s));
  const read = (stateDir: string, id: string) =>
    JSON.parse(fs.readFileSync(path.join(stateDir, `${id}.json`), "utf8"));

  it("workflow-cleanup.mjs suspends this process's sessions and their children (stamped with the ending conversation), ends none", () => {
    const env = sandbox();
    // a ledger-cli stub: nothing may be handed to it any more — no session ends here
    const argsFile = path.join(env.STATE_DIR, "..", "ledger-args");
    fs.mkdirSync(path.join(env.CLAUDE_PLUGIN_ROOT, "build"));
    fs.writeFileSync(
      path.join(env.CLAUDE_PLUGIN_ROOT, "build", "ledger-cli.js"),
      `require("fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`,
    );
    const write = writer(env.STATE_DIR);
    write(
      session("aaaa1111", {
        context: { claude_code_pid: process.pid },
        claude_session_id: "old-conv",
      }),
    );
    write(session("bbbb2222", { parent_session_id: "aaaa1111", context: { claude_code_pid: 1 } }));
    write(session("cccc3333", { context: { claude_code_pid: 1 } }));
    fs.writeFileSync(path.join(env.STATE_DIR, `claude-session-${process.pid}`), "conv-9\n");

    runHook("workflow-cleanup.mjs", env, { session_id: "conv-9", reason: "prompt_input_exit" });

    for (const id of ["aaaa1111", "bbbb2222"]) {
      const s = read(env.STATE_DIR, id);
      expect(s.suspended_at).toBeTruthy();
      expect(s.outcome).toBeUndefined();
      expect(s.stack).toHaveLength(1);
      expect(s.claude_session_id).toBe("conv-9");
      expect(s.history.at(-1).event).toBe("suspend");
    }
    expect(read(env.STATE_DIR, "cccc3333").suspended_at).toBeUndefined();
    expect(fs.existsSync(argsFile)).toBe(false);
    expect(fs.existsSync(path.join(env.STATE_DIR, `claude-session-${process.pid}`))).toBe(false);
  });

  it("workflow-cleanup.mjs keeps an ended session whose `detach:` job is live, past the retention cap", () => {
    const env = sandbox();
    const write = writer(env.STATE_DIR);
    const job = { id: "j", seq: 1, started_at: "2026-01-01T00:00:00.000Z" };
    write(session("aaaa0000", { stack: [], detached_jobs: { look: job } }));
    write(
      session("aaaa1111", {
        stack: [],
        detached_jobs: { look: { ...job, ended_at: job.started_at } },
      }),
    );
    for (const id of ["cccc1111", "cccc2222", "cccc3333"])
      write(session(id, { stack: [], updated_at: "2026-02-01T00:00:00.000Z" }));

    runHook("workflow-cleanup.mjs", env, { session_id: "conv", reason: "other" });

    expect(fs.existsSync(path.join(env.STATE_DIR, "aaaa0000.json"))).toBe(true);
    expect(fs.existsSync(path.join(env.STATE_DIR, "aaaa1111.json"))).toBe(false);
  });

  it("workflow-start.mjs records the conversation id and, on resume, lists that conversation's suspended root sessions", () => {
    const env = sandbox();
    const write = writer(env.STATE_DIR);
    const at = { suspended_at: "2026-10-28T00:00:00.000Z" };
    write(
      session("aaaa1111", {
        ...at,
        claude_session_id: "conv-9",
        stack: [
          { workflow: "batch", current_state: "collect", state_visits: {}, total_transitions: 0 },
        ],
      }),
    );
    write(
      session("bbbb2222", { ...at, claude_session_id: "conv-9", parent_session_id: "aaaa1111" }),
    );
    write(session("cccc3333", { ...at, claude_session_id: "other" }));
    write(session("dddd4444", { claude_session_id: "conv-9" }));

    const out = runHook("workflow-start.mjs", env, { session_id: "conv-9", source: "resume" });
    expect(
      fs.readFileSync(path.join(env.STATE_DIR, `claude-session-${process.pid}`), "utf8").trim(),
    ).toBe("conv-9");
    expect(out).toContain("do NOT call start()");
    expect(out).toContain(
      'aaaa1111: batch @ collect → mcp__plugin_workflow_wf__resume({ session_id: "aaaa1111" })',
    );
    expect(out).not.toContain("bbbb2222");
    expect(out).not.toContain("cccc3333");
    expect(out).not.toContain("dddd4444");

    const fresh = runHook("workflow-start.mjs", env, { session_id: "conv-9", source: "startup" });
    expect(fresh).not.toContain("aaaa1111");
    expect(fresh).toContain("Call mcp__plugin_workflow_wf__start");
  });

  /** A stand-in for build/session-cli.js: records its argv, prints `out` (for the matching command). */
  function stubCli(env: ReturnType<typeof sandbox>, out: Record<string, string>): string {
    const argsFile = path.join(env.STATE_DIR, "..", "cli-args");
    fs.mkdirSync(path.join(env.CLAUDE_PLUGIN_ROOT, "build"), { recursive: true });
    fs.writeFileSync(
      path.join(env.CLAUDE_PLUGIN_ROOT, "build", "session-cli.js"),
      `const a = process.argv.slice(2);
require("fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(a));
const out = ${JSON.stringify(out)}[a[0]];
if (out) console.log(out);`,
    );
    return argsFile;
  }

  it("workflow-start.mjs on resume has the session CLI pick the conversation's sessions up for this process", () => {
    const env = sandbox();
    const argsFile = stubCli(env, {
      pickup: "WORKFLOW SESSIONS PICKED UP\n  picked up: aaaa1111 @ w @ s",
    });
    writer(env.STATE_DIR)(
      session("aaaa1111", {
        suspended_at: "2026-10-28T00:00:00.000Z",
        claude_session_id: "conv-9",
      }),
    );
    const out = runHook("workflow-start.mjs", env, { session_id: "conv-9", source: "resume" });
    expect(JSON.parse(fs.readFileSync(argsFile, "utf8"))).toEqual([
      "pickup",
      env.STATE_DIR,
      "conv-9",
      String(process.pid),
    ]);
    expect(out).toContain("picked up: aaaa1111 @ w @ s");
    expect(out).not.toContain("→ mcp__plugin_workflow_wf__resume");
  });

  it("workflow-start.mjs on resume falls back to listing the suspended roots when the CLI picked nothing up", () => {
    const env = sandbox();
    stubCli(env, {});
    writer(env.STATE_DIR)(
      session("aaaa1111", {
        suspended_at: "2026-10-28T00:00:00.000Z",
        claude_session_id: "conv-9",
      }),
    );
    const out = runHook("workflow-start.mjs", env, { session_id: "conv-9", source: "resume" });
    expect(out).toContain(
      'aaaa1111: w @ s → mcp__plugin_workflow_wf__resume({ session_id: "aaaa1111" })',
    );
  });

  it("workflow-start.mjs on compact prints this process's active sessions after the context-cleared line", () => {
    const env = sandbox();
    const argsFile = stubCli(env, { active: "ACTIVE WORKFLOW SESSIONS\n  aaaa1111: w @ s" });
    const out = runHook("workflow-start.mjs", env, { session_id: "conv-9", source: "compact" });
    expect(JSON.parse(fs.readFileSync(argsFile, "utf8"))).toEqual([
      "active",
      env.STATE_DIR,
      String(process.pid),
    ]);
    expect(out).toContain("Context was cleared");
    expect(out).toContain("ACTIVE WORKFLOW SESSIONS\n  aaaa1111: w @ s");

    const none = sandbox();
    stubCli(none, {});
    expect(runHook("workflow-start.mjs", none, { source: "compact" }).trim()).toBe(
      "Context was cleared. Call status() to check for active session and restore context.",
    );
  });
});
