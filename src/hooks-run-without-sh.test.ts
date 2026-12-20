import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ENG-WIN-HOOKS-NODE: Windows has no sh (nor bash, nor jq) on PATH, only node. Every command hooks.json declares must
// run there. On win32 the command goes through cmd.exe, node's own shell there. Elsewhere a stand-in for such a host
// runs it: a "shell" that knows no POSIX syntax and finds programs only on a PATH holding nothing but node.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-nosh-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** POSIX stand-in for a host without sh: tokenises the command like cmd.exe (whitespace, double quotes) and runs the
 *  first token with no shell, looked up on PATH; an unknown program fails the way cmd.exe reports it. */
const NOSH = `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"), path = require("node:path");
const line = process.argv[3] || "";
const toks = []; let cur = "", q = false, any = false;
for (const ch of line) {
  if (ch === '"') { q = !q; any = true; continue; }
  if (!q && /\\s/.test(ch)) { if (any) toks.push(cur); cur = ""; any = false; continue; }
  cur += ch; any = true;
}
if (any) toks.push(cur);
const [prog, ...args] = toks;
const found = prog && (path.isAbsolute(prog) ? (fs.existsSync(prog) ? prog : null)
  : (process.env.PATH || "").split(path.delimiter).map(d => path.join(d, prog)).find(p => fs.existsSync(p)));
if (!found) { process.stderr.write("'" + prog + "' is not recognized as an internal or external command\\n"); process.exit(1); }
const r = spawnSync(found, args, { stdio: "inherit" });
if (r.error) { process.stderr.write(prog + ": " + r.error.code + "\\n"); process.exit(1); }
process.exit(r.status === null ? 1 : r.status);
`;

function hostEnv(): { shell: string | true; env: NodeJS.ProcessEnv } {
  const home = path.join(tmp, "home");
  const dirs = {
    HOME: home,
    USERPROFILE: home,
    STATE_DIR: path.join(tmp, "state"),
    CLAUDE_CONFIG_DIR: path.join(tmp, "config"),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const base = { ...dirs, CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_SKILLS_DIR: "" };
  if (WIN) return { shell: true, env: { ...process.env, ...base } };
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin, { recursive: true });
  if (!fs.existsSync(path.join(bin, "node")))
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
  const nosh = path.join(tmp, "nosh");
  fs.writeFileSync(nosh, NOSH, { mode: 0o755 });
  return { shell: nosh, env: { ...base, PATH: bin } };
}

type Hook = { event: string; matcher?: string; command: string };
const config = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks", "hooks.json"), "utf8")) as {
  hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]>;
};
const hooks: Hook[] = Object.entries(config.hooks).flatMap(([event, groups]) =>
  groups.flatMap(g =>
    g.hooks
      .filter(h => h.type === "command")
      .map(h => ({ event, matcher: g.matcher, command: h.command })),
  ),
);

describe("every hooks.json command runs on a host with node and no sh", () => {
  it.each(
    hooks.map(h => [`${h.event}${h.matcher ? ` [${h.matcher}]` : ""}: ${h.command}`, h] as const),
  )("%s", (_name, h) => {
    const { shell, env } = hostEnv();
    const command = h.command.split("${CLAUDE_PLUGIN_ROOT}").join(ROOT);
    const payload = {
      session_id: "nosh-repro",
      hook_event_name: h.event,
      cwd: tmp,
      tool_name: "Bash",
      tool_input: { command: "echo hi" },
    };
    const r = spawnSync(command, {
      shell,
      env,
      cwd: tmp,
      input: JSON.stringify(payload) + "\n",
      encoding: "utf8",
    });
    expect(r.error, String(r.error)).toBeUndefined();
    expect(r.stderr).not.toMatch(/not recognized|ENOENT/);
    expect(r.status, r.stderr).toBe(0);
  });
});
