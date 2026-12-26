// PreToolUse(Bash|Grep), SubagentStart: delegate read decisions to the language tools on PATH. The fast paths
// spawn nothing: no menu tool on PATH, or a payload that names no menu extension, no Grep and no grep-like word.
// A matching payload probes the tools before starting the gate. Never breaks the call: a missing menu or build, or
// a failing gate → the call passes as it is with one line on stderr.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, findOnPath, isFile, readStdin, spawnProgram, warn } from "./hook-lib.mjs";

/** The `extension:tool` rows of scripts/language-tools.sh, shared with the project language menu. */
function menuRows() {
  let text;
  try {
    text = fs.readFileSync(path.join(ROOT, "scripts", "language-tools.sh"), "utf8");
  } catch {
    return undefined;
  }
  const m = /^language_tools='([^']*)'/m.exec(text);
  return m ? m[1].split(/\s+/).filter(Boolean) : [];
}

/** A grep-like word as a word of its own, or right after a JSON escape (`\n`, `\r`, `\t`). */
const GREP_WORD = /(?:[^A-Za-z0-9_]|\\[nrt])(?:grep|egrep|fgrep|rg|ack|ag)[^A-Za-z0-9_]/;

function matches(payload, rows) {
  if (payload.includes("SubagentStart") || payload.includes('"Grep"')) return true;
  if (rows.some(row => payload.includes("." + row.split(":")[0]))) return true;
  return GREP_WORD.test(" " + payload + " ");
}

/**
 * A capability probe is cheap, independent of the working directory, and reads no payload. A tool on PATH that
 * cannot be launched is named on stderr: its gate is off, which a tool that answers "no gate" is not.
 */
function hasGate(tool) {
  const r = spawnProgram(tool, ["gate-hook", "--probe"], { stdio: "ignore" });
  if (r.error)
    warn(`tool-gate: cannot launch ${findOnPath(tool)} (${r.error.code ?? r.error.message}) — its gate is off`);
  return r.status === 0;
}

function main() {
  const rows = menuRows();
  if (rows === undefined) {
    warn("tool-gate: language tool menu missing — call passes as is");
    return;
  }
  const tools = [];
  for (const row of rows) {
    const tool = row.slice(row.indexOf(":") + 1);
    if (!tools.includes(tool) && findOnPath(tool)) tools.push(tool);
  }
  if (tools.length === 0) return;
  const payload = readStdin();
  if (!matches(payload, rows)) return;
  const gated = tools.filter(hasGate);
  if (gated.length === 0) return;
  const gate = path.join(ROOT, "build", "tool-gate-hook.js");
  if (!isFile(gate)) {
    warn(`tool-gate: ${gate} missing (npm run build) — call passes as is`);
    return;
  }
  const r = spawnSync(process.execPath, [gate, ...gated], {
    input: payload,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (r.error || r.status !== 0) warn("tool-gate: the gate failed — call passes as is");
}

main();
