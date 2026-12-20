// PreToolUse(Bash): run a command the project's .claude/workflows/pool-gate.yaml marks heavy under scripts/wf-run
// (one machine-wide thread pool), refuse one it denies, pass the rest. Never breaks the Bash call: without a build,
// or when the gate itself fails, the command passes as it is with one line on stderr.
import path from "node:path";
import { exists, isFile, parsePayload, payloadCwd, readStdin, runGate, walkUp } from "./hook-lib.mjs";

const p = readStdin();
const payload = parsePayload(p);
// Fast path, no second process: no pool-gate.yaml from the payload's cwd up to the git root → nothing to do. A
// command that starts with `cd` runs elsewhere than the payload cwd: the gate resolves the target.
const command = payload?.tool_input?.command;
const cwd = typeof command === "string" && command.startsWith("cd ") ? undefined : payloadCwd(payload);
const answer =
  cwd &&
  walkUp(cwd, d => {
    const wf = path.join(d, ".claude", "workflows");
    if (isFile(path.join(wf, "pool-gate.yaml"))) return "stop";
    // a JSON config left from before goes to the gate, which names the conversion on stderr
    if (isFile(path.join(wf, "pool-gate.json"))) return "stop";
    if (exists(path.join(d, ".git"))) return "pass";
    return undefined;
  });
if (answer !== "pass") runGate("pool-gate", "pool-gate-hook.js", p, "command");
