import { execFileSync } from "node:child_process";

export const SUPERVISOR_ENV = "WF_CODEX_SUPERVISOR";

/** One host sweep. A subsequent empty scan confirms delivery before the account can run again. */
export function killAttemptMembers(id: string): boolean {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("invalid Codex attempt id");
  const marker = new RegExp(`(?:^|\\s)WF_CODEX_ATTEMPT=${id}(?:\\s|$)`);
  const supervisor = new RegExp(`(?:^|\\s)${SUPERVISOR_ENV}=${id}(?:\\s|$)`);
  const args =
    process.platform === "darwin"
      ? ["-xEww", "-o", "pid=,stat=,command="]
      : ["xeww", "-o", "pid=,stat=,args="];
  let table: string;
  try {
    // ps sees exec-time environments even when a worker's sandbox denied its own process probes.
    // Only the marker is used. Process arguments and environment values never enter the run log.
    table = execFileSync("ps", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 32 << 20,
      timeout: 2000,
    });
  } catch (err) {
    const { code, status } = err as NodeJS.ErrnoException & { status?: number };
    throw new Error(`cannot inspect subprocesses on the host (ps ${code ?? status})`);
  }
  let supervising = false;
  const survivors = [];
  for (const row of table.split("\n")) {
    const fields = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(row);
    if (!fields || fields[2].startsWith("Z")) continue;
    if (supervisor.test(fields[3])) supervising = true;
    if (!marker.test(fields[3])) continue;
    const pid = Number(fields[1]);
    if (pid > 1 && pid !== process.pid) survivors.push(pid);
  }
  for (const pid of survivors) {
    try {
      // Signal the identified process. A separate group can contain processes without the marker.
      process.kill(pid, "SIGKILL");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  }
  return !supervising && survivors.length === 0;
}

export async function reapAttempt(id: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!killAttemptMembers(id)) {
    if (Date.now() >= deadline) throw new Error("Codex subprocesses still alive after cleanup");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
