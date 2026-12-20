// Use as a Claude statusLine command (`node <plugin>/hooks/workflow-limit-statusline.mjs`), optionally followed by
// the existing renderer and its arguments: it records the limits Claude passes, then hands the same input to the
// renderer, run with no shell, and exits with the renderer's status.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT, hookArgs, isFile, readStdin, spawnProgram, stateDir, warn } from "./hook-lib.mjs";

const input = readStdin().replace(/\n+$/, "") + "\n";
const cli = path.join(ROOT, "build", "session-cli.js");
if (isFile(cli))
  spawnSync(process.execPath, [cli, "record-claude-statusline", stateDir()], {
    input,
    stdio: ["pipe", "ignore", "inherit"],
  });
const [renderer, ...args] = hookArgs();
if (renderer !== undefined) {
  const r = spawnProgram(renderer, args, { input, stdio: ["pipe", "inherit", "inherit"] });
  if (r.error) warn(`workflow-limit-statusline: ${r.error.message}`);
  process.exitCode = r.status ?? 1;
}
