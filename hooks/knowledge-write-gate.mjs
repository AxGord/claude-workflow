// PreToolUse(Bash|Write|Edit|MultiEdit): the creation of a new memory file under <~/.claude>/projects/*/memory/ is
// denied (or asked) unless its frontmatter carries a `why-memory: 7|6 <reason>` line, in a project whose
// .claude/workflows/settings.yaml sets `memory_write_gate: "deny"|"ask"` (absent = off). An edit of an existing file
// is not gated. It only decides, never rewrites the call. Fast path, no second process: a payload that does not
// contain `memory` (in any case: NTFS folds it) cannot reach a memory directory. Never breaks the call: no build /
// a failing gate → the call passes as it is with one line on stderr.
import { readStdin, runGate } from "./hook-lib.mjs";

const p = readStdin();
if (p.toLowerCase().includes("memory")) runGate("knowledge-write-gate", "knowledge-write-gate-hook.js", p);
