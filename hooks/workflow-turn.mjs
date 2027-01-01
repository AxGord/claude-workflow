// UserPromptSubmit / Stop / StopFailure: record where the conversation's last turn stands (`running` | `ended`) in
// $STATE_DIR/turn-state-<conversation>. The next process's resume pickup starts a wake turn only when the last turn
// did not end (src/session-cli.ts `record-turn`).
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT, hookArgs, isFile, isStageProcess, stateDir } from "./hook-lib.mjs";

const cli = path.join(process.env.CLAUDE_PLUGIN_ROOT || ROOT, "build", "session-cli.js");
if (!isStageProcess() && isFile(cli)) {
  const r = spawnSync(process.execPath, [cli, "record-turn", stateDir(), hookArgs()[0] ?? ""], {
    stdio: "inherit",
  });
  process.exitCode = r.status ?? 1;
}
