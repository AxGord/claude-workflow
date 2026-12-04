#!/usr/bin/env node
// PreToolUse(Bash|Grep) and SubagentStart hook entry (`hooks/hxq-gate.sh` → build/hxq-gate-hook.js):
// reads the payload on stdin and prints a `deny`, a nudge (`additionalContext`) or the SubagentStart
// context line, or nothing. It only decides, never rewrites the call. Any error is one stderr line and
// the call passes.
import fs from "node:fs";
import { decideHxqGate, type HxqGatePayload } from "./hxq-gate.js";

function main(): void {
  const payload = JSON.parse(fs.readFileSync(0, "utf8")) as HxqGatePayload;
  const decision = decideHxqGate(payload);
  if (!decision) return;
  let out: Record<string, unknown>;
  if (decision.kind === "context")
    out = { hookEventName: "SubagentStart", additionalContext: decision.text };
  else if (decision.kind === "warn")
    out = {
      hookEventName: "PreToolUse",
      additionalContext: `hxq gate WARNING (allowed): ${decision.reason}`,
    };
  else
    out = {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: decision.reason,
    };
  process.stdout.write(JSON.stringify({ hookSpecificOutput: out }) + "\n");
}

try {
  main();
} catch (err) {
  process.stderr.write(`hxq-gate: ${(err as Error).message} — the call passes as is\n`);
}
