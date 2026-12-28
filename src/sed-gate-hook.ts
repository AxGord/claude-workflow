#!/usr/bin/env node
// PreToolUse(Bash) hook entry (`hooks/sed-gate.mjs` → build/sed-gate-hook.js): reads the payload on stdin,
// prints a `deny` for a `sed` call Claude Code would ask the user about, or nothing. It only decides, never
// rewrites the call. Any error is one stderr line and the call passes.
import fs from "node:fs";
import { decideSedQuestion, type SedPayload } from "./sed-gate.js";

function main(): void {
  const payload = JSON.parse(fs.readFileSync(0, "utf8")) as SedPayload;
  const out = decideSedQuestion(payload);
  if (!out) return;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...out } }) + "\n",
  );
}

try {
  main();
} catch (err) {
  process.stderr.write(`sed-gate: ${(err as Error).message} — the call passes as is\n`);
}
