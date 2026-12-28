#!/usr/bin/env node
// PreToolUse(SendMessage) hook entry (`hooks/driver-report-gate.mjs` → build/driver-report-gate-hook.js):
// reads the payload on stdin, prints a `deny` for a driver's message to its spawner, or nothing. It only
// decides, never rewrites the call. Any error is one stderr line and the call passes.
import fs from "node:fs";
import { decideDriverReport, type DriverReportPayload } from "./driver-report-gate.js";

function main(): void {
  const payload = JSON.parse(fs.readFileSync(0, "utf8")) as DriverReportPayload;
  const out = decideDriverReport(payload);
  if (!out) return;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...out } }) + "\n",
  );
}

try {
  main();
} catch (err) {
  process.stderr.write(`driver-report-gate: ${(err as Error).message} — the call passes as is\n`);
}
