// Claude Code does not take a sed script with a `$` address for read-only, so on a path that resolves into a
// `.claude` folder it asks "permissions to edit ... a sensitive file" and the agent stands until the person answers.
// The plugin's PreToolUse gate has to refuse such a call at once and name what to use. This runs the real
// PreToolUse(Bash) hooks of hooks.json on the payloads of the commands that were seen to ask.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { barePath } from "./test-posix-shell.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-sed-")));
const plugin = path.join(tmp, "plugin");
const home = path.join(tmp, "home");
const project = path.join(tmp, "project");
/** The configuration directory in use, whose `projects` is a symlink into `~/.claude`. */
const config = path.join(home, ".claude-personal");
const saved = path.join(config, "projects", "slug", "session", "tool-results", "b.txt");
const outside = path.join(project, "out.txt");
/** A path as a shell command of any OS spells it. */
const sh = (file: string): string => file.replaceAll("\\", "/");

beforeAll(async () => {
  fs.mkdirSync(project, { recursive: true });
  const real = path.join(home, ".claude", "projects");
  fs.mkdirSync(path.join(real, "slug", "session", "tool-results"), {
    recursive: true,
  });
  fs.mkdirSync(config, { recursive: true });
  fs.symlinkSync(real, path.join(config, "projects"), "junction");
  const lines = Array.from({ length: 500 }, (_, i) => `${i + 1}\n`).join("");
  fs.writeFileSync(saved, lines);
  fs.writeFileSync(outside, lines);

  for (const dir of ["hooks", "scripts"])
    fs.cpSync(path.join(root, dir), path.join(plugin, dir), {
      recursive: true,
    });
  fs.copyFileSync(path.join(root, "package.json"), path.join(plugin, "package.json"));
  await build({
    entryPoints: fs
      .readdirSync(path.join(root, "src"))
      .filter(f => f.endsWith("-hook.ts"))
      .map(f => path.join(root, "src", f)),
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

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

interface Answer {
  permissionDecision?: string;
  permissionDecisionReason?: string;
}

/** The hooks hooks.json runs before a Bash call. */
function bashHooks(): string[] {
  const config = JSON.parse(fs.readFileSync(path.join(root, "hooks", "hooks.json"), "utf8")) as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  return config.hooks.PreToolUse.filter(group => group.matcher.split("|").includes("Bash")).flatMap(
    group => group.hooks.map(hook => /" ([a-z-]+)$/.exec(hook.command)![1]),
  );
}

/** What every PreToolUse(Bash) hook of the plugin answers about one command. */
function gate(command: string, agent: boolean): Answer[] {
  const input = JSON.stringify({
    session_id: "00000000-0000-0000-0000-000000000000",
    transcript_path: path.join(config, "projects", "slug", "session.jsonl"),
    cwd: project,
    permission_mode: "auto",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    ...(agent ? { agent_id: "a0000000000000000", agent_type: "general-purpose" } : {}),
  });
  return bashHooks().flatMap(name => {
    const result = spawnSync(process.execPath, [path.join(plugin, "hooks", `${name}.mjs`)], {
      cwd: project,
      env: {
        PATH: barePath(path.dirname(process.execPath)),
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: config,
        CLAUDE_PLUGIN_ROOT: plugin,
        STATE_DIR: path.join(tmp, "state"),
        WORKFLOW_DIR: path.join(tmp, "workflows"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CEILING_DIRECTORIES: tmp,
      },
      encoding: "utf8",
      input,
      timeout: 20_000,
    });
    expect(result.status, `${name}: ${result.stderr}`).toBe(0);
    if (!result.stdout.trim()) return [];
    const answer = (JSON.parse(result.stdout) as { hookSpecificOutput?: Answer })
      .hookSpecificOutput;
    return answer ? [answer] : [];
  });
}

const denials = (answers: Answer[]) => answers.filter(a => a.permissionDecision === "deny");

describe.each([
  ["a sub-agent", true],
  ["the main conversation", false],
])("sed with a `$` address on a file of a .claude folder, from %s", (_who, agent) => {
  it.each([
    ["a range up to `$`", () => `sed -n '420,$p' ${sh(saved)}`],
    ["the path in a variable", () => `F=${sh(saved)}; sed -n '331,$p' $F`],
    [
      "a variable range start and an escaped `$p`",
      () =>
        `F=${sh(saved)}; L=$(grep -n '^420$' $F | cut -d: -f1); sed -n "$L,\\$p" $F | head -c 28000`,
    ],
  ])("is refused with what to use instead: %s", (_form, command) => {
    const answers = gate(command(), agent);
    const reasons = denials(answers).map(a => a.permissionDecisionReason);
    expect(reasons, command()).toHaveLength(1);
    expect(reasons[0]).toMatch(/\bRead\b/);
    expect(reasons[0]).toContain("tail -n +");
    expect(answers.map(a => a.permissionDecision)).not.toContain("allow");
  });

  it.each([
    ["sed with a numbered range", () => `sed -n 420,430p ${sh(saved)}`],
    ["tail from a line", () => `tail -n +420 ${sh(saved)}`],
    ["sed with `$` outside a .claude folder", () => `sed -n '2,$p' ${sh(outside)}`],
  ])("leaves alone what runs without a question: %s", (_form, command) => {
    const answers = gate(command(), agent);
    expect(denials(answers)).toEqual([]);
    expect(answers.map(a => a.permissionDecision)).not.toContain("allow");
  });
});
