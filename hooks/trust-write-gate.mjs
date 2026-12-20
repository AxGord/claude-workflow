// PreToolUse(Bash|Write|Edit|MultiEdit|NotebookEdit): an agent's write to the trust record
// ($STATE_DIR/trusted-workflows.json) or into the global workflows directory ($WORKFLOW_DIR, default
// ~/.claude/workflows) is denied (project settings `trust_gate: ask` asks the user instead); in that directory only the workflow and settings
// YAML, legacy settings JSON and the directory itself. It only decides, never rewrites the call. Fast path, no
// second process: with WORKFLOW_DIR unset, a payload that names neither `trusted-workflows` nor `workflows` (in any
// case: NTFS folds it) cannot reach either place. Never breaks the call: no build / a failing gate → the call
// passes as it is with one line on stderr.
import { readStdin, runGate } from "./hook-lib.mjs";

const p = readStdin();
if (process.env.WORKFLOW_DIR || p.toLowerCase().includes("workflows"))
  runGate("trust-write-gate", "trust-write-gate-hook.js", p);
