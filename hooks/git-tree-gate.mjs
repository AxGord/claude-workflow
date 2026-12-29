// SessionStart, PreToolUse(Bash), PreToolUse(Write|Edit|MultiEdit|NotebookEdit): the guard of uncommitted work.
// A git call that would throw away content standing nowhere else, or take changes the session did not make, is
// refused (`git_tree_gate` in the project's .claude/workflows/settings.yaml: `off`, or `discard` / `foreign`:
// `deny`, `warn`, `off`); the other two events record when the session began and which files it edits. It only
// decides, never rewrites the call. Fast path, no second process: a Bash payload with no `git` word of its own
// passes. Never breaks the call: no build / a failing gate → the call passes as it is with one line on stderr.
import { parsePayload, readStdin, runGate } from "./hook-lib.mjs";

/** `git` as a word of its own, or right after a JSON escape (`\n`, `\r`, `\t`). */
const GIT_WORD = /(?:[^A-Za-z0-9_]|\\[nrt])git(?![A-Za-z0-9_])/;

const p = readStdin();
if (GIT_WORD.test(p) || parsePayload(p)?.tool_name !== "Bash")
  runGate("git-tree-gate", "git-tree-gate-hook.js", p);
