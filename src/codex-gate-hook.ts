#!/usr/bin/env node
// Codex PreToolUse hook entry (`hooks/codex-gate.mjs` → build/codex-gate-hook.js): reads Codex's payload on
// stdin and prints the engine gates' one answer (`codex-gate.ts`), or nothing. Any error is one stderr
// line and the call passes.
import fs from "node:fs";
import { type CodexPayload, codexGateOutput } from "./codex-gate.js";

function main(): void {
  const payload = JSON.parse(fs.readFileSync(0, "utf8")) as CodexPayload;
  const out = codexGateOutput(payload, process.env, l => process.stderr.write(l + "\n"));
  if (!out) return;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...out } }) + "\n",
  );
}

try {
  main();
} catch (err) {
  process.stderr.write(`codex-gate: ${(err as Error).message} — the call passes as is\n`);
}
