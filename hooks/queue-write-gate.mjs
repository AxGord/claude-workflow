// PreToolUse(Bash|Write|Edit|MultiEdit): an agent's hand edit of a queue file (a `.yaml` / `.yml` file in a
// `.claude/batch/` directory, or one with a `batch_size:` header and a `tasks:` list) is denied with the names of
// the tools that write it (`queue_add` / `queue_edit` / `queue_mark` / `queue_header`, `wf-queue`). A read passes;
// the engine's own writers are no Edit / Write call. It only decides, never rewrites the call. Fast path, no second
// process: a payload that names no `.yaml` / `.yml` file (in any case of its extension) cannot reach a queue file.
// Never breaks the call: no build / a failing gate → the call passes as it is with one line on stderr.
import { readStdin, runGate } from "./hook-lib.mjs";

const p = readStdin();
const lc = p.toLowerCase();
if (lc.includes(".yaml") || lc.includes(".yml")) runGate("queue-write-gate", "queue-write-gate-hook.js", p);
