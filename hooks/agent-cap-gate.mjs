// PreToolUse(Agent|Task), SubagentStart, SubagentStop (after subagent-stop-gate passes): refuse an Agent spawn
// at the project's `agents.max_live` (.claude/workflows/settings.yaml or settings.local.yaml beside it), and keep
// the count (a reservation at the spawn, the agent's own entry at its start, freed at its stop). It only decides,
// never rewrites the call. Never breaks the call: no build / a failing gate → the call passes as it is with one
// line on stderr. The fast path is `agentCap` in hook-lib.mjs.
import { agentCap, readStdin } from "./hook-lib.mjs";

agentCap(readStdin());
