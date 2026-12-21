import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { recordClaudeLimit, claudeLimitReset } from "./claude-limit-wake.js";
import { cliReport } from "./session-cli.js";
import { Storage } from "./storage.js";
import { copyHook } from "./test-helpers.js";
import { CLAUDE_LIMIT_WAKE_KEY, type SessionState } from "./types.js";

// Run the actual workflow module in Claude Code's plugin host. Only the host's clock, state files, and I/O are faked.
const hostFixture = String.raw`
import { expect, mock, test } from 'claude-code/testing'

const cases = [
  ['root five-hour', '2026-12-19T02:00:00+02:00', '2026-12-19T04:00:00+02:00', '4am'],
  ['nested weekly', '2026-09-09T14:55:00+03:00', '2026-09-09T15:00:00+03:00', 'Sep 9 at 3pm'],
]

for (const [label, stoppedAt, resetAt, resetText] of cases) {
  test(label + ' limit wakes idle main once after the dispatcher reset', async ($, on) => {
    const root = label.startsWith('root')
    const started = Date.parse(stoppedAt)
    const reset = Date.parse(resetAt)
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    on('session.append', (_, e, next) => next(e))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.log', () => ({ value: undefined }))
    const clock = mock.clock(on, { now: started })
    const prompts: string[] = []
    let mtime = started
    let limitWake: { dispatcher: string; dueAt: number; claim?: string } | undefined
    let claimed = false
    const stop = 'You’ve hit your limit · resets ' + resetText + ' (Asia/Nicosia)'
    const notice = [
      '<task-notification>',
      '<task-id>dispatcher</task-id>',
      '<status>failed</status>',
      '<summary>Agent failed</summary>',
      '<result>' + stop + '</result>',
      '</task-notification>',
    ].join('\n')
    on('session.id', () => ({ value: 'main' }))
    on('env.get', () => ({ value: '/state' }))
    on('fs.list', () => ({ value: [
      { name: 'batch.json', kind: 'file', mtimeMs: mtime },
    ] }))
    on('fs.read', () => ({ value: JSON.stringify({
      session_id: 'a7ab3249', claude_session_id: 'main', started_at: new Date(started).toISOString(),
      ...(root ? {
        agent_id: 'dispatcher', active_frame: 0,
        stack: [{ workflow: 'batch', current_state: 'collect' }],
      } : {
        active_frame: 1,
        stack: [{ workflow: 'parent' }, { workflow: 'batch', current_state: 'collect',
          dispatcher: { call: 'spawn dispatcher', agent_id: 'dispatcher' } }],
      }),
      context: { queue_file: '/project/.claude/batch/queue.yaml', claude_limit_wake: limitWake,
        ...(root ? { dispatcher_call: 'spawn dispatcher' } : {}),
      },
    }) }))
    on('http.fetch', () => ({ value: { status: 404, ok: false, headers: {}, text: '{}' } }))
    on('ui.panes', () => ({ value: [] }))
    on('ui.status', () => ({ value: undefined }))
    on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/engine' } }))
    on('process.run', (_, e) => {
      const action = e.argv[2]
      let stdout = 'ok'
      if (action === 'record-claude-limit') {
        expect(JSON.parse(e.argv[4])).toEqual({
          session_id: 'main', agent_id: 'dispatcher', last_assistant_message: stop,
        })
        limitWake ??= { dispatcher: 'dispatcher', dueAt: reset }
        mtime++
      } else {
        expect(e.argv[6]).toBe('limit:' + reset)
        if (action === 'claim-owner-wake') {
          stdout = claimed || limitWake?.claim ? '' : 'token'
          if (stdout) claimed = true
        }
        if (action === 'confirm-owner-wake' && limitWake) {
          limitWake.claim = 'limit:' + reset
          mtime++
        }
      }
      return { value: { exitCode: 0, stdout, stderr: '' } }
    })
    on('prompt.submit', (_, e) => {
      prompts.push(e.text)
      return { text: e.text }
    })
    await $.session.start({ cwd: '/project', surface: 'terminal', isInteractive: true })
    await clock.settle()
    await $.session.append({
      door: 'prompt', origin: { kind: 'task-notification' }, uuid: 'dispatcher-limit',
      message: { type: 'user', role: 'user', content: [{ type: 'text', text: notice }] },
    })
    await clock.advance(reset - started - 15_000)
    expect(prompts).toEqual([])
    await clock.advance(30_000)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('continue after Claude usage limit')
    expect(prompts[0]).toContain('dispatcher')
    await clock.advance(60_000)
    expect(prompts).toHaveLength(1)
  })
}
`;

const claudeAvailable = spawnSync("claude", ["plugin", "test", "--help"]).status === 0;
const repo = fileURLToPath(new URL("..", import.meta.url));

test.skipIf(!claudeAvailable)(
  "a Claude usage-limit reset wakes the owning conversation",
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "wf-claude-limit-reset-"));
    try {
      const plugin = join(scratch, "workflow");
      const hooks = join(plugin, "hooks");
      mkdirSync(hooks, { recursive: true });
      cpSync(join(repo, ".claude-plugin"), join(plugin, ".claude-plugin"), { recursive: true });
      cpSync(join(repo, "types"), join(plugin, "types"), { recursive: true });
      for (const name of [
        "hooks.json",
        "plan-pane.tsx",
        "pane-view.ts",
        "module-dispatch.ts",
        "workflow-limit-stop.mjs",
        "hook-lib.mjs",
      ]) {
        copyFileSync(join(repo, "hooks", name), join(hooks, name));
      }
      writeFileSync(join(hooks, "limit-reset.test.ts"), hostFixture);

      const result = spawnSync("claude", ["plugin", "test", plugin], {
        encoding: "utf8",
        timeout: 15_000,
      });
      if (result.error) throw result.error;
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true });
    }
  },
  20_000,
);

test.each([
  ["2026-12-19T02:00:00+02:00", "4am (Asia/Nicosia)", "2026-12-19T04:00:00+02:00"],
  ["2026-09-09T14:55:00+03:00", "Sep 9 at 3pm (Asia/Nicosia)", "2026-09-09T15:00:00+03:00"],
  ["2026-12-31T23:15:00Z", "12:30am (UTC)", "2027-01-01T00:30:00Z"],
  ["2026-12-31T23:15:00Z", "Jan 1 at 3pm (UTC)", "2027-01-01T15:00:00Z"],
])("parses Claude's reported reset at %s from %s", (start, text, expected) => {
  expect(claudeLimitReset(`You've hit your limit · resets ${text}`, Date.parse(start))).toBe(
    Date.parse(expected),
  );
});

test("the linked root dispatcher alone schedules a wake at its reported reset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-limit-root-"));
  const storage = new Storage(dir, { eventLog: false });
  try {
    await storage.write("root", {
      session_id: "root",
      claude_session_id: "owner",
      active_frame: 0,
      agent_id: "dispatcher",
      stack: [{ workflow: "batch", current_state: "collect", state_visits: { collect: 1 } }],
      context: { dispatcher_call: "spawn dispatcher" },
      history: [],
    } as SessionState);
    const start = Date.parse("2026-12-19T02:00:00+02:00");
    const reset = Date.parse("2026-12-19T04:00:00+02:00");
    await recordClaudeLimit(
      storage,
      {
        session_id: "owner",
        agent_id: "dispatcher",
        last_assistant_message: "You’ve hit your limit · resets 4am (Asia/Nicosia)",
      },
      start,
    );
    expect(storage.read("root")?.context[CLAUDE_LIMIT_WAKE_KEY]).toMatchObject({
      dispatcher: "dispatcher",
      dueAt: reset,
      resetAt: reset,
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test.each(["before", "after"])(
  "uses statusline input arriving %s a directly linked worker's StopFailure and shares one delivery",
  async order => {
    const dir = mkdtempSync(join(tmpdir(), "wf-limit-claim-"));
    const file = join(dir, "queue.yaml");
    const storage = new Storage(dir, { eventLog: false });
    const start = Date.parse("2026-09-09T11:55:00Z");
    const stale = start + 35 * 60_000;
    const reset = Date.parse("2026-09-09T12:00:00Z");
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      writeFileSync(file, "batch_size: 1\nstale_task_after: 35\ntasks: []\n");
      const root = {
        session_id: "root",
        claude_session_id: "owner",
        active_frame: 0,
        agent_id: "dispatcher",
        stack: [{ workflow: "batch", current_state: "collect", state_visits: { collect: 1 } }],
        context: { dispatcher_call: "spawn dispatcher", queue_file: file, wake_owed: "refill" },
        history: [],
      } as unknown as SessionState;
      await storage.write("root", root);
      await storage.write("task", {
        ...root,
        session_id: "task",
        parent_session_id: "root",
        agent_id: "task-driver",
        stack: [
          { ...root.stack[0], workflow: "task", current_state: "work", state_visits: { work: 2 } },
        ],
        agent_links: [
          {
            agent_id: "old-worker",
            role: "worker",
            at: new Date(start).toISOString(),
            step: { workflow: "task", state: "work", visit: 1 },
          },
          {
            agent_id: "worker",
            role: "worker",
            at: new Date(start).toISOString(),
            step: { workflow: "task", state: "work", visit: 2 },
          },
        ],
        context: {},
      });

      const report = { session_id: "owner", agent_id: "worker", error: "rate_limit" };
      for (const agent_id of ["unlinked", "old-worker"]) {
        await recordClaudeLimit(storage, { ...report, agent_id });
        expect(storage.read("root")?.context[CLAUDE_LIMIT_WAKE_KEY]).toBeUndefined();
      }

      // Exercise the configured statusLine command and feed its exact stdin and argv to the CLI.
      const plugin = join(dir, "plugin");
      mkdirSync(join(plugin, "hooks"), { recursive: true });
      mkdirSync(join(plugin, "build"));
      const statusline = copyHook(join(plugin, "hooks"), "workflow-limit-statusline");
      writeFileSync(
        join(plugin, "build", "session-cli.js"),
        `
      const fs = require('node:fs');
      fs.writeFileSync(process.env.WF_STATUSLINE_CAPTURE,
        JSON.stringify([...process.argv.slice(2), fs.readFileSync(0, 'utf8')]));
    `,
      );
      const status = (session_id: string) =>
        JSON.stringify({
          session_id,
          rate_limits: {
            five_hour: { used_percentage: 85, resets_at: stale / 1000 },
            seven_day: { used_percentage: 100, resets_at: reset / 1000 },
          },
        });
      const feedStatusline = async (owner: string) => {
        const capture = join(dir, "statusline-input");
        const input = status(owner);
        const renderer = ["node", "-e", "process.stdin.pipe(process.stdout)"];
        const result = spawnSync(process.execPath, [statusline, ...renderer], {
          env: { ...process.env, STATE_DIR: dir, WF_STATUSLINE_CAPTURE: capture },
          input,
          encoding: "utf8",
          timeout: 5000,
        });
        if (result.error) throw result.error;
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual(JSON.parse(input));
        const args = JSON.parse(readFileSync(capture, "utf8")) as string[];
        await cliReport(args);
      };
      await feedStatusline("another-conversation");
      if (order === "before") {
        await feedStatusline("owner");
        expect(storage.read("root")?.context[CLAUDE_LIMIT_WAKE_KEY]).toBeUndefined();
        await storage.write("root", root); // A server snapshot predating the statusline write.
      }
      await recordClaudeLimit(storage, report);
      if (order === "after") {
        expect(storage.read("root")?.context[CLAUDE_LIMIT_WAKE_KEY]).toMatchObject({
          dueAt: stale,
        });
        await feedStatusline("owner");
      }
      expect(storage.read("root")?.context[CLAUDE_LIMIT_WAKE_KEY]).toMatchObject({
        dueAt: reset,
        resetAt: reset,
      });
      await storage.write("root", root);
      expect(storage.read("root")?.context[CLAUDE_LIMIT_WAKE_KEY]).toMatchObject({ dueAt: reset });
      const wake = (action: string, key: string, token?: string) =>
        cliReport([`${action}-owner-wake`, dir, "owner", "root", key, ...(token ? [token] : [])]);
      const key = `limit:${reset}`;
      expect(await wake("claim", "agent:refill")).toBe("");
      expect(await wake("claim", key)).toBe("");
      now.mockReturnValue(reset);
      const token = await wake("claim", key);
      expect(token).not.toBe("");
      expect(await wake("prepare", key, token)).toBe("ok");
      expect(await wake("confirm", key, token)).toBe("ok");
      await recordClaudeLimit(storage, {
        ...report,
        agent_id: "dispatcher",
        last_assistant_message: "You've hit your limit · resets Sep 9 at 3pm (Asia/Nicosia)",
      });
      expect(await wake("claim", key)).toBe("");
      expect(await wake("claim", "agent-main:refill")).toBe("");
      expect(await wake("claim", "agent:refill")).toBe("");
    } finally {
      now.mockRestore();
      rmSync(dir, { recursive: true });
    }
  },
);
