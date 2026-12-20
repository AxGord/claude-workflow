import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shellCommand } from "./posix-shell.js";
import { CPU_MEASURE_SCRIPT, parseChildCpuMs } from "./pool-usage.js";
import { isGroupAlive, killProcessGroup } from "./process.js";
import { projectDefaultPriority } from "./project-settings.js";
import { PRIORITY_LEVELS, PriorityLevelSchema, type PriorityLevel } from "./types.js";

export const FORWARDED: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** The level of the cwd project's settings file, as a priority and its level; a bad file is an error, or under --fail-open one stderr line and no default. */
export function commandPriority(
  cwd: string,
  failOpen = false,
): { priority: number; level?: PriorityLevel } | undefined {
  const inherited = fromEnvironment();
  if (inherited) return inherited;
  let level: PriorityLevel | undefined;
  try {
    level = projectDefaultPriority(cwd);
  } catch (err) {
    if (!failOpen) throw err;
    process.stderr.write(`wf-run: project settings ignored — ${(err as Error).message}\n`);
  }
  return level === undefined ? undefined : { priority: PRIORITY_LEVELS[level], level };
}

/** WF_PRIORITY (and WF_PRIORITY_LEVEL) of the environment; a malformed value counts as absent. */
function fromEnvironment(): { priority: number; level?: PriorityLevel } | undefined {
  const priority = Number(process.env.WF_PRIORITY);
  if (
    process.env.WF_PRIORITY === undefined ||
    process.env.WF_PRIORITY === "" ||
    !Number.isInteger(priority)
  )
    return undefined;
  const level = PriorityLevelSchema.safeParse(process.env.WF_PRIORITY_LEVEL);
  return { priority, ...(level.success ? { level: level.data } : {}) };
}

interface CommandIO {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly input: string;
  readonly stdout: (data: Buffer) => void;
  readonly stderr: (line: string) => void;
  /** Tell the measured command which shell it must outlive to finish cleanup. */
  readonly measuringShellPidEnv?: string;
  /** Reap descendants that created another process group, before waiting for the pipes to close. */
  readonly afterExit?: () => Promise<void>;
}

interface RunResult {
  readonly code: number;
  readonly cpuMs?: number;
}

/**
 * Run the child in its own process group, forwarding signals to the group;
 * resolves its exit code. `onSpawn` gets the group id once the child exists.
 * WF_THREADS describes this run's own lease: `threads` when it has threads,
 * never one inherited from an outer lease; WF_PRIORITY is this run's priority.
 * `measure`: the command runs through `sh` and `times`, and the result carries its cpu ms
 * (what `time(1)` totals); a run that was killed before `times` ran has none.
 */
export function runCommand(
  cmd: string,
  args: readonly string[],
  opts: { priority: number; level?: PriorityLevel; runTimeoutSec?: number; leaseId?: string },
  threads?: number,
  onSpawn?: (pgid: number) => Promise<void>,
  measure = false,
  io?: CommandIO,
): Promise<RunResult> {
  const env = { ...(io?.env ?? process.env) };
  delete env.WF_THREADS;
  delete env.WF_LEASE_ID;
  if (opts.leaseId !== undefined) env.WF_LEASE_ID = opts.leaseId;
  delete env.WF_PRIORITY_LEVEL;
  if (threads !== undefined && threads > 0) env.WF_THREADS = String(threads);
  env.WF_PRIORITY = String(opts.priority);
  if (opts.level) env.WF_PRIORITY_LEVEL = opts.level;
  let shell = "sh";
  if (measure) {
    try {
      shell = shellCommand(env, undefined, io?.cwd ?? process.cwd());
    } catch (err) {
      (io?.stderr ?? ((s: string) => process.stderr.write(s)))(
        `wf-run: ${(err as Error).message}\n`,
      );
      return Promise.resolve({ code: 127 });
    }
  }
  const scratch = measure ? fs.mkdtempSync(path.join(os.tmpdir(), "wf-run-")) : undefined;
  const timesFile = scratch === undefined ? undefined : path.join(scratch, "times");
  const cpuMs = (): number | undefined => {
    if (timesFile === undefined) return undefined;
    try {
      return parseChildCpuMs(fs.readFileSync(timesFile, "utf8"));
    } catch {
      return undefined;
    } finally {
      fs.rmSync(scratch!, { recursive: true, force: true });
    }
  };
  return new Promise((resolve, reject) => {
    const stdio = io ? "pipe" : "inherit";
    const options = { detached: true, cwd: io?.cwd, env };
    // `$0` of the measuring shell is the times file (see CPU_MEASURE_SCRIPT)
    const measureArgs = io?.measuringShellPidEnv
      ? ['export "$1=$$"; shift; ' + CPU_MEASURE_SCRIPT, timesFile!, io.measuringShellPidEnv]
      : [CPU_MEASURE_SCRIPT, timesFile!];
    const child =
      timesFile === undefined
        ? spawn(cmd, args, { ...options, stdio })
        : spawn(shell, ["-c", ...measureArgs, cmd, ...args], {
            ...options,
            // The supervisor's signal channel is fd 4; fd 3 is a placeholder.
            stdio: io?.measuringShellPidEnv
              ? [stdio, stdio, stdio, "ignore", "pipe"]
              : [stdio, stdio, stdio],
          });
    // The supervisor is outside the shell group and relays signals to Codex.
    const control = child.stdio[4] as Writable | undefined;
    control?.on("error", () => {
      /* The supervisor may have exited before a signal reached the pipe. */
    });
    if (io) {
      child.stdout!.on("data", io.stdout);
      child.stderr!.setEncoding("utf8").on("data", io.stderr);
      child.stdin!.on("error", () => {
        /* An early exit closes the prompt pipe. */
      });
      child.stdin!.end(io.input);
    }
    const recorded =
      child.pid && onSpawn
        ? onSpawn(child.pid).catch(err =>
            process.stderr.write(
              `wf-run: could not record the process group: ${(err as Error).message}\n`,
            ),
          )
        : undefined;
    let interruptTimer: NodeJS.Timeout | undefined;
    const forward = (signal: NodeJS.Signals): void => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (control) control.write(signal + "\n");
      else killProcessGroup(child.pid, signal);
      // Escalate against Codex while the shell waits for the supervisor to finish cleanup.
      if (control && signal !== "SIGKILL")
        interruptTimer ??= setTimeout(() => forward("SIGKILL"), 1000);
    };
    const writeError = io?.stderr ?? ((s: string) => process.stderr.write(s));
    let timedOut = false;
    const timer =
      opts.runTimeoutSec === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            writeError(`wf-run: run timed out after ${opts.runTimeoutSec}s\n`);
            forward("SIGKILL");
          }, opts.runTimeoutSec * 1000);
    for (const s of FORWARDED) process.on(s, forward);
    let reaping: Promise<void> | undefined;
    let cleanup: Promise<void | Error> | undefined;
    const done = async (code: number): Promise<void> => {
      clearTimeout(timer);
      clearTimeout(interruptTimer);
      for (const s of FORWARDED) process.off(s, forward);
      const cpu = cpuMs();
      await recorded;
      await reaping;
      const cleanupError = await cleanup;
      if (cleanupError) throw cleanupError;
      resolve({ code: timedOut ? 124 : code, ...(cpu !== undefined ? { cpuMs: cpu } : {}) });
    };
    let spawnError: number | undefined;
    child.on("error", err => {
      process.stderr.write(`wf-run: ${cmd}: ${err.message}\n`);
      spawnError = (err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 126;
    });
    // The leader may exit while its descendants still hold output pipes or keep working.
    // End the attempt's group at exit; close follows once all output has drained.
    child.on("exit", () => {
      control?.destroy();
      clearTimeout(timer);
      clearTimeout(interruptTimer);
      if ((io || opts.runTimeoutSec !== undefined) && child.pid && isGroupAlive(child.pid)) {
        const pgid = child.pid;
        killProcessGroup(pgid, "SIGKILL");
        // A descendant can close its output early. The lease still owns it until the group is gone.
        reaping = (async () => {
          // A killed orphan can remain visible as a zombie until the host init reaps it.
          const until = Date.now() + 5000;
          while (isGroupAlive(pgid) && Date.now() < until)
            await new Promise(r => setTimeout(r, 25));
        })();
      }
      cleanup = io?.afterExit?.().catch(err => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        return err instanceof Error ? err : new Error(String(err));
      });
    });
    child.on(
      "close",
      (code, signal) =>
        void done(spawnError ?? code ?? 128 + (signal ? os.constants.signals[signal] : 0)).catch(
          reject,
        ),
    );
  });
}
