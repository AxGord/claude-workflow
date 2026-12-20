// What each finished lease held against what its process tree ran, kept per label so a caller can
// right-size its own leases: `wf-run --usage`. A lease carries a running `LeaseMeter` in `pool.json`;
// its end appends one `UsageRecord` line to `usage.jsonl`: besides the meter, how long the lease queued
// (`waited_ms`) and, when its runner measured it, the cpu time of the run (`cpu_ms`, its own rusage).
// Pure apart from the file functions.
import fs from "node:fs";
import path from "node:path";

export const USAGE_FILE = "usage.jsonl";
const USAGE_MAX_BYTES = 1 << 20;
// A meter advances at most this often (every advance rewrites pool.json and wakes every waiter) ...
export const METER_STEP_MS = 10_000;
// ... and credits a gap longer than this to nobody: the lease was not sampled over it.
export const METER_MAX_GAP_MS = 30_000;
const MS_PER_MIN = 60_000;
export const DEFAULT_USAGE_WINDOW_MS = 24 * 60 * MS_PER_MIN;

/** Thread-milliseconds a lease held and ran over the time it was sampled (`ms`). */
export interface LeaseMeter {
  /** The last advance (ms since epoch). */
  readonly at: number;
  /** Wall ms the lease was sampled over. */
  readonly ms: number;
  /** Busy cpus x ms: what its tree ran. */
  readonly used: number;
  /** Threads held above what the tree ran, x ms. */
  readonly idle: number;
  /** What the tree ran above the threads held, x ms. */
  readonly over: number;
}

/** One finished lease: its label key, threads, wall ms, its queue wait and run cpu, and its meter without the clock. */
export interface UsageRecord {
  readonly at: number;
  readonly label: string;
  readonly threads: number;
  /** Sampled thread-ms across size changes. Older records used one size throughout. */
  readonly sampled_held?: number;
  readonly ms: number;
  readonly measured_ms: number;
  readonly used: number;
  readonly idle: number;
  readonly over: number;
  /** Queue wait of the lease: its arrival to its grant. Absent: a record from before the column. */
  readonly waited_ms?: number;
  /** User + system cpu ms of the leased command and everything it waited for (what `time(1)` totals). Absent: the runner did not measure it. */
  readonly cpu_ms?: number;
}

export interface UsageRow {
  readonly label: string;
  readonly n: number;
  /** Threads held, weighted by the sampled time. */
  readonly held: number;
  /** Busy cpus the trees ran, weighted by the sampled time. */
  readonly used: number;
  readonly idleThreadMin: number;
  readonly overThreadMin: number;
  /** Share of the leases' wall time that was sampled. */
  readonly coverage: number;
  /** Cpu minutes the measured runs used; undefined when no lease of the label carries `cpu_ms`. */
  readonly cpuMin?: number;
  /** The p90 (nearest rank) queue wait in ms over the leases that carry `waited_ms`; undefined when none does. */
  readonly waitP90Ms?: number;
}

/**
 * `meter` moved to `now` with what the tree runs (`runs`, busy cpus; undefined: unmeasured) against
 * the threads held. Undefined while the last advance is under METER_STEP_MS old, so a pass does not
 * rewrite the pool. An unmeasured stretch moves the clock and credits nothing.
 */
export function advanceMeter(
  meter: LeaseMeter | undefined,
  started: number,
  threads: number,
  runs: number | undefined,
  now: number,
  flush = false,
): LeaseMeter | undefined {
  const at = meter?.at ?? started;
  const dt = now - at;
  if (threads <= 0 || dt <= 0 || (!flush && dt < METER_STEP_MS)) return undefined;
  const credit = runs !== undefined && dt <= METER_MAX_GAP_MS ? dt : 0;
  runs ??= 0;
  return {
    at: now,
    ms: (meter?.ms ?? 0) + credit,
    used: (meter?.used ?? 0) + runs * credit,
    idle: (meter?.idle ?? 0) + Math.max(0, threads - runs) * credit,
    over: (meter?.over ?? 0) + Math.max(0, runs - threads) * credit,
  };
}

/** What a finished lease adds to its record besides the meter. */
export interface UsageExtras {
  readonly waitedMs?: number;
  readonly cpuMs?: number;
  readonly sampledHeld?: number;
}

/** The record of a lease that ended; a lease nobody sampled still records its wait. */
export function usageRecord(
  label: string,
  threads: number,
  started: number,
  now: number,
  meter: LeaseMeter | undefined,
  extras: UsageExtras = {},
): UsageRecord | undefined {
  if (threads <= 0) return undefined;
  return {
    at: now,
    label,
    threads,
    ms: Math.max(0, now - started),
    ...(extras.sampledHeld !== undefined ? { sampled_held: Math.round(extras.sampledHeld) } : {}),
    measured_ms: meter?.ms ?? 0,
    used: Math.round(meter?.used ?? 0),
    idle: Math.round(meter?.idle ?? 0),
    over: Math.round(meter?.over ?? 0),
    ...(extras.waitedMs !== undefined
      ? { waited_ms: Math.max(0, Math.round(extras.waitedMs)) }
      : {}),
    ...(extras.cpuMs !== undefined ? { cpu_ms: Math.max(0, Math.round(extras.cpuMs)) } : {}),
  };
}

/**
 * The shell a measured `wf-run` runs its command through: the command, then `times` (the POSIX
 * builtin: user and system cpu of the shell and, on its second line, of every child it waited
 * for) written to the file the shell is named by (`$0`), the exit code kept. A file and not an
 * inherited descriptor: Git for Windows' `sh` cannot use a descriptor above 2 that Node hands it
 * (`3: Bad file descriptor`). The name lives in `$0`, not a variable, so the command's own
 * environment is left as it was. The shell traps the signals `wf-run` forwards to the group (a handler, not ignoring:
 * the command still gets them with their default action) so it outlives the command and the
 * command's own exit code, not 128+signal of the shell, is the result.
 */
export const CPU_MEASURE_SCRIPT =
  'trap : TERM INT HUP; (exec "$@"); c=$?; times >"$0" 2>/dev/null; exit $c';

/**
 * The cpu ms (user + system) of the children on the second line of `times` output
 * (`0m1.482s 0m0.064s`; a locale may write the point as a comma), or undefined when it is absent.
 */
export function parseChildCpuMs(times: string): number | undefined {
  const line = times.split("\n")[1];
  if (line === undefined) return undefined;
  const parts = [...line.matchAll(/(\d+)m(\d+(?:[.,]\d+)?)s/g)];
  if (parts.length !== 2) return undefined;
  return Math.round(
    parts.reduce((a, m) => a + (Number(m[1]) * 60 + Number(m[2].replace(",", "."))) * 1000, 0),
  );
}

/** One line to `usage.jsonl`; a file that cannot be written is not the pool's failure. */
export function appendUsage(dir: string, rec: UsageRecord): void {
  const fp = path.join(dir, USAGE_FILE);
  try {
    if (fs.existsSync(fp) && fs.statSync(fp).size > USAGE_MAX_BYTES) fs.renameSync(fp, `${fp}.1`);
    fs.appendFileSync(fp, `${JSON.stringify(rec)}\n`);
  } catch {
    /* best effort */
  }
}

function isRecord(v: unknown): v is UsageRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.label === "string" &&
    ["at", "threads", "ms", "measured_ms", "used", "idle", "over"].every(
      k => typeof r[k] === "number" && Number.isFinite(r[k]),
    ) &&
    ["waited_ms", "cpu_ms", "sampled_held"].every(
      k => r[k] === undefined || (typeof r[k] === "number" && Number.isFinite(r[k])),
    )
  );
}

/** The records of `usage.jsonl.1` and `usage.jsonl`, oldest first; a damaged line is skipped. */
export function readUsage(dir: string): UsageRecord[] {
  const out: UsageRecord[] = [];
  for (const name of [`${USAGE_FILE}.1`, USAGE_FILE]) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const rec: unknown = JSON.parse(line);
        if (isRecord(rec)) out.push(rec);
      } catch {
        /* a damaged line */
      }
    }
  }
  return out;
}

/** `90m`, `24h`, `2d` as ms; undefined for anything else. */
export function parseSince(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([mhd])$/.exec(text);
  if (!m) return undefined;
  const unit = { m: MS_PER_MIN, h: 60 * MS_PER_MIN, d: 24 * 60 * MS_PER_MIN }[
    m[2] as "m" | "h" | "d"
  ];
  const ms = Number(m[1]) * unit;
  return ms > 0 ? ms : undefined;
}

/** The nearest-rank p90 of `values`, undefined when empty. */
function percentile90(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.9 * sorted.length) - 1];
}

/** `45s`, `1m20s`, `2h10m`; `-` for none. */
function formatWait(ms: number | undefined): string {
  if (ms === undefined) return "-";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** Per label: the leases that ended in the window, most idle thread-minutes first. */
export function summarizeUsage(
  records: readonly UsageRecord[],
  now: number,
  windowMs: number = DEFAULT_USAGE_WINDOW_MS,
): UsageRow[] {
  const by = new Map<string, UsageRecord[]>();
  for (const r of records) {
    if (r.at < now - windowMs) continue;
    by.set(r.label, [...(by.get(r.label) ?? []), r]);
  }
  const sum = (rs: readonly UsageRecord[], f: (r: UsageRecord) => number): number =>
    rs.reduce((a, r) => a + f(r), 0);
  return [...by]
    .map(([label, rs]): UsageRow => {
      const sampled = sum(rs, r => r.measured_ms);
      const wall = sum(rs, r => r.ms);
      const cpu = rs.filter(r => r.cpu_ms !== undefined);
      const waits = rs.flatMap(r => (r.waited_ms === undefined ? [] : [r.waited_ms]));
      return {
        label,
        n: rs.length,
        held: sampled > 0 ? sum(rs, r => r.sampled_held ?? r.threads * r.measured_ms) / sampled : 0,
        used: sampled > 0 ? sum(rs, r => r.used) / sampled : 0,
        idleThreadMin: sum(rs, r => r.idle) / MS_PER_MIN,
        overThreadMin: sum(rs, r => r.over) / MS_PER_MIN,
        coverage: wall > 0 ? Math.min(1, sampled / wall) : 0,
        ...(cpu.length > 0 ? { cpuMin: sum(cpu, r => r.cpu_ms ?? 0) / MS_PER_MIN } : {}),
        ...(waits.length > 0 ? { waitP90Ms: percentile90(waits) } : {}),
      };
    })
    .sort((a, b) => b.idleThreadMin - a.idleThreadMin || (a.label < b.label ? -1 : 1));
}

/** The table `wf-run --usage` prints. */
export function formatUsage(rows: readonly UsageRow[], windowMs: number, dir: string): string {
  const hours = windowMs / (60 * MS_PER_MIN);
  const head = `pool usage ${dir}: leases ended in the last ${hours >= 48 ? `${Math.round(hours / 24)}d` : `${Math.round(hours * 10) / 10}h`}, per label (slice ids and commit hashes shown as *)`;
  if (rows.length === 0) return `${head}\nnone: no lease ended in the window`;
  const cells = rows.map(r => [
    String(r.n),
    r.held.toFixed(1),
    r.used.toFixed(1),
    r.idleThreadMin.toFixed(1),
    r.overThreadMin.toFixed(1),
    `${Math.round(r.coverage * 100)}%`,
    r.cpuMin === undefined ? "-" : r.cpuMin.toFixed(1),
    formatWait(r.waitP90Ms),
    r.label,
  ]);
  const titles = [
    "n",
    "held",
    "used",
    "idle thr-min",
    "over thr-min",
    "sampled",
    "cpu-min",
    "wait p90",
    "label",
  ];
  const width = titles.map((t, i) => Math.max(t.length, ...cells.map(c => c[i].length)));
  const line = (c: readonly string[]): string =>
    c.map((v, i) => (i === c.length - 1 ? v : v.padStart(width[i]))).join("  ");
  return [head, line(titles), ...cells.map(line)].join("\n");
}
