import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";

// ENG-DRIVER-WAKES-DISPATCHER-AT-DEPTH: a driver that reports to the dispatcher that spawned it by SendMessage
// resumes it, and Claude Code then counts the dispatcher's depth from that driver: the next driver it spawns
// has no Agent tool. The PreToolUse hooks hooks.json wires to SendMessage must refuse that call.
const ROOT = path.resolve(import.meta.dirname, "..");
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-driver-report-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const PLUGIN = path.join(scratch, "plugin");
const DISPATCHER = "a75a9c35b92dbd7e7";
const DRIVER = "ac992bef2ea79607a";
const SESSION = "128364a9-1f53-4d0d-8d43-11184c83e782";

beforeAll(async () => {
  fs.cpSync(path.join(ROOT, "hooks"), path.join(PLUGIN, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(PLUGIN, "package.json"), '{"type":"module"}');
  // every hook entry of src, as `npm run build` names it
  const entries = fs.readdirSync(path.join(ROOT, "src")).filter(f => f.endsWith("-hook.ts"));
  await build({
    entryPoints: entries.map(f => path.join(ROOT, "src", f)),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node18",
    banner: {
      js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
    },
    outdir: path.join(PLUGIN, "build"),
    logLevel: "silent",
  });
  // the harness's own record of the driver: who spawned it
  const agents = path.join(scratch, "transcripts", SESSION, "subagents");
  fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(
    path.join(agents, `agent-${DRIVER}.meta.json`),
    JSON.stringify({ agentType: "workflow:driver", parentAgentId: DISPATCHER, spawnDepth: 2 }),
  );
  fs.mkdirSync(path.join(scratch, "project", ".git"), { recursive: true });
});

/** The refusal reasons of every PreToolUse hook hooks.json wires to this tool call, run as the harness runs them. */
function refusals(payload: { tool_name: string } & Record<string, unknown>): string[] {
  const { hooks } = JSON.parse(
    fs.readFileSync(path.join(PLUGIN, "hooks", "hooks.json"), "utf8"),
  ) as {
    hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
  };
  const wired = (hooks.PreToolUse ?? []).filter(
    e =>
      !e.matcher || e.matcher === "*" || new RegExp(`^(?:${e.matcher})$`).test(payload.tool_name),
  );
  return wired
    .flatMap(e => e.hooks)
    .flatMap(({ command }) => {
      const r = spawnSync(command, {
        shell: true,
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN, STATE_DIR: path.join(scratch, "state") },
      });
      if (r.status === 2) return [r.stderr];
      if (!r.stdout.trim()) return [];
      const out = (
        JSON.parse(r.stdout) as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        }
      ).hookSpecificOutput;
      return out?.permissionDecision === "deny" ? [out.permissionDecisionReason ?? ""] : [];
    });
}

const LANDED =
  "RECORDED LAND: LANDED c21172e3 task=ENG-CLOUD-QUESTIONS-BOTH-WAYS tokens worker=0 review=0 rounds=2 lessons=filed 1, triage 0";

function send(to: string, message: unknown, extra: Record<string, unknown> = {}): string[] {
  return refusals({
    hook_event_name: "PreToolUse",
    session_id: SESSION,
    transcript_path: path.join(scratch, "transcripts", `${SESSION}.jsonl`),
    cwd: path.join(scratch, "project"),
    agent_id: DRIVER,
    agent_type: "workflow:driver",
    tool_name: "SendMessage",
    tool_use_id: "toolu_01KfsWmQgkrCNjAtAYKc1fmZ",
    tool_input: { to, message, summary: "a line" },
    ...extra,
  });
}

const metaFile = (agent: string): string =>
  path.join(scratch, "transcripts", SESSION, "subagents", `agent-${agent}.meta.json`);

describe("a driver's report line to the dispatcher that spawned it", () => {
  it("is refused as a SendMessage, naming SubagentHandback", () => {
    const reasons = send(DISPATCHER, LANDED);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("SubagentHandback");
  });

  it.each([
    "LANDED c21172e3 task=A",
    "CLOSED task=A reason=released",
    "NEEDS-PARENT task=A session=s reason=blocked see=state blocked",
    "AWAITING task=A session=s question=look",
    "REPORT task=A session=s see=/tmp/r.md",
    "REBOUND task=A session=s dispatcher=x",
    // a progress line resumes the dispatcher as much as a report does
    "task=A session=s step=work_spawn: waiting.",
  ])("is refused: %s", line => {
    expect(send(DISPATCHER, line)).toHaveLength(1);
  });

  it("passes as a WAITING line", () => {
    expect(send(DISPATCHER, "WAITING task=A session=s agent=a1 step=work")).toEqual([]);
  });

  it("passes to an agent that did not spawn it: a replacement dispatcher, a worker, main", () => {
    for (const to of ["a1111111111111111", "a2222222222222222", "main"])
      expect(send(to, LANDED)).toEqual([]);
  });

  it("passes for an agent that is no task driver, and for the main conversation", () => {
    expect(send(DISPATCHER, LANDED, { agent_type: "general-purpose" })).toEqual([]);
    expect(send(DISPATCHER, LANDED, { agent_type: undefined, agent_id: undefined })).toEqual([]);
  });

  it("passes when the spawner cannot be read", () => {
    expect(send(DISPATCHER, LANDED, { agent_id: "a3333333333333333" })).toEqual([]);
    fs.writeFileSync(metaFile("a4444444444444444"), "{ half");
    expect(send(DISPATCHER, LANDED, { agent_id: "a4444444444444444" })).toEqual([]);
    fs.writeFileSync(metaFile("a5555555555555555"), JSON.stringify({ spawnDepth: 1 }));
    expect(send(DISPATCHER, LANDED, { agent_id: "a5555555555555555" })).toEqual([]);
  });
});
