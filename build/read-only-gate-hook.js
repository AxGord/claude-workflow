#!/usr/bin/env node
// PreToolUse(Bash) hook entry (`hooks/read-only-gate.mjs` → build/read-only-gate-hook.js): reads the
// payload on stdin; a call by a read-only agent type that would write is denied on stdout, else it
// runs unchanged — with the project's read-only env exported, and the rewrite explicitly allowed,
// only when a segment starts with a project reader and every other segment is a harmless default;
// a rewrite that would carry a file-reading default is denied ("run it in its own call"). Any error
// is one stderr line and the call passes.
import fs from "node:fs";
import { readOnlyGateOutput } from "./pool-gate-run.js";
function main() {
    const payload = JSON.parse(fs.readFileSync(0, "utf8"));
    const out = readOnlyGateOutput(payload, payload.cwd ?? process.cwd(), process.env, l => process.stderr.write(l + "\n"));
    if (!out)
        return;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...out } }) + "\n");
}
try {
    main();
}
catch (err) {
    process.stderr.write(`read-only-gate: ${err.message} — command passes as is\n`);
}
