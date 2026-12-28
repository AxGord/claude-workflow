// PreToolUse(Bash): a `sed` call Claude Code would ask the user about (a script it does not take for read-only
// on a file of a `.claude` folder) is denied with what to run instead, so an agent never stands on the question.
// Fast path, no second process: a payload with no `sed` word of its own passes. It only decides, never rewrites
// the call. Never breaks the call: no build / a failing gate → the call passes as it is with one line on stderr.
import { readStdin, runGate } from "./hook-lib.mjs";

/** `sed` as a word of its own, or right after a JSON escape (`\n`, `\r`, `\t`). */
const SED_WORD = /(?:[^A-Za-z0-9_]|\\[nrt])sed(?![A-Za-z0-9_])/;

const p = readStdin();
if (SED_WORD.test(p)) runGate("sed-gate", "sed-gate-hook.js", p);
