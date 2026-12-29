#!/usr/bin/env node
// Hook entry of the cd chain gate (`hooks/cd-chain-gate.mjs` → build/cd-chain-gate-hook.js): reads a
// PreToolUse(Bash) payload on stdin, prints a `deny` or a warning for a command that goes on after a `cd`
// that fails (`cd-chain-gate.ts`), or nothing. It only decides, never rewrites the call. Any error is one
// stderr line and the call passes.
import fs from "node:fs";
import { decideCdChain, type CdChainPayload } from "./cd-chain-gate.js";

try {
  const out = decideCdChain(JSON.parse(fs.readFileSync(0, "utf8")) as CdChainPayload);
  if (out)
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...out } }) + "\n",
    );
} catch (err) {
  process.stderr.write(`cd-chain-gate: ${(err as Error).message} — the call passes as is\n`);
}
