/** vitest's forks-pool worker entry, `workers/forks.js`; vitest builds the path with the host's separator */
export const WORKER_ENTRY = /workers[/\\]forks\.js$/;
export const isWorker = (r) => WORKER_ENTRY.test(r.argv1);
/** the record of a process below the outermost worker, not of that worker itself */
export const isUnderOuterWorker = (r) => r.outer !== null && r.outer !== r.pid;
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
