// The node preload and the ancestry rule of src/test-child-vitest.test.ts. A worker is told apart from
// the processes below it by an env var the outermost worker sets on itself and every descendant
// inherits, not by walking ppid through the probe's records: those hold node processes only, and a
// non-node hop between the outer worker and the inner vitest (npm exec's `sh -c`, which stays on
// Linux) cuts such a walk.
export interface ProbeRec {
  pid: number;
  ppid: number;
  argv1: string;
  /** pid of the outermost `workers/forks.js` process this one runs under or is; null outside one */
  outer: number | null;
  /** Vitest's assigned scheduling slot, recorded when the worker receives its start request */
  poolId?: number;
}

/** vitest's forks-pool worker entry, `workers/forks.js`; vitest builds the path with the host's separator */
export const WORKER_ENTRY = /workers[/\\]forks\.js$/;

export const isWorker = (r: Pick<ProbeRec, "argv1">): boolean => WORKER_ENTRY.test(r.argv1);

/** the record of a process below the outermost worker, not of that worker itself */
export const isUnderOuterWorker = (r: Pick<ProbeRec, "pid" | "outer">): boolean =>
  r.outer !== null && r.outer !== r.pid;

/** Record Node descendants, but add stdout noise only to Vitest's CLI. */
export const PROBE_SOURCE = [
  'const fs = require("node:fs");',
  'const wt = require("node:worker_threads");',
  "const a1 = process.argv[1] || '';",
  `const worker = wt.isMainThread && ${WORKER_ENTRY}.test(a1);`,
  "if (worker && !process.env.WF_OUTER_WORKER) process.env.WF_OUTER_WORKER = String(process.pid);",
  "const outer = process.env.WF_OUTER_WORKER ? Number(process.env.WF_OUTER_WORKER) : null;",
  "const write = poolId => fs.appendFileSync(process.env.WF_PROBE_FILE, JSON.stringify({pid: process.pid, ppid: process.ppid, argv1: a1, outer, poolId}) + '\\n');",
  "if (wt.isMainThread) write();",
  // Observe the IPC message without opening the channel before Vitest installs its listener.
  "if (worker && process.send) {",
  "  const emit = process.emit;",
  "  process.emit = function (event, ...args) {",
  "    const message = args[0];",
  "    if (event === 'message' && message?.__vitest_worker_request__ && message.type === 'start') write(message.poolId);",
  "    return emit.call(this, event, ...args);",
  "  };",
  "}",
  "if (wt.isMainThread && /(?:^|[/\\\\])vitest(?:\\.mjs)?$/.test(a1)) process.stdout.write('probe {\"noise\": true}\\n');",
].join("\n");
