import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { windowsKillTree, windowsProcessStart } from "./host-tools.js";

// Boot times read from uptime drift by clock adjustments: within this, two readings are one boot.
const SAME_BOOT_TOLERANCE_MS = 60_000;

/** This machine's boot time; a pgid recorded under another boot names some other process. */
export function bootTimeMs(): number {
  return Math.round(Date.now() - os.uptime() * 1000);
}

/** `bootMs` (a `bootTimeMs()` reading) is this boot of the machine. */
export function sameBoot(bootMs: number): boolean {
  return Math.abs(bootTimeMs() - bootMs) < SAME_BOOT_TOLERANCE_MS;
}

let stableBootId: string | undefined;

/** A kernel boot identity that can be compared across processes after a clock adjustment. */
export function bootId(): string | undefined {
  return (stableBootId ??= readBootId());
}

/** Only a kernel UUID can establish that a pending lease is from another boot. */
export function normalizeBootId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim().toLowerCase();
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ? id : undefined;
}

export function readBootId(
  platform = process.platform,
  exec: (
    file: string,
    args: string[],
    options: ExecFileSyncOptionsWithStringEncoding,
  ) => string = execFileSync,
): string | undefined {
  try {
    if (platform === "linux")
      return normalizeBootId(fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8"));
    if (platform === "darwin") {
      const out = exec("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return normalizeBootId(out);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * When the process started: `ps -o lstart` on macOS and Linux, its creation time from PowerShell on Windows (no
 * `ps` there). An opaque identity, compared only with an earlier reading of the same kind; undefined when the
 * process is gone or the reading fails.
 */
export function processStart(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  exec: Parameters<typeof windowsProcessStart>[1] = execFileSync,
): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (platform === "win32") return windowsProcessStart(pid, exec);
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      env: { ...process.env, LC_ALL: "C" },
    }).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

/**
 * Signal a whole process group: every exec spawns detached (its own group),
 * so `sh -c` and everything it started die together. Falls back to the bare
 * pid for a process that is not a group leader.
 */
export function killProcessGroup(
  pid: number,
  signal: NodeJS.Signals = "SIGTERM",
  platform: NodeJS.Platform = process.platform,
  killTree: (pid: number) => boolean = windowsKillTree,
): void {
  // pids come from session JSON: kill(-1) would signal every process of the
  // user, kill(0) / kill(-0) the server's own group.
  if (!Number.isInteger(pid) || pid <= 1) return;
  // Windows has no process group to signal: `taskkill /T` ends the leader and what it started.
  if (platform === "win32" && killTree(pid)) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    /* not a group leader, or gone */
  }
  try {
    process.kill(pid, signal);
  } catch {
    /* already dead */
  }
}

/** A process exists (EPERM: it exists but belongs to another user). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Some process of the group is alive. */
export function isGroupAlive(pgid: number, platform: NodeJS.Platform = process.platform): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  // Windows has no group id: the group is its leader's pid, alive while the leader is.
  if (platform === "win32") return isPidAlive(pgid);
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The session context key holding the start time (`processStart`) of the process `claude_code_pid` names. */
export const OWNER_START_KEY = "claude_code_pid_start";

/**
 * The process a session records as its owner is still that process: its PID exists and, when the
 * session recorded the owner's start time, the process under that PID started then. A PID the OS
 * handed to an unrelated program after the owner died is gone. A session with no recorded start
 * (older than the key) or a `ps` that fails trusts the bare PID check.
 */
export function ownerAlive(context: Readonly<Record<string, unknown>>): boolean {
  const pid = context.claude_code_pid;
  if (typeof pid !== "number" || !isPidAlive(pid)) return false;
  const recorded = context[OWNER_START_KEY];
  if (typeof recorded !== "string" || recorded === "") return true;
  const now = processStart(pid);
  return now === undefined || now === recorded;
}
