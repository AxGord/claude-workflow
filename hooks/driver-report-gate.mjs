// PreToolUse(SendMessage): a task driver's message to the agent that spawned it is denied with the way its report
// goes (SubagentHandback): the message would resume the dispatcher one level deeper. It only decides, never
// rewrites the call. Fast path, no second process: a payload that names no `workflow:driver` is no driver's call.
// Never breaks the call: no build / a failing gate → the call passes as it is with one line on stderr.
import { readStdin, runGate } from "./hook-lib.mjs";

const p = readStdin();
if (p.includes("workflow:driver")) runGate("driver-report-gate", "driver-report-gate-hook.js", p);
