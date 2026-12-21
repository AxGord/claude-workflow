// The node half of scripts/smoke-fresh-install.sh: what a shell line cannot do, run against the fresh
// CLONE the shell built (never against the checkout this file sits in).
//
//   node smoke-fresh-mcp.mjs mcp       <clone> <project> <home> <port> <sids-file>
//       the MCP server over stdio (the SDK's own client, no Claude process) and the dashboard beside it
//   node smoke-fresh-mcp.mjs manifest  <clone>
//       the plugin's manifests agree with each other and name files that exist
//   node smoke-fresh-mcp.mjs pack      <clone>      (`npm pack --dry-run --json` on stdin)
//       the npm package carries what the plugin runs
//   node smoke-fresh-mcp.mjs plugin-start <plugin-dir> <project> <home> <port>
//       the server a git-sourced install runs: the command of the plugin's own .mcp.json, started in the plugin
//       directory as Claude Code leaves it (release tree, dependencies installed), one initialize + tools/list
//   node smoke-fresh-mcp.mjs exec-no-sh <clone> <project> <home> <port>
//       a second server whose PATH holds no `sh` (the project is trusted by the mcp step): a workflow's exec state runs
//   node smoke-fresh-mcp.mjs entry-master <clone> <project> <home> <port>
//       a project `.claude/workflows/master.yaml` with `extends: entry` overrides the bundled entry workflow
//   node smoke-fresh-mcp.mjs lifecycle   <clone> <project> <home> <port>
//       the SessionStart hook fires, a session starts, SessionEnd suspends it, a new server resumes it (no jq, no sh)
//   node smoke-fresh-mcp.mjs trust-gate  <clone> <project> <home> <port>
//       the trust-write-gate hook asks / denies a write into the global workflows directory in each path spelling
//   node smoke-fresh-mcp.mjs plugin-cli  <plugin>
//       `claude plugin marketplace add` + `install --scope project` of the release tree under a config directory of its
//       own (enabled in that project, not in another); the bundled skills in the installed copy, none copied; then
//       `claude -p` in each project against a loopback stand-in for the model, asked to load `wf-yaml-authoring` by
//       its bare name: loaded in the first, unknown in the second (no credentials, no model call)
//   node smoke-fresh-mcp.mjs release    <plugin> <project> <home> <port>
//       all of the node-side checks on one installed plugin tree (the Windows VM run: scripts/smoke-release-windows.sh)
//   node smoke-fresh-mcp.mjs block     <markdown> <needle>
//       the first fenced yaml block of <markdown> that contains <needle>
//   node smoke-fresh-mcp.mjs tasks     <markdown> <needle>
//       the same block's `tasks:` as one JSON mapping per line
//
// Every check prints `STEP <name> PASS|FAIL <reason>` on stdout; the shell turns each into its own
// PASS / FAIL line. Exit 0 whenever the checks ran (a FAIL is a line, not an exit code), 2 on usage.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [mode, ...argv] = process.argv.slice(2);

/** A check that returns its reason, or throws it: one STEP line either way. */
async function step(name, fn) {
  let line;
  try {
    line = `PASS ${(await fn()) ?? ""}`;
  } catch (err) {
    line = `FAIL ${err instanceof Error ? err.message : String(err)}`;
  }
  process.stdout.write(`STEP ${name} ${line.replace(/\s+/g, " ").trim()}\n`);
}

function must(cond, message) {
  if (!cond) throw new Error(message);
}

function yamlBlock(file, needle) {
  const blocks = [...fs.readFileSync(file, "utf8").matchAll(/```yaml\n([\s\S]*?)```/g)].map(m => m[1]);
  const hit = blocks.find(b => b.includes(needle));
  if (hit === undefined) throw new Error(`${file}: no yaml block containing ${needle}`);
  return hit;
}

async function fromClone(clone, spec) {
  return import(pathToFileURL(path.join(clone, "node_modules", spec)).href);
}

async function mcp([clone, project, home, port, sidsFile]) {
  const sdk = "@modelcontextprotocol/sdk/dist/esm/client";
  const { Client } = await fromClone(clone, `${sdk}/index.js`);
  const { StdioClientTransport } = await fromClone(clone, `${sdk}/stdio.js`);
  const base = `http://127.0.0.1:${port}`;
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(clone, "build", "index.js")],
    cwd: project,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USERPROFILE: home,
      ...isolation(home),
      TMPDIR: process.env.TMPDIR ?? "",
      STATE_DIR: path.join(home, ".claude", "workflow-state"),
      WF_POOL_DIR: path.join(home, ".claude", "workflow-pool"),
      DASHBOARD_PORT: port,
    },
    stderr: "pipe",
  });
  transport.stderr?.on("data", d => stderr.push(String(d)));
  const client = new Client({ name: "smoke-fresh", version: "1" });
  const stop = () => void client.close().finally(() => process.exit(143));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const text = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return res.content.map(c => c.text ?? "").join("\n");
  };
  // README "Quick start" and docs/getting-started.md "Write the YAML by hand": the blocks as printed, in the
  // project before the server starts (the page says to create the file, then ask the agent).
  const wfDir = path.join(project, ".claude", "workflows");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(path.join(wfDir, "hello.yaml"), yamlBlock(path.join(clone, "docs", "getting-started.md"), "name: hello"));
  fs.writeFileSync(path.join(wfDir, "ship.yaml"), yamlBlock(path.join(clone, "README.md"), "name: ship"));
  const sids = [];
  const started = async (args, expect) => {
    const out = await text("start", args);
    const sid = /^SESSION: ([0-9a-f]+)/m.exec(out)?.[1];
    must(sid !== undefined, `start ${JSON.stringify(args)} answered: ${out.slice(0, 160)}`);
    must(out.includes(expect), `start ${JSON.stringify(args)}: no "${expect}" in: ${out.slice(0, 160)}`);
    sids.push(sid);
    fs.appendFileSync(sidsFile, `${sid}\n`);
    return sid;
  };
  try {
    await step("mcp-connect", async () => {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map(t => t.name);
      for (const n of ["list", "start", "transition", "status", "queue_add"])
        must(names.includes(n), `tool ${n} is not served (${names.join(" ")})`);
      return `${names.length} tools over stdio`;
    });
    await step("mcp-list", async () => {
      const out = await text("list");
      for (const n of ["entry", "batch", "bug-fix", "coding"])
        must(out.includes(`  ${n} (`), `list has no workflow ${n}`);
      return `${(out.match(/^ {2}\S+ \(\d+ states\)/gm) ?? []).length} bundled workflows listed`;
    });
    await step("mcp-start-entry", async () => {
      const sid = await started({}, "entry @ route");
      return `start() with no arguments opened entry, session ${sid}`;
    });
    await step("mcp-start-batch", async () => {
      const sid = await started({ workflow: "batch", force: "smoke: a second root on purpose" }, "batch @ ");
      return `start batch opened session ${sid}`;
    });

    await step("docs-hello", async () => {
      const out = await text("list");
      must(out.includes("  hello ("), "getting-started's hello.yaml, present when the server started, is not listed");
      const sid = await started({ workflow: "hello", force: "smoke: second root" }, "hello @ plan");
      const a = await text("transition", { session_id: sid, transition: "go" });
      must(a.includes("hello @ do"), `transition go: ${a.slice(0, 120)}`);
      const b = await text("transition", { session_id: sid, transition: "done" });
      must(/finish|complete/i.test(b), `transition done did not end the session: ${b.slice(0, 160)}`);
      return "getting-started's hello.yaml listed, started and run to its end";
    });
    // A new user's ~/.claude/workflows does not exist when the server starts: a file made there later is
    // picked up (a watcher event, a moment later), no restart.
    await step("watch-new-dir", async () => {
      const dir = path.join(home, ".claude", "workflows");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "late.yaml"),
        'name: late\ndescription: "made after the server started"\ninitial: a\nstates:\n  a:\n    terminal: true\n    outcome: complete\n',
      );
      for (let waited = 0; waited < 5000; waited += 250) {
        await new Promise(r => setTimeout(r, 250));
        if ((await text("list")).includes("  late (")) return `listed ${waited + 250} ms after it was written, no restart`;
      }
      throw new Error("a workflow file made in ~/.claude/workflows after the server started is not listed after 5 s");
    });
    await step("docs-ship-untrusted", async () => {
      const out = await text("list");
      must(!out.includes("  ship ("), "an exec workflow of an untrusted project was loaded");
      must(out.includes("wf-trust") && out.includes("not trusted"), "list does not say how to trust the project");
      return "README's ship.yaml (an exec state) is held back and list names wf-trust";
    });
    // A plugin install puts no wf-trust on the user's PATH: the line list prints must run as copied, from a
    // shell whose PATH holds nothing of the plugin.
    await step("trust-command-copyable", async () => {
      // A word with a backslash or a space (a Windows path) is single-quoted by the engine: `'C:\...\wf-trust' '<project>'`
      const hint = /`('[^']*wf-trust'|\S*wf-trust) ([^`]+)`/.exec(await text("list"));
      must(hint !== null, "list prints no `<path>/wf-trust <project>` command");
      const win = process.platform === "win32";
      // The word may be quoted (a path with a space); on Windows the user runs it in Git Bash, so a shell runs it here.
      const cmd = hint[1].replace(/^["']|["']$/g, "");
      must(path.isAbsolute(cmd) || (win && /^\/[a-z]\//i.test(cmd)), `the printed command word is not a full path: ${cmd}`);
      const same = (a, b) => (win ? a.toLowerCase() === b.toLowerCase() : a === b);
      const wanted = [path.join(fs.realpathSync(clone), "scripts", "wf-trust"), path.join(clone, "scripts", "wf-trust")];
      must(
        wanted.some(w => same(cmd, w) || same(cmd, w.replace(/\\/g, "/")) || same(cmd, msys(w))),
        `the printed command is not the clone's scripts/wf-trust: ${cmd}`,
      );
      const { shellCommand } = await import(pathToFileURL(path.join(clone, "build", "posix-shell.js")).href);
      const sh = win ? shellCommand() : "sh";
      const bareDirs = win ? path.dirname(process.execPath) : `${path.dirname(process.execPath)}:/usr/bin:/bin`;
      const r = spawnSync(sh, ["-c", `command -v wf-trust`], { env: { PATH: bareDirs, HOME: home }, encoding: "utf8" });
      must(r.status !== 0, "wf-trust is already on the smoke's PATH, the check proves nothing");
      const runEnv = { PATH: bareDirs, HOME: home, USERPROFILE: home, ...isolation(home), STATE_DIR: path.join(home, ".claude", "workflow-state") };
      const run = win
        ? spawnSync(sh, [cmd, "--list"], { env: runEnv, cwd: project, encoding: "utf8" })
        : spawnSync(cmd, ["--list"], { env: runEnv, cwd: project, encoding: "utf8" });
      must(run.status === 0, `the printed command exited ${run.status}: ${run.stderr}`);
      return "the command list prints for the consent step is the clone's wf-trust by full path and runs with no wf-* on PATH";
    });
    fs.writeFileSync(
      // where Claude Code keeps it under CLAUDE_CONFIG_DIR, which the servers of this run have set
      path.join(home, ".claude", ".claude.json"),
      // Claude Code keys a project by its path with forward slashes on Windows (C:/Users/...)
      JSON.stringify({ projects: { [fs.realpathSync(project).replace(/\\/g, "/")]: { hasTrustDialogAccepted: true } } }),
    );
    await step("docs-ship-trusted", async () => {
      const out = await text("list");
      must(out.includes("  ship ("), "the running server did not notice the folder-trust answer");
      const sid = await started({ workflow: "ship", force: "smoke: second root" }, "ship @ plan");
      await text("transition", { session_id: sid, transition: "go" });
      const b = await text("transition", { session_id: sid, transition: "done" });
      must(b.includes("ship @ do") && b.includes("visit 2"), `a failing test state did not route back to do: ${b.slice(0, 200)}`);
      return "trust noticed without a restart; the exec `npm test` failed and routed back to do";
    });

    await step("dashboard", async () => {
      const page = await fetch(`${base}/`);
      must(page.status === 200, `GET / answered ${page.status}`);
      must((page.headers.get("content-type") ?? "").includes("text/html"), "GET / is not html");
      const api = await (await fetch(`${base}/api/sessions`)).json();
      const ids = new Set(api.map(s => s.session_id));
      for (const sid of sids) must(ids.has(sid), `GET /api/sessions lacks session ${sid}`);
      const wfs = await (await fetch(`${base}/api/workflows`)).json();
      must(JSON.stringify(wfs).includes("entry"), "GET /api/workflows lacks entry");
      return `GET / 200 html, /api/sessions lists ${sids.length} sessions, /api/workflows lists the workflows`;
    });
    await step("server-stderr", async () => {
      const warn = stderr.join("").split("\n").filter(l => /warning|error|fatal|unhandled|uncaught/i.test(l));
      must(warn.length === 0, `the server printed: ${warn.slice(0, 3).join(" | ")}`);
      return "no reference warning, error or uncaught exception on the server's stderr";
    });
  } finally {
    await client.close().catch(() => {});
  }
}

async function pluginStart([plugin, project, home, port]) {
  await step("release-start", async () => {
    const wf = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8")).mcpServers.wf;
    const sdk = "@modelcontextprotocol/sdk/dist/esm/client";
    const { Client } = await fromClone(plugin, `${sdk}/index.js`);
    const { StdioClientTransport } = await fromClone(plugin, `${sdk}/stdio.js`);
    const stderr = [];
    const transport = new StdioClientTransport({
      command: wf.command === "node" ? process.execPath : wf.command,
      args: wf.args.map(a => a.replace("${CLAUDE_PLUGIN_ROOT}", plugin)),
      cwd: project,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        USERPROFILE: home,
        ...isolation(home),
        TMPDIR: process.env.TMPDIR ?? "",
        STATE_DIR: path.join(home, ".claude", "workflow-state"),
        WF_POOL_DIR: path.join(home, ".claude", "workflow-pool"),
        DASHBOARD_PORT: port,
        CLAUDE_PLUGIN_ROOT: plugin,
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", d => stderr.push(String(d)));
    const client = new Client({ name: "smoke-fresh-release", version: "1" });
    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map(t => t.name);
      must(names.includes("start"), `tool start is not served (${names.join(" ")}); stderr: ${stderr.join("").slice(0, 200)}`);
      return `${wf.command} ${wf.args.join(" ")} answered initialize and served ${names.length} tools`;
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : err}; stderr: ${stderr.join("").slice(0, 200)}`);
    } finally {
      await client.close().catch(() => {});
    }
  });
}

// A launcher that hands the server a PATH with no `sh` (Windows: Claude Code puts Git's `cmd` on PATH, not its `bin`):
// a workflow's exec state must still run, the engine finding the shell itself (src/posix-shell.ts).
async function execNoSh([clone, project, home, port]) {
  await step("exec-sh-off-path", async () => {
    const wfDir = path.join(project, ".claude", "workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(
      path.join(wfDir, "offpath.yaml"),
      [
        "name: offpath",
        'description: "an exec state with sh off PATH"',
        "initial: plan",
        "states:",
        "  plan:",
        '    prompt: "go"',
        "    transitions:",
        "      go: run",
        "  run:",
        "    type: exec",
        '    command: "echo wf-off-path-ok"',
        "    on_success: finish",
        "    on_error: broke",
        "  finish:",
        "    terminal: true",
        "    outcome: complete",
        "  broke:",
        "    terminal: true",
        "    outcome: fail",
        "",
      ].join("\n"),
    );
    const sdk = "@modelcontextprotocol/sdk/dist/esm/client";
    const { Client } = await fromClone(clone, `${sdk}/index.js`);
    const { StdioClientTransport } = await fromClone(clone, `${sdk}/stdio.js`);
    const noPath = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-no-path-"));
    const stderr = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(clone, "build", "index.js")],
      cwd: project,
      env: {
        PATH: noPath,
        HOME: home,
        USERPROFILE: home,
        ...isolation(home),
        TMPDIR: process.env.TMPDIR ?? "",
        STATE_DIR: path.join(home, ".claude", "workflow-state"),
        WF_POOL_DIR: path.join(home, ".claude", "workflow-pool"),
        DASHBOARD_PORT: port,
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", d => stderr.push(String(d)));
    const client = new Client({ name: "smoke-fresh-no-sh", version: "1" });
    try {
      await client.connect(transport);
      const call = async (name, args) =>
        (await client.callTool({ name, arguments: args })).content.map(c => c.text ?? "").join("\n");
      const out = await call("start", { workflow: "offpath", force: "smoke: second root" });
      const sid = /^SESSION: ([0-9a-f]+)/m.exec(out)?.[1];
      must(sid !== undefined, `start offpath answered: ${out.slice(0, 160)}`);
      const done = await call("transition", { session_id: sid, transition: "go" });
      must(!/not available|broke|failed/i.test(done), `the exec state did not run: ${done.slice(0, 200)}; stderr: ${stderr.join("").slice(0, 200)}`);
      must(/complete|finish/i.test(done), `the session did not end at finish: ${done.slice(0, 200)}`);
      return "an exec state ran and routed to its end with no sh on the server's PATH";
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(noPath, { recursive: true, force: true });
    }
  });
}

/** `process.env` without any PATH (any case) and without jq, plus `extra`: what a hook or a server gets on a bare host. */
function bareEnv(extra) {
  const base = {};
  for (const [k, v] of Object.entries(process.env)) if (k.toLowerCase() !== "path") base[k] = v;
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-no-path-"));
  return { env: { ...base, PATH: `${path.dirname(process.execPath)}${path.delimiter}${bare}`, ...extra }, bare };
}

/**
 * Fire the plugin's hook `name` of `event` the way Claude Code does: the command of hooks/hooks.json (`node -e <loader>
 * <name>`), the event JSON on stdin, CLAUDE_PLUGIN_ROOT set, cwd the project. No shell, no jq: both are absent on a
 * Windows host and the hooks must not need them.
 */
function fireHook(plugin, event, name, payload, cwd, env) {
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks;
  const cmd = hooks[event].flatMap(g => g.hooks.map(h => h.command)).find(c => c.trimEnd().split(/\s+/).includes(name));
  must(cmd !== undefined, `hooks.json has no ${event} hook ${name}`);
  const m = /^node -e "([^"]*)"\s*(.*)$/s.exec(cmd);
  must(m !== null, `the ${event} hook ${name} is not a \`node -e "<loader>" <name>\` command: ${cmd.slice(0, 80)}`);
  const r = spawnSync(process.execPath, ["-e", m[1], ...m[2].trim().split(/\s+/)], {
    cwd,
    env: { ...env, CLAUDE_PLUGIN_ROOT: plugin },
    input: `${JSON.stringify(payload)}\n`,
    encoding: "utf8",
    timeout: 60_000,
  });
  must(r.status === 0, `the ${event} hook ${name} exited ${r.status}: ${(r.stderr ?? "").slice(0, 200)}`);
  return r.stdout;
}

/** A client of the plugin tree's own server over stdio, with `env` as the server's whole environment. */
async function serverClient(plugin, project, env, who) {
  const sdk = "@modelcontextprotocol/sdk/dist/esm/client";
  const { Client } = await fromClone(plugin, `${sdk}/index.js`);
  const { StdioClientTransport } = await fromClone(plugin, `${sdk}/stdio.js`);
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(plugin, "build", "index.js")],
    cwd: project,
    env,
    stderr: "pipe",
  });
  transport.stderr?.on("data", d => stderr.push(String(d)));
  const client = new Client({ name: who, version: "1" });
  await client.connect(transport);
  const call = async (name, args = {}) =>
    (await client.callTool({ name, arguments: args })).content.map(c => c.text ?? "").join("\n");
  return { client, call, stderr };
}

/** What keeps a child of the smoke out of the real account: its Claude config and skills directories and its temp directory. */
const isolation = home => ({
  CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
  CLAUDE_SKILLS_DIR: path.join(home, ".claude", "skills"),
  TEMP: os.tmpdir(),
  TMP: os.tmpdir(),
});

const serverEnv = (home, port, extra = {}) => ({
  ...extra,
  HOME: home,
  USERPROFILE: home,
  ...isolation(home),
  STATE_DIR: path.join(home, ".claude", "workflow-state"),
  WF_POOL_DIR: path.join(home, ".claude", "workflow-pool"),
  DASHBOARD_PORT: port,
});

/** A scratch project under the temp directory: a git repository holding `.claude/workflows/<file>` per entry. */
function scratchProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-project-"));
  spawnSync("git", ["init", "-q"], { cwd: dir });
  fs.mkdirSync(path.join(dir, ".claude", "workflows"), { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, ".claude", "workflows", file), text);
  return dir;
}

// A client's first project file is `.claude/workflows/master.yaml` with `extends: entry`: the deprecated file name
// overrides the bundled entry workflow, start() opens it, and the old name is reported once.
async function entryMaster([plugin, , , port]) {
  await step("master-yaml-extends-entry", async () => {
    const project = scratchProject({
      "master.yaml": 'name: master\nextends: entry\ndescription: "smoke: the project\'s own entry"\n',
    });
    // Its own home: the session start() opens is a root of this process, and the other steps start theirs.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-home-"));
    const { bare, env } = bareEnv(serverEnv(home, port));
    const { client, call, stderr } = await serverClient(plugin, project, env, "smoke-fresh-master");
    try {
      const listed = await call("list");
      must(listed.includes("  entry ("), `list has no entry: ${listed.slice(0, 200)}`);
      must(!listed.includes("  master ("), "the file master.yaml is listed as a workflow of its own: it is the entry override");
      must(listed.includes("the project's own entry"), "the project's master.yaml (extends: entry) did not override entry");
      const out = await call("start", {});
      must(/^SESSION: [0-9a-f]+/m.test(out) && out.includes("entry @ route"), `start() did not open entry: ${out.slice(0, 200)}`);
      const lines = stderr.join("").split("\n").filter(l => l.startsWith("Deprecated:"));
      must(lines.length === 1 && lines[0].includes("master.yaml"), `expected one deprecation line naming master.yaml, got ${lines.length}`);
      return "a project master.yaml with `extends: entry` overrides entry, start() opens it, one deprecation line names the file";
    } finally {
      await client.close().catch(() => {});
      for (const d of [project, home, bare]) fs.rmSync(d, { recursive: true, force: true });
    }
  });
}

// SessionStart fires, a session is started, SessionEnd suspends it, a new server lists it and resumes it to its end:
// the pause and resume a user lives through, on a PATH with no jq and no sh.
async function lifecycle([plugin, , , port]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-home-"));
  const project = scratchProject({
    "pr.yaml": [
      "name: pr",
      'description: "pause and resume"',
      "initial: plan",
      "states:",
      "  plan:",
      '    prompt: "go"',
      "    transitions:",
      "      go: work",
      "  work:",
      '    prompt: "work"',
      "    transitions:",
      "      done: finish",
      "  finish:",
      "    terminal: true",
      "    outcome: complete",
      "",
    ].join("\n"),
  });
  const { bare, env: base } = bareEnv(serverEnv(home, port));
  // The Claude Code process of this run is the driver: servers record it as owner, the hooks are told it.
  const hookEnv = { ...base, WF_OWNER_PID: String(process.pid) };
  try {
    await step("hook-session-start", async () => {
      const out = fireHook(plugin, "SessionStart", "workflow-start", { session_id: "smoke-conv-lifecycle", source: "startup", cwd: project, transcript_path: "" }, project, hookEnv);
      must(out.includes("Call mcp__plugin_workflow_wf__start"), `SessionStart printed no start instruction: ${out.slice(0, 200)}`);
      must(!fs.existsSync(path.join(home, ".claude", "skills")) || fs.readdirSync(path.join(home, ".claude", "skills")).length === 0, "the SessionStart hook copied skills into ~/.claude/skills");
      return "SessionStart fired from hooks.json with no jq and no sh on PATH: the fresh-start instruction, no skill copied";
    });
    await step("pause-resume", async () => {
      const a = await serverClient(plugin, project, { ...base }, "smoke-fresh-a");
      let sid;
      try {
        const out = await a.call("start", { workflow: "pr" });
        sid = /^SESSION: ([0-9a-f]+)/m.exec(out)?.[1];
        must(sid !== undefined, `start pr answered: ${out.slice(0, 160)}`);
        const moved = await a.call("transition", { session_id: sid, transition: "go" });
        must(moved.includes("pr @ work"), `transition go: ${moved.slice(0, 160)}`);
      } finally {
        await a.client.close().catch(() => {});
      }
      fireHook(plugin, "SessionEnd", "workflow-cleanup", { session_id: "smoke-conv-lifecycle", reason: "other", cwd: project }, project, hookEnv);
      const b = await serverClient(plugin, project, { ...base }, "smoke-fresh-b");
      try {
        const list = await b.call("suspended");
        must(list.includes(sid), `SessionEnd did not suspend session ${sid}: ${list.slice(0, 200)}`);
        const back = await b.call("resume", { session_id: sid });
        must(back.includes("pr @ work"), `resume did not return to the state it stopped at: ${back.slice(0, 200)}`);
        const end = await b.call("transition", { session_id: sid, transition: "done" });
        must(/finish|complete/i.test(end), `the resumed session did not run to its end: ${end.slice(0, 200)}`);
        return `session ${sid} stopped at work, suspended by the SessionEnd hook, resumed by a new server and ended`;
      } finally {
        await b.client.close().catch(() => {});
      }
    });
  } finally {
    for (const d of [project, home, bare]) fs.rmSync(d, { recursive: true, force: true });
  }
}

/** `C:\Users\x` as Git Bash spells it: `/c/Users/x`. */
const msys = p => (/^[A-Za-z]:/.test(p) ? `/${p[0].toLowerCase()}${p.slice(2).replace(/\\/g, "/")}` : p);

// The trust gate sees an agent's write into the global workflows directory in every spelling the tool can carry:
// denied by default, asked under `trust_gate: ask`. On Windows that is the MSYS form Git Bash uses (/c/Users/...)
// next to C:\ and C:/.
async function trustGate([plugin, , home, port]) {
  await step("trust-gate-path-forms", async () => {
    const asking = scratchProject({ "settings.yaml": "trust_gate: ask\n" });
    const denying = scratchProject({});
    const { bare, env: base } = bareEnv(serverEnv(home, port));
    delete base.WORKFLOW_DIR;
    const target = path.join(home, ".claude", "workflows", "x.yaml");
    const forms =
      process.platform === "win32"
        ? [msys(target), target, target.replace(/\\/g, "/"), target.toUpperCase()]
        : [target];
    const decide = (cwd, file) => {
      const out = fireHook(plugin, "PreToolUse", "trust-write-gate", { hook_event_name: "PreToolUse", session_id: "smoke", cwd, tool_name: "Write", tool_input: { file_path: file, content: "x" } }, cwd, base);
      return /"permissionDecision"\s*:\s*"(\w+)"/.exec(out)?.[1] ?? "none";
    };
    try {
      for (const form of forms) {
        must(decide(asking, form) === "ask", `a Write to ${form} under trust_gate: ask was ${decide(asking, form)}, not ask`);
        must(decide(denying, form) === "deny", `a Write to ${form} by default was ${decide(denying, form)}, not deny`);
      }
      return `a Write into the global workflows directory is asked under trust_gate: ask and denied by default in ${forms.length} spelling(s): ${forms.join(" | ")}`;
    } finally {
      fs.rmSync(asking, { recursive: true, force: true });
      fs.rmSync(denying, { recursive: true, force: true });
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
}

/** The `claude` binary: on PATH, else where its installer puts it (`~/.local/bin`, not on a Windows ssh PATH). */
function claudeBin() {
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const real = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const dirs = (process.env.PATH ?? "").split(path.delimiter).concat(path.join(real, ".local", "bin"));
  return dirs.map(d => path.join(d, exe)).find(f => fs.existsSync(f));
}

/** A free loopback port. */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

/**
 * Ask Claude Code, in `cwd`, to call its `Skill` tool for `skill`, with a loopback stand-in for the Messages API: no real
 * model, no credentials, no network beyond 127.0.0.1. The stand-in answers the first request that offers the tool with a
 * `Skill` tool call, and the next with plain text; what Claude Code answered the call with (its tool result) and what
 * it sent back to the model afterwards are returned. A skill the project does not serve is an error result there.
 */
async function askSkill(bin, cwd, env, skill) {
  const requests = [];
  let called = false; // the stand-in asks for the skill once, whatever Claude Code sends next
  const sse = (res, events) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [name, data] of events) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  };
  const start = { type: "message_start", message: { id: "msg_smoke", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } };
  const end = reason => [
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } }],
    ["message_stop", { type: "message_stop" }],
  ];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", d => (body += d));
    req.on("end", () => {
      let json = {};
      try {
        json = JSON.parse(body);
      } catch {
        /* not a model request */
      }
      // every tool result of the conversation so far, wherever Claude Code put it (a skill's text may follow it)
      const results = (json.messages ?? []).flatMap(m => (Array.isArray(m.content) ? m.content.filter(c => c.type === "tool_result") : []));
      const offersSkill = (json.tools ?? []).some(t => t.name === "Skill") && !called;
      if (offersSkill && req.url?.startsWith("/v1/messages") && json.stream) called = true;
      if (req.url?.startsWith("/v1/messages")) requests.push({ body, results: results.map(r => (typeof r.content === "string" ? r.content : JSON.stringify(r.content))) });
      if (!req.url?.startsWith("/v1/messages")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      } else if (!json.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_smoke", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      } else if (offersSkill) {
        sse(res, [
          ["message_start", start],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_smoke", name: "Skill", input: {} } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ skill }) } }],
          ...end("tool_use"),
        ]);
      } else {
        sse(res, [
          ["message_start", start],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } }],
          ...end("end_turn"),
        ]);
      }
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const child = spawn(bin, ["-p", "go", "--permission-mode", "bypassPermissions", "--output-format", "text"], {
    cwd,
    env: { ...env, ANTHROPIC_API_KEY: "sk-ant-api03-smoke-stand-in", ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}` },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", d => (output += d));
  child.stderr.on("data", d => (output += d));
  const timer = setTimeout(() => child.kill(), 150_000);
  const code = await new Promise(resolve => child.on("exit", resolve));
  clearTimeout(timer);
  await new Promise(resolve => server.close(resolve));
  const result = requests.flatMap(r => r.results).find(r => /skill/i.test(r));
  return { code, output, result, sent: requests.at(-1)?.body ?? "", count: requests.length };
}

// The plugin as Claude Code installs it, one verdict each: `claude plugin marketplace add` of a marketplace holding the
// release tree and `claude plugin install` into one project under a config directory of this run's own; its bundled
// skills served from the installed copy under their bare names, none copied into a skills directory; then Claude Code
// itself, started in the enabled project and in another, asked to load `wf-yaml-authoring` (against a loopback stand-in
// for the model, so no credentials and no model call): loaded in the first, unknown in the second.
async function pluginCli([plugin]) {
  const bin = claudeBin();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-cc-"));
  const home = path.join(base, "home");
  const ctx = {};
  try {
    await step("plugin-cli-install", async () => {
      must(bin !== undefined, "claude is not installed here (PATH, ~/.local/bin): the plugin install cannot be walked");
      const cfg = path.join(home, ".claude");
      const market = path.join(base, "market");
      ctx.enabled = path.join(base, "enabled");
      ctx.other = path.join(base, "other");
      for (const d of [cfg, path.join(market, ".claude-plugin"), ctx.enabled, ctx.other]) fs.mkdirSync(d, { recursive: true });
      for (const d of [ctx.enabled, ctx.other]) spawnSync("git", ["init", "-q"], { cwd: d });
      fs.cpSync(plugin, path.join(market, "plugin"), { recursive: true });
      const listing = JSON.parse(fs.readFileSync(path.join(plugin, ".claude-plugin", "marketplace.json"), "utf8"));
      listing.plugins[0].source = "./plugin";
      fs.writeFileSync(path.join(market, ".claude-plugin", "marketplace.json"), JSON.stringify(listing));
      // Claude Code's own variables of this process stay out: it must read only this run's config, and no real account
      const env = {};
      for (const [k, v] of Object.entries(process.env)) if (!/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_PLUGIN)/.test(k)) env[k] = v;
      const dashboard = await freePort();
      ctx.env = {
        ...env,
        HOME: home,
        USERPROFILE: home,
        ...isolation(home),
        ...serverEnv(home, String(dashboard)),
      };
      const cc = (cwd, ...args) => {
        const r = spawnSync(bin, ["plugin", ...args], { cwd, env: ctx.env, encoding: "utf8", timeout: 180_000 });
        must(r.status === 0, `claude plugin ${args.join(" ")} exited ${r.status}: ${`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(0, 240)}`);
        return r.stdout;
      };
      ctx.id = `${listing.plugins[0].name}@${listing.name}`;
      cc(ctx.enabled, "marketplace", "add", market);
      cc(ctx.enabled, "install", ctx.id, "--scope", "project");
      const seen = cwd => JSON.parse(cc(cwd, "list", "--json")).find(p => p.id === ctx.id);
      ctx.here = seen(ctx.enabled);
      const there = seen(ctx.other);
      must(ctx.here?.enabled === true, `the plugin is not enabled in the project it was installed for: ${JSON.stringify(ctx.here)}`);
      must(there?.enabled === false, `the plugin is enabled in a project that never enabled it: ${JSON.stringify(there)}`);
      return `${ctx.id} installed from the release tree into one project: enabled there, not enabled in another`;
    });
    const needs = async (name, fn) => {
      if (ctx.here === undefined) return step(name, () => Promise.reject(new Error("the plugin install did not complete")));
      return step(name, fn);
    };
    await needs("plugin-skills-no-copy", async () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(ctx.here.installPath, ".claude-plugin", "plugin.json"), "utf8"));
      const names = [];
      for (const rel of manifest.skills ?? []) {
        const root = path.join(ctx.here.installPath, rel);
        for (const dir of fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory())) {
          const text = fs.readFileSync(path.join(root, dir.name, "SKILL.md"), "utf8");
          const declared = /^name:\s*(\S+)\s*$/m.exec(text)?.[1];
          must(declared === dir.name, `skill ${dir.name} declares the name ${declared}`);
          names.push(declared);
        }
      }
      must(names.includes("wf-yaml-authoring"), `the installed copy serves no wf-yaml-authoring (${names.length} skills)`);
      const copied = [path.join(home, ".claude"), home].flatMap(d => (fs.existsSync(path.join(d, "skills")) ? fs.readdirSync(path.join(d, "skills")) : []));
      must(copied.length === 0, `the install copied skills into a skills directory: ${copied.slice(0, 3).join(", ")}`);
      return `${names.length} bundled skills in the installed copy, each named as its directory, none copied into ~/.claude/skills`;
    });
    await needs("plugin-skill-bare-name", async () => {
      const r = await askSkill(bin, ctx.enabled, ctx.env, "wf-yaml-authoring");
      must(r.result !== undefined, `Claude Code answered no Skill call (exit ${r.code}, ${r.count} model requests): ${r.output.slice(0, 200)}`);
      must(/Launching skill: wf-yaml-authoring/.test(r.result), `Skill("wf-yaml-authoring") in the enabled project answered: ${r.result.slice(0, 200)}`);
      must(r.sent.includes("Workflow Authoring Reference"), "the skill's text did not reach the model in the enabled project");
      return `Skill("wf-yaml-authoring") in the enabled project: ${r.result}, its text sent to the model`;
    });
    await needs("plugin-skill-absent-disabled", async () => {
      const r = await askSkill(bin, ctx.other, ctx.env, "wf-yaml-authoring");
      must(r.result !== undefined, `Claude Code answered no Skill call (exit ${r.code}, ${r.count} model requests): ${r.output.slice(0, 200)}`);
      must(/Unknown skill/i.test(r.result), `Skill("wf-yaml-authoring") in the project without the plugin answered: ${r.result.slice(0, 200)}`);
      must(!r.sent.includes("Workflow Authoring Reference"), "the skill's text reached the model in the project without the plugin");
      return `Skill("wf-yaml-authoring") in a project that never enabled the plugin: ${r.result.replace(/<[^>]+>/g, "")}`;
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// Everything the node side checks on an installed plugin tree, in one run: what scripts/smoke-release-windows.sh
// runs on the Windows VM against a release tree copied there.
async function release([plugin, project, home, port]) {
  const sids = path.join(home, "sids.txt");
  fs.writeFileSync(sids, "");
  await pluginCli([plugin]);
  await pluginStart([plugin, project, home, port]);
  await entryMaster([plugin, project, home, port]);
  await lifecycle([plugin, project, home, port]);
  await trustGate([plugin, project, home, port]);
  await mcp([plugin, project, home, port, sids]);
  await execNoSh([plugin, project, home, port]);
}

async function manifest([clone]) {
  const json = rel => JSON.parse(fs.readFileSync(path.join(clone, rel), "utf8"));
  await step("manifest", async () => {
    const pkg = json("package.json");
    const plugin = json(".claude-plugin/plugin.json");
    const market = json(".claude-plugin/marketplace.json");
    const mcpJson = json(".mcp.json");
    const hooks = json("hooks/hooks.json");
    const entry = market.plugins.find(p => p.name === plugin.name);
    must(entry !== undefined, `marketplace.json lists no plugin ${plugin.name}`);
    must(
      new Set([pkg.version, plugin.version, entry.version]).size === 1,
      `versions differ: package ${pkg.version}, plugin ${plugin.version}, marketplace ${entry.version}`,
    );
    must(Object.keys(mcpJson.mcpServers).join() === "wf", ".mcp.json does not register the server as `wf`");
    const tool = `mcp__plugin_${plugin.name}_wf__start`;
    must(
      fs.readFileSync(path.join(clone, "docs/getting-started.md"), "utf8").includes(tool),
      `getting-started's CLAUDE.md snippet does not name ${tool}`,
    );
    const missing = [];
    const cmds = Object.values(hooks.hooks).flatMap(groups => groups.flatMap(g => g.hooks.map(h => h.command)));
    for (const cmd of cmds) {
      const rel = /\/(hooks\/[\w.-]+)/.exec(cmd)?.[1];
      if (rel === undefined) continue;
      try {
        fs.accessSync(path.join(clone, rel), fs.constants.X_OK);
      } catch {
        missing.push(rel);
      }
    }
    for (const mod of hooks.modules ?? [])
      if (!fs.existsSync(path.join(clone, "hooks", mod))) missing.push(`hooks/${mod}`);
    // the plugin's skill directories: every bundled skill is served from one of them
    for (const dir of plugin.skills ?? [])
      if (!fs.existsSync(path.join(clone, dir))) missing.push(dir);
    const server = mcpJson.mcpServers.wf.args.join(" ").replace("${CLAUDE_PLUGIN_ROOT}/", "");
    if (!fs.existsSync(path.join(clone, server))) missing.push(server);
    must(missing.length === 0, `not executable or missing in the clone: ${missing.join(", ")}`);
    return `version ${pkg.version} in three manifests, server wf, ${cmds.length} hook commands executable`;
  });
}

async function pack([clone]) {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  await step("npm-pack", async () => {
    const files = new Set(JSON.parse(Buffer.concat(chunks).toString("utf8"))[0].files.map(f => f.path));
    const need = [
      "build/index.js",
      "build/skills-cli.js",
      "build/queue-cli.js",
      ".claude-plugin/plugin.json",
      ".mcp.json",
      "hooks/hooks.json",
      "hooks/workflow-start.mjs",
      "hooks/workflow-cleanup.mjs",
      "hooks/plan-pane.tsx",
      "templates/entry.yaml",
      "templates/skills/architecture/SKILL.md",
      "dashboard/index.html",
      "scripts/wf-queue",
      "scripts/wf-skills",
      "scripts/wf-run",
      "scripts/wf-trust",
      "scripts/wf-validate",
      "scripts/wf-orphans",
    ];
    const missing = need.filter(f => !files.has(f));
    must(missing.length === 0, `the package lacks ${missing.join(", ")}`);
    return `${files.size} files, everything the plugin runs is in (${path.basename(clone)})`;
  });
}

switch (mode) {
  case "mcp":
    await mcp(argv);
    break;
  case "plugin-start":
    await pluginStart(argv);
    break;
  case "exec-no-sh":
    await execNoSh(argv);
    break;
  case "entry-master":
    await entryMaster(argv);
    break;
  case "lifecycle":
    await lifecycle(argv);
    break;
  case "trust-gate":
    await trustGate(argv);
    break;
  case "plugin-cli":
    await pluginCli(argv);
    break;
  case "release":
    await release(argv);
    break;
  case "manifest":
    await manifest(argv);
    break;
  case "pack":
    await pack(argv);
    break;
  case "block":
    process.stdout.write(yamlBlock(argv[0], argv[1]));
    break;
  case "tasks": {
    const { parse } = await fromClone(process.env.SMOKE_CLONE ?? "", "yaml/dist/index.js");
    for (const t of parse(yamlBlock(argv[0], argv[1])).tasks) process.stdout.write(`${JSON.stringify(t)}\n`);
    break;
  }
  default:
    process.stderr.write("usage: smoke-fresh-mcp.mjs mcp|plugin-start|exec-no-sh|entry-master|lifecycle|trust-gate|plugin-cli|release|manifest|pack|block|tasks …\n");
    process.exit(2);
}
