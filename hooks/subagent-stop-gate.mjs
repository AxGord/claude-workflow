// SubagentStop: block while the agent owns a running Claude Code background shell. On a passing stop, let the
// agent cap release the slot. Separate commands in hooks.json would run in parallel and release the slot even
// when this gate blocks.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT, agentCap, isFile, readStdin, warn } from "./hook-lib.mjs";

const payload = readStdin();
const gate = path.join(ROOT, "build", "subagent-stop-hook.js");
let blocked = false;
if (!isFile(gate)) {
  warn(`subagent-stop-gate: ${gate} missing (npm run build) — the stop passes`);
} else {
  const r = spawnSync(process.execPath, [gate], { input: payload, stdio: ["pipe", "inherit", "inherit"] });
  blocked = r.status === 2;
}
if (blocked) process.exitCode = 2;
else agentCap(payload);
