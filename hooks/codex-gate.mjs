// Codex PreToolUse (`wf-codex` sets it in Codex's `hooks.PreToolUse`, never in Claude Code's hooks.json): a Codex
// worker's Bash and apply_patch calls meet the gates a Claude worker's Bash / Write / Edit calls meet (pool,
// read-only, tool read, trust-write, knowledge-write, queue-write), through build/codex-gate-hook.js. Never breaks
// the call: no build / a failing gate → the call passes as it is with one line on stderr.
import { parsePayload, readStdin, runGate } from "./hook-lib.mjs";

const p = readStdin();
const payload = parsePayload(p);
if (payload === undefined || payload.tool_name === "Bash" || payload.tool_name === "apply_patch")
  runGate("codex-gate", "codex-gate-hook.js", p);
