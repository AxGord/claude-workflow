// StopFailure records linked subagent limits, even when main is idle.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT, isFile, stateDir } from "./hook-lib.mjs";

const cli = path.join(process.env.CLAUDE_PLUGIN_ROOT || ROOT, "build", "session-cli.js");
if (isFile(cli)) {
  const r = spawnSync(process.execPath, [cli, "record-claude-limit", stateDir()], { stdio: "inherit" });
  process.exitCode = r.status ?? 1;
}
