// PreToolUse(Bash|Write): a Write by a read-only type is allowed only in the task's report directory; a Bash call
// made by a read-only agent type (workflow:recon, workflow:reviewer) is allowed only when every pipeline segment
// starts with a declared reader (an allow list), and refused when it would write; the project's
// .claude/read-only-commands.yaml adds readers (`read`), write commands (`write`), the variables a NAME=value
// prefix may set (`envAllowed`) and the env the CLI reads (`env`, e.g. APQ_READ_ONLY=1). A guard against
// accidental writes, not an adversary. Fast path, no second process: a payload without a string agent_type is the
// main session or a plain call — nothing to do. Never breaks the Bash or Write call: no build / a failing gate →
// the command passes as it is with one line on stderr.
import { parsePayload, readStdin, runGate } from "./hook-lib.mjs";

const p = readStdin();
const payload = parsePayload(p);
if (payload === undefined || typeof payload.agent_type === "string")
  runGate("read-only-gate", "read-only-gate-hook.js", p, "command");
