import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { createDashboard } from "./dashboard.js";
import type { Loader } from "./loader.js";
import { describeQueue, readQueue } from "./queue.js";
import { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

// Two servers of different builds on one port: the old one (no version field in its answers) holds it,
// this session's engine finds it taken. The pane reading that port must say the data is from an old
// engine process. The pane runs under `claude plugin test`, as scripts/test-pane.sh runs it.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-old-engine-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function hasClaude(): boolean {
  try {
    execFileSync("claude", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const listening = (server: http.Server): Promise<void> =>
  new Promise(resolve => server.once("listening", () => resolve()));

/** What the pane gets from the shared port while an old server holds it and the current one is up too. */
async function answerOfSharedPort(queue: string): Promise<{ status: number; text: string }> {
  const storage = new Storage(path.join(dir, "state"));
  await storage.write("root", {
    session_id: "root",
    stack: [],
    active_frame: -1,
    history: [],
    overrides: {},
    context: { queue_file: queue },
  } as unknown as SessionState);

  // The old build: today's queue shape, no version field, and a judgement the current picker does not make.
  const view = describeQueue(readQueue(queue));
  const stale = JSON.stringify({
    ...view,
    lines: view.lines.map(l =>
      l.id === "LINE-B" ? { ...l, reason: "overlaps LINE-A (touches docs/x.md ~ docs/x.md)" } : l,
    ),
  });
  const old = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end(stale);
  });
  old.listen(0, "127.0.0.1");
  await listening(old);
  const port = (old.address() as AddressInfo).port;
  let stop: (() => void) | undefined;
  try {
    stop = createDashboard(storage, {} as Loader, port, () => Promise.reject(new Error("unused")));
    await new Promise(resolve => setTimeout(resolve, 500));
    const res = await fetch(`http://127.0.0.1:${port}/api/queue?file=${encodeURIComponent(queue)}`);
    return { status: res.status, text: await res.text() };
  } finally {
    stop?.();
    old.closeAllConnections();
    old.close();
  }
}

/** The pane's test: one owned session naming the queue, /api/queue answering what the shared port gave. */
const paneTest = (queue: string, reply: { status: number; text: string }): string => `
import { expect, test } from 'claude-code/testing'

const SESSION = ${JSON.stringify(
  JSON.stringify({
    session_id: "wf-root",
    claude_session_id: "claude-1",
    started_at: "2026-11-07T10:00:00Z",
    context: { queue_file: queue },
    stack: [{ workflow: "batch", current_state: "dispatch", state_visits: { dispatch: 1 } }],
    history: [],
  }),
)}
const NOW = Date.parse('2026-11-07T10:05:00Z')

test('a queue answered by an old engine process is said to be one', async ($, on) => {
  const panes: string[] = []
  on('session.id', () => ({ value: 'claude-1' }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: undefined }))
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'WF_STATE_DIR' ? '/state' : undefined }))
  on('fs.list', () => ({ value: [{ name: 'wf-root.json', kind: 'file', size: 1, mtimeMs: NOW - 60000 }] }))
  on('fs.read', () => ({ value: SESSION }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/engine' } }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }))
  on('agent.list', () => ({ value: [] }))
  on('http.fetch', (_: unknown, e: { url: string }) =>
    e.url.includes('/api/queue?file=')
      ? { value: { status: ${reply.status}, ok: ${reply.status === 200}, headers: {}, text: ${JSON.stringify(reply.text)} } }
      : { value: { status: 404, ok: false, headers: {}, text: '{}' } })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('command.register', (_: unknown, e: { name: string }) => ({ value: { command: e.name } }))
  on('ui.panes', () => ({ value: panes.map(id => ({ id })) }))
  on('ui.open', (_: unknown, e: { id: string }) => { panes.push(e.id); return { value: { isPlaced: true } } })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'workflow',
    component: 'Pane',
    requestId: 'workflow-plan',
    surface: 'terminal',
    props: { title: 'Workflow plan', isFocused: true, bodyColumns: 140, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
  })
  // the queue is drawn: the harness reads the answer
  expect(await ui.find({ type: 'Text', text: /LINE-A/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /old(er)? engine/i })).toBeDefined()
  await ui.unmount()
})
`;

it.skipIf(!hasClaude())(
  "the pane says the queue comes from an old engine process when an older server holds the port",
  async () => {
    const queue = path.join(dir, "queue.yaml");
    fs.writeFileSync(
      queue,
      "batch_size: 2\ntasks:\n  - {id: LINE-A, status: running, repo: /tmp, text: a}\n  - {id: LINE-B, status: pending, repo: /tmp, text: b}\n",
    );
    const reply = await answerOfSharedPort(queue);
    expect(reply.status).toBe(200);
    const plugin = path.join(dir, "plugin");
    for (const sub of [".claude-plugin", "hooks", "types"]) {
      fs.cpSync(path.join(root, sub), path.join(plugin, sub), {
        recursive: true,
        filter: src => !src.endsWith(".test.tsx"),
      });
    }
    fs.writeFileSync(path.join(plugin, "hooks", "old-engine.test.tsx"), paneTest(queue, reply));
    const run = await new Promise<{ code: number; out: string }>(resolve => {
      execFile("claude", ["plugin", "test", plugin], { timeout: 50_000 }, (err, stdout, stderr) =>
        resolve({ code: err ? 1 : 0, out: stdout + stderr }),
      );
    });
    expect(run.code, run.out).toBe(0);
  },
);
