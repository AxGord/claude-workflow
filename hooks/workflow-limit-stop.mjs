// StopFailure records linked subagent limits, even when main is idle.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT, isFile, isStageProcess, stateDir } from "./hook-lib.mjs";

const cli = path.join(process.env.CLAUDE_PLUGIN_ROOT || ROOT, "build", "session-cli.js");
// The limit of a second account is the launcher's to report (`wf-codex` exit 76), not this process's owner's.
if (!isStageProcess() && isFile(cli)) {
  const r = spawnSync(process.execPath, [cli, "record-claude-limit", stateDir()], { stdio: "inherit" });
  process.exitCode = r.status ?? 1;
}
