// PreToolUse(Bash): the gate of a `cd` that fails in the middle of a command. A call whose `cd` names a
// directory that does not exist, and that goes on after it, would work in the start directory: it is refused
// (`cd_chain_gate` in the project's .claude/workflows/settings.yaml: `deny`, `warn`, `off`). It only decides,
// never rewrites the call. Fast path, no second process: a command with no `cd` / `pushd` word, or with no
// operator that goes on after a failure (`;`, a newline, `||`, or a `&&` list another one follows), passes.
// Never breaks the call: no build / a failing gate → the call passes as it is with one line on stderr.
import { parsePayload, readStdin, runGate } from "./hook-lib.mjs";

const p = readStdin();
const command = parsePayload(p)?.tool_input?.command;
if (typeof command === "string" && /\b(cd|pushd)\b/.test(command) && /[;\n]|\|\|/.test(command))
  runGate("cd-chain-gate", "cd-chain-gate-hook.js", p);
