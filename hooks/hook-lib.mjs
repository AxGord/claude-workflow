// Shared by the hook scripts of this directory. hooks.json runs each as `node -e "<loader>" <name> [args]`:
// a command with no shell syntax, so it runs the same under sh, Git Bash, PowerShell and cmd.exe. The loader
// passes quietly when the script is absent (a plugin cache older than its hooks.json); see hooks.json.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The plugin root: the physical parent of this directory. */
export const ROOT = fs.realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));

/** The engine's state dir, as the engine resolves it. */
export function stateDir(env = process.env) {
  return env.STATE_DIR || env.WF_STATE_DIR || path.join(os.homedir(), ".claude", "workflow-state");
}

/**
 * Whether this Claude Code process is one stage of a workflow, run by `wf-codex` on a second account. It owns no
 * session and no conversation worth a pickup: the hooks that start, suspend or record one leave it alone, while the
 * gates on its tool calls stay.
 */
export function isStageProcess(env = process.env) {
  return Boolean(env.WF_STAGE_SESSION?.trim());
}

/** Process names of the shells Claude Code may run a hook command in (lower case, no `.exe`). */
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "mksh", "powershell", "pwsh", "cmd"]);

/** The parent pid and image name of `pid` on Windows, from one Toolhelp snapshot (koffi, a dependency). */
async function windowsProcesses() {
  const { default: koffi } = await import("koffi");
  const k32 = koffi.load("kernel32.dll");
  const Entry = koffi.struct("WF_PROCESSENTRY32W", {
    dwSize: "uint32",
    cntUsage: "uint32",
    th32ProcessID: "uint32",
    th32DefaultHeapID: "uintptr_t",
    th32ModuleID: "uint32",
    cntThreads: "uint32",
    th32ParentProcessID: "uint32",
    pcPriClassBase: "int32",
    dwFlags: "uint32",
    szExeFile: koffi.array("char16_t", 260, "String"),
  });
  const snapshot = k32.func("void* __stdcall CreateToolhelp32Snapshot(uint32 flags, uint32 pid)");
  const first = k32.func("bool __stdcall Process32FirstW(void* snap, _Inout_ WF_PROCESSENTRY32W* entry)");
  const next = k32.func("bool __stdcall Process32NextW(void* snap, _Inout_ WF_PROCESSENTRY32W* entry)");
  const close = k32.func("bool __stdcall CloseHandle(void* handle)");
  const TH32CS_SNAPPROCESS = 0x2;
  const snap = snapshot(TH32CS_SNAPPROCESS, 0);
  const all = new Map();
  try {
    const entry = { dwSize: koffi.sizeof(Entry) };
    for (let ok = first(snap, entry); ok; ok = next(snap, entry))
      all.set(entry.th32ProcessID, { ppid: entry.th32ParentProcessID, name: entry.szExeFile });
  } finally {
    close(snap);
  }
  return all;
}

/** The parent pid and image name of `pid`, or undefined when it cannot be read. */
async function processInfo(pid, table) {
  try {
    if (process.platform === "win32") return (await table())?.get(pid);
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const name = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      return { ppid, name };
    }
    const r = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(r.stdout ?? "");
    return m ? { ppid: Number(m[1]), name: path.basename(m[2]) } : undefined;
  } catch {
    return undefined;
  }
}

/** A process's image name as the walks compare it: lower case, no `.exe`, no login-shell `-`. */
const commandName = info => info?.name.toLowerCase().replace(/\.exe$/, "").replace(/^-/, "");

/**
 * The Claude Code between this hook and the delegated `owner`, or undefined. A `claude` an exec step starts
 * inherits the outer `WF_OWNER_PID`: it is known by its process name, or as `own`, the `CLAUDE_PID` it gives
 * its hooks (an npm install on Windows runs as `node.exe`).
 */
async function nestedClaudeCode(owner, own, table) {
  let pid = process.ppid;
  for (let hop = 0; hop < 16 && pid > 1 && pid !== owner; hop++) {
    if (pid === own) return pid;
    const info = await processInfo(pid, table);
    if (commandName(info) === "claude") return pid;
    if (!info) break;
    pid = info.ppid;
  }
  return undefined;
}

/**
 * The Claude Code process this hook runs for: the owner the MCP server records (`WF_OWNER_PID`, else the server's
 * parent), unless a nearer Claude Code among the hook's parents runs it. A hook's own parent is Claude Code only
 * when the shell between them replaced itself; Git Bash and PowerShell on Windows stay in between (Git Bash's
 * launcher adds a second bash), so shells are skipped upwards. A process that cannot be read ends the walk.
 */
export async function claudeCodePid(env = process.env) {
  let cached;
  const table = async () => (cached ??= await windowsProcesses().catch(() => undefined));
  const raw = env.WF_OWNER_PID?.trim();
  if (raw && /^\d+$/.test(raw) && Number(raw) > 1)
    return (await nestedClaudeCode(Number(raw), Number(env.CLAUDE_PID), table)) ?? Number(raw);
  let pid = process.ppid;
  for (let hop = 0; hop < 4; hop++) {
    const info = await processInfo(pid, table);
    if (!info || !SHELLS.has(commandName(info)) || !(info.ppid > 1)) break;
    pid = info.ppid;
  }
  return pid;
}

/**
 * Every conversation id the last SessionStart of process `pid` went by, one a line. Its `claude-session-<pid>`
 * marker alone lags: a failed handover keeps the old id there, and a resumed transcript may carry another one.
 */
export const conversationIdsFile = (dir, pid) => path.join(dir, `claude-ids-${pid}`);

/** Whether `conversation` may be one process `pid` runs: nothing recorded for the pid rules nothing out. */
export function runsConversation(dir, pid, conversation) {
  const lines = file => {
    try {
      return fs.readFileSync(file, "utf8").split("\n").map(l => l.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };
  const recorded = lines(path.join(dir, `claude-session-${pid}`));
  return recorded.length === 0 || [...recorded, ...lines(conversationIdsFile(dir, pid))].includes(conversation);
}

/** The hook's arguments after its name (`node -e <loader> <name> a b` and `node <file> a b` alike). */
export function hookArgs() {
  return process.argv.slice(2);
}

/** A line of the pickup wake log (src/session-cli.ts writes the other steps): a record a hook removes is a wake dropped. */
export function logPickupDrop(dir, name, why) {
  try {
    fs.appendFileSync(path.join(dir, "pickup-wake.log"), `${new Date().toISOString()} dropped ${name}: ${why}\n`);
  } catch {
    /* the log never fails a hook */
  }
}

/** One line on stderr. */
export function warn(line) {
  process.stderr.write(line + "\n");
}

/** All of stdin, read synchronously; an absent or closed stdin reads as what was read so far. */
export function readStdin() {
  const chunks = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if (err.code === "EAGAIN") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      break;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The first line of stdin, or what came before `ms` ran out (a stdin left open never holds the hook). */
export function readFirstLine(ms) {
  return new Promise(resolve => {
    let data = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners();
      process.stdin.on("error", () => {});
      process.stdin.destroy();
      const nl = data.indexOf("\n");
      resolve(nl < 0 ? data : data.slice(0, nl));
    };
    const timer = setTimeout(finish, ms);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
      data += chunk;
      if (data.includes("\n")) finish();
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

/** The payload as an object, or undefined when it is no JSON object. */
export function parsePayload(text) {
  try {
    const v = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The payload's `cwd` when it is an absolute path, else undefined. */
export function payloadCwd(payload) {
  const cwd = payload?.cwd;
  return typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : undefined;
}

/**
 * Walk from `dir` up to the filesystem root, asking `step(d)` at each directory, the root included:
 * `"stop"` or `"pass"` ends the walk with that answer; anything else goes one level up. The root
 * answers `"pass"` when no step stopped.
 */
export function walkUp(dir, step) {
  let d = dir;
  for (;;) {
    const answer = step(d);
    if (answer === "stop" || answer === "pass") return answer;
    const parent = path.dirname(d);
    if (parent === d) return "pass";
    d = parent;
  }
}

export function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function exists(p) {
  try {
    fs.statSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * A program's path on PATH, or undefined: the hook's `command -v`. Windows starts a file by its extension, and npm
 * leaves an extensionless sh shim beside each `.cmd`: there the PATHEXT extensions are tried first, in every
 * directory, and the bare name is the last resort. A name that already carries one of them is taken as is.
 */
export function findOnPath(name, env = process.env) {
  const win = process.platform === "win32";
  const pathExt = win ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [];
  const complete = pathExt.some(ext => name.toLowerCase().endsWith(ext.toLowerCase()));
  // one pass is over every directory before the next starts
  const passes = win && !complete ? [pathExt, [""]] : [[""]];
  const byPath = name.includes("/") || (win && name.includes("\\"));
  const dirs = byPath ? [""] : (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  for (const exts of passes) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const p = byPath ? name + ext : path.join(dir, name + ext);
        if (!isFile(p)) continue;
        if (win || byPath) return p;
        try {
          fs.accessSync(p, fs.constants.X_OK);
          return p;
        } catch {
          /* not executable: look further */
        }
      }
    }
  }
  return undefined;
}

/**
 * Run a program found on PATH with no shell. A Windows `.cmd` / `.bat` shim cannot be spawned without one, so
 * it alone goes through cmd.exe, its path and arguments quoted.
 */
export function spawnProgram(name, args, options) {
  const found = findOnPath(name);
  if (!found) return { status: 127, error: Object.assign(new Error(`${name}: not found`), { code: "ENOENT" }) };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(found)) {
    const line = [found, ...args].map(a => `"${a}"`).join(" ");
    return spawnSync(line, { ...options, shell: true });
  }
  return spawnSync(found, args, options);
}

/**
 * Run the gate `build/<file>` on the payload, fail-open: a missing build or a failing gate lets the call pass
 * as it is with one line on stderr; the gate's answer, when it gives one, goes to stdout.
 */
export function runGate(label, file, payload, what = "call") {
  const gate = path.join(ROOT, "build", file);
  if (!isFile(gate)) {
    warn(`${label}: ${gate} missing (npm run build) — ${what} passes as is`);
    return;
  }
  const r = spawnSync(process.execPath, [gate], {
    input: payload,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    warn(`${label}: the gate failed — ${what} passes as is`);
    return;
  }
  const out = r.stdout.replace(/\n+$/, "");
  if (out) process.stdout.write(out + "\n");
}

/** Whether a settings file names `max_live` (the agent cap's switch). */
function namesMaxLive(file) {
  try {
    return fs.readFileSync(file, "utf8").includes("max_live");
  } catch {
    return false;
  }
}

/**
 * The agent cap gate (agent-cap-gate.mjs; subagent-stop-gate.mjs runs it after a passing stop). Fast path, no
 * second process: no settings.yaml or settings.local.yaml naming `max_live` from the payload cwd up to the git
 * root → nothing to do. A worktree (`.git` a file), whose settings live in its main checkout, goes to the gate.
 */
export function agentCap(payload) {
  const cwd = payloadCwd(parsePayload(payload));
  if (cwd) {
    const answer = walkUp(cwd, d => {
      const wf = path.join(d, ".claude", "workflows");
      if (namesMaxLive(path.join(wf, "settings.yaml"))) return "stop";
      if (namesMaxLive(path.join(wf, "settings.local.yaml"))) return "stop";
      if (isFile(path.join(d, ".git"))) return "stop";
      if (exists(path.join(d, ".git"))) return "pass";
      return undefined;
    });
    if (answer === "pass") return;
  }
  runGate("agent-cap-gate", "agent-cap-hook.js", payload);
}
