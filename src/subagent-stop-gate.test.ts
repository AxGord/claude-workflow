import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const hooks = path.resolve(import.meta.dirname, "../hooks");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wf-subagent-stop-"));
const plugin = path.join(scratch, "plugin");
const cwd = path.join(scratch, "project");
const env = { ...process.env, STATE_DIR: path.join(scratch, "state") };
const script = path.join(plugin, "hooks", "subagent-stop-gate.sh");

beforeAll(async () => {
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  fs.mkdirSync(path.dirname(script), { recursive: true });
  for (const name of ["subagent-stop-gate.sh", "agent-cap-gate.sh"]) {
    const target = path.join(plugin, "hooks", name);
    fs.copyFileSync(path.join(hooks, name), target);
    fs.chmodSync(target, 0o755);
  }
  fs.writeFileSync(path.join(plugin, "package.json"), '{"type":"module"}');
  await build({
    entryPoints: [
      path.join(import.meta.dirname, "subagent-stop-hook.ts"),
      path.join(import.meta.dirname, "agent-cap-hook.ts"),
    ],
    bundle: true,
    platform: "node",
    format: "esm",
    banner: {
      js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
    },
    outdir: path.join(plugin, "build"),
    logLevel: "silent",
  });
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

function transcript(name: string, ...records: (object | string)[]): string {
  const file = path.join(scratch, `${name}.jsonl`);
  fs.writeFileSync(
    file,
    records
      .map(record => (typeof record === "string" ? record : JSON.stringify(record)))
      .join("\n"),
  );
  return file;
}

function call(id: string, name = "Bash"): object {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name }] },
  };
}

function result(
  id: string,
  content: string | object[],
  toolUseResult?: { stdout: string; backgroundTaskId: string },
): object {
  return {
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    toolUseResult,
  };
}

const started = (id: string) => `Command running in background with ID: ${id}. Output follows.`;
const shell = (id: string, command: string, status = "running") => ({
  id,
  type: "shell",
  status,
  command,
});
const own = shell("b123", "npm test");
const foreign = shell("b1234", "npm run build");
const payload = (agent_transcript_path: string) => ({
  cwd,
  hook_event_name: "SubagentStop",
  session_id: "sess",
  agent_id: "worker",
  agent_transcript_path,
  background_tasks: [own, foreign],
});
const run = (p: object, hook = script) =>
  spawnSync("sh", [hook], { input: JSON.stringify(p), encoding: "utf8", env });

describe("SubagentStop background shells", () => {
  it("blocks only the running shell IDs launched by this agent, including Bash timeouts", () => {
    const auto = shell("b-auto", "npm run check:static");
    const file = transcript(
      "owned",
      call("explicit"),
      result("explicit", [{ type: "text", text: started(own.id) }]),
      "{incomplete",
      call("foreground"),
      result(
        "foreground",
        `Command did not complete within its 120s timeout and was moved to the background (ID: ${auto.id})`,
      ),
    );
    const r = run({ ...payload(file), background_tasks: [foreign, own, auto] });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain('b123 ("npm test")');
    expect(r.stderr).toContain('b-auto ("npm run check:static")');
    expect(r.stderr).not.toContain(foreign.id);
    expect(r.stderr).toContain(
      "Await them in a foreground call or stop them with TaskStop, then hand back",
    );
  });

  it("blocks a timed-out Bash shell when stdout precedes the background notice", () => {
    const stdout = "Checking TypeScript sources...\n";
    const file = transcript(
      "timeout-after-output",
      call("foreground"),
      result(
        "foreground",
        `${stdout}\nCommand did not complete within its 120s timeout and was moved to the background (ID: ${own.id})`,
        { stdout, backgroundTaskId: own.id },
      ),
    );
    const r = run(payload(file));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('b123 ("npm test")');
    expect(r.stderr).not.toContain(foreign.id);
  });

  it("passes a foreign shell even when its ID appears in this agent's transcript", () => {
    const main = transcript("main", call("main"), result("main", started(foreign.id)));
    const file = transcript(
      "foreign",
      call("read", "Read"),
      result("read", started(foreign.id), { stdout: "", backgroundTaskId: foreign.id }),
      call("inspect"),
      result("inspect", `A log quotes: ${started(foreign.id)}`),
      { type: "assistant", message: { content: [{ type: "text", text: started(foreign.id) }] } },
    );
    const r = run({ ...payload(file), transcript_path: main, background_tasks: [foreign] });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  });

  it("passes an owned shell that ended and a running task of another type", () => {
    const file = transcript("inactive", call("bash"), result("bash", started(own.id)));
    const p = payload(file);
    expect(run({ ...p, background_tasks: [{ ...own, status: "completed" }] }).status).toBe(0);
    expect(run({ ...p, background_tasks: [{ ...own, type: "subagent" }] }).status).toBe(0);
  });

  it("passes an active stop-hook retry even with an owned running shell", () => {
    const file = transcript("retry", call("bash"), result("bash", started(own.id)));
    const r = run({ ...payload(file), stop_hook_active: true });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
  });

  it("passes when the agent transcript is unreadable", () => {
    const r = run(payload(path.join(scratch, "absent.jsonl")));
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("the stop passes");
  });

  it("registers an executable SubagentStop hook without a separate cap release", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(hooks, "hooks.json"), "utf8")) as {
      hooks: { SubagentStop: { hooks: { command: string }[] }[] };
    };
    expect(manifest.hooks.SubagentStop.flatMap(entry => entry.hooks.map(h => h.command))).toEqual([
      '[ ! -f "${CLAUDE_PLUGIN_ROOT}"/hooks/subagent-stop-gate.sh ] || exec "${CLAUDE_PLUGIN_ROOT}"/hooks/subagent-stop-gate.sh',
    ]);
    fs.accessSync(path.join(hooks, path.basename(script)), fs.constants.X_OK);
  });

  it("releases the agent-cap slot only after a passing stop", () => {
    const settings = path.join(cwd, ".claude", "workflows");
    fs.mkdirSync(settings, { recursive: true });
    fs.writeFileSync(path.join(settings, "settings.yaml"), "agents: { max_live: 1 }");
    try {
      const file = transcript("counted", call("bash"), result("bash", started(own.id)));
      const p = payload(file);
      const cap = path.join(plugin, "hooks", "agent-cap-gate.sh");
      const spawn = () => run({ ...p, hook_event_name: "PreToolUse", tool_name: "Agent" }, cap);
      expect(spawn().stdout).toBe("");
      expect(run({ ...p, hook_event_name: "SubagentStart" }, cap).status).toBe(0);
      expect(run(p).status).toBe(2);
      expect(spawn().stdout).toContain('"permissionDecision":"deny"');
      expect(run({ ...p, background_tasks: [] }).status).toBe(0);
      expect(spawn().stdout).toBe("");
    } finally {
      fs.rmSync(settings, { recursive: true, force: true });
    }
  });
});
