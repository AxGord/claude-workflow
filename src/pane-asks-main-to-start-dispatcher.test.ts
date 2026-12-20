import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const hasClaude = spawnSync("claude", ["--version"]).status === 0;
const sessionId = "wf-root";

type WakeContext = {
  main_wake_owed?: { id: string };
  wake_owed?: string;
  owner_wake_claimed?: unknown;
};

function canRunHostExec(): boolean {
  try {
    os.uptime();
    return true;
  } catch {
    return false;
  }
}

const cases = [
  {
    name: "wakes main once when the pane opens a slot at an agentless slice-dispatch report",
    at: "report",
    linked: false,
    pending: true,
    dispatcher: true,
    optIn: true,
  },
  {
    name: "wakes only the live dispatcher at collect",
    at: "collect",
    linked: true,
    pending: true,
    dispatcher: true,
    optIn: true,
  },
  {
    name: "asks main to replace a dead linked dispatcher already at dispatch",
    at: "dispatch",
    linked: true,
    pending: true,
    dispatcher: true,
    optIn: true,
    dead: true,
  },
  {
    name: "commits the header separately from the linked report pick and wakes only its agent",
    at: "report",
    linked: true,
    pending: true,
    dispatcher: true,
    optIn: true,
  },
  {
    name: "sends no wake for a window write that admits nothing",
    at: "report",
    linked: false,
    pending: false,
    dispatcher: true,
    optIn: true,
  },
  {
    name: "only the initiating pane recovers a dispatcher-start wake, even if admission returns during refresh",
    at: "report",
    linked: false,
    pending: true,
    dispatcher: false,
    optIn: true,
  },
  {
    name: "gives main the refill at an agentless collect with the opt-in off",
    at: "collect",
    linked: false,
    pending: true,
    dispatcher: true,
    optIn: false,
  },
];

for (const { name, at, linked, pending, dispatcher, optIn, dead } of cases) {
  // the engine's own pick runs at a linked report and, for a pane window raise, at a linked collect
  const needsHostExec = linked && (at === "report" || at === "collect");
  it.skipIf(!hasClaude || (needsHostExec && !canRunHostExec()))(
    name,
    () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-pane-main-")));
      try {
        // Build the real CLI outside the worktree and isolate its queue and session store.
        execFileSync(process.execPath, [
          "node_modules/typescript7/bin/tsc",
          "--outDir",
          path.join(dir, "build"),
        ]);
        fs.symlinkSync(path.resolve("node_modules"), path.join(dir, "node_modules"));
        fs.copyFileSync("package.json", path.join(dir, "package.json"));
        const workflows = path.join(dir, "workflows");
        fs.mkdirSync(workflows);
        fs.cpSync("templates", path.join(dir, "templates"), { recursive: true });
        fs.cpSync("scripts", path.join(dir, "scripts"), { recursive: true });
        fs.writeFileSync(
          path.join(workflows, "slice-dispatch.yaml"),
          "name: slice-dispatch\nextends: batch\n",
        );
        const state = path.join(dir, "state");
        fs.mkdirSync(state);
        const queue = path.join(dir, "queue.yaml");
        fs.writeFileSync(
          queue,
          `batch_size: 0\ntasks:\n  - {id: NEXT, status: pending, repo: ${dir}, workflow: batch-task, difficulty: 3, parked: ${!pending}}\n`,
        );
        const sessionFile = path.join(state, `${sessionId}.json`);
        const before = {
          session_id: sessionId,
          claude_session_id: "claude-1",
          started_at: "2026-11-07T10:00:00Z",
          overrides: {},
          ...(linked ? { agent_id: "agent-9" } : {}),
          context: {
            queue_file: queue,
            cwd: dir,
            ...(dispatcher ? { task_workflow: "batch-task" } : {}),
            ...(linked ? { dispatcher_call: "DRIVER" } : {}),
            claude_code_pid: process.pid,
          },
          active_frame: 0,
          stack: [{ workflow: "slice-dispatch", current_state: at, state_visits: { [at]: 1 } }],
          history: [],
        };
        fs.writeFileSync(sessionFile, JSON.stringify(before));
        const runNode = (...args: string[]) =>
          execFileSync(process.execPath, args, {
            encoding: "utf8",
            cwd: dir,
            env: {
              ...process.env,
              HOME: dir,
              STATE_DIR: "",
              WF_STATE_DIR: state,
              WF_POOL_DIR: path.join(dir, "pool"),
              WORKFLOW_DIR: workflows,
              WF_DISPATCHER: optIn ? "1" : "0",
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
        const runCli = (script: string, ...args: string[]) =>
          runNode(path.join(dir, "build", script), ...args);
        const fromFreshPane = (script: string, claim: string[], prepare?: string[]) =>
          runNode(
            "-e",
            `const { execFileSync } = require("node:child_process");
const [cli, claim, prepare] = process.argv.slice(1);
const run = args => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" }).trim();
const token = run(JSON.parse(claim));
if (prepare && (!token || run([...JSON.parse(prepare), token]).split("\\n", 1)[0] !== "ok")) process.exit(1);
process.stdout.write(token);`,
            path.join(dir, "build", script),
            JSON.stringify(claim),
            ...(prepare ? [JSON.stringify(prepare)] : []),
          );
        const cli = (...args: string[]) => runCli("queue-cli.js", queue, ...args);
        const header = cli(
          "--batch-size",
          "1",
          "--reason",
          "owner, plan pane",
          "--defer-wake",
          "--conversation",
          "claude-1",
        );
        expect(header).toContain("batch_size 0 → 1");
        expect(header).toContain("dispatcher wake pending");
        expect(fs.readFileSync(sessionFile, "utf8")).toBe(JSON.stringify(before));
        // Stopping after the atomic header command models an interruption before any wake write.
        // A retry of the original target must still find and process the pending wake.
        const stdout =
          at === "report" && !linked && pending && dispatcher
            ? cli("--batch-size", "1", "--reason", "owner, plan pane")
            : cli("--window-wake");
        if (at === "report" && !linked && pending && dispatcher) {
          expect(stdout).toContain("batch_size 1 → 1");
          expect(cli("--batch-size", "1", "--reason", "owner, plan pane")).toBe(
            "batch_size 1 → 1  # owner, plan pane\n",
          );
        }
        if (!linked) expect(stdout).not.toContain("SendMessage");
        if (linked && (at === "report" || at === "collect")) {
          expect(stdout).toContain("the plan pane sends its owed wake");
          expect(fs.readFileSync(queue, "utf8")).toMatch(/status: running/);
        } else if (pending) expect(cli("--dry-run")).toMatch(/^NEXT\t/m);
        else expect(() => cli("--dry-run")).toThrow("admitted 0 (dry run)");
        const readContext = () =>
          (JSON.parse(fs.readFileSync(sessionFile, "utf8")) as { context: WakeContext }).context;
        const context = readContext();
        const wake = context.main_wake_owed;
        if (dispatcher && !linked && pending) expect(wake?.id).toBeTypeOf("string");
        else expect(wake).toBeUndefined();
        const claimKey = context.wake_owed
          ? `agent:${context.wake_owed}`
          : wake
            ? `main:${wake.id}`
            : "";
        const mainClaimKey = dead ? `agent-main:${context.wake_owed}` : claimKey;
        const ownerArgs = [state, "claude-1", sessionId, claimKey];
        const ownerWake = (action: string, token?: string) =>
          runCli("session-cli.js", `${action}-owner-wake`, ...ownerArgs, ...(token ? [token] : []));
        if (claimKey) {
          // The pane process exits after recording its claim and before sending.
          const interrupted = fromFreshPane("session-cli.js", ["claim-owner-wake", ...ownerArgs]);
          expect(interrupted).not.toBe("");
          expect(readContext().owner_wake_claimed).toMatchObject({
            key: claimKey,
            token: interrupted,
          });
        }
        const after = fs.readFileSync(sessionFile, "utf8");
        const token = claimKey ? ownerWake("claim").trim() : "";
        if (claimKey) {
          expect(token).not.toBe("");
          expect(ownerWake("claim")).toBe("");
        }
        const startId = /^window_wake_start (\S+)$/m.exec(stdout)?.[1];
        let queueWakePending = false;
        let startToken = "";
        let foreignClaim = "";
        const claimArgs = [queue, "--window-wake", "claim", startId!, "claude-1"];
        const queueWake = (action: string, token?: string) =>
          cli("--window-wake", action, startId!, token ?? "claude-1");
        if (!dispatcher) {
          expect(startId).toBeTypeOf("string");
          foreignClaim = cli("--window-wake", "claim", startId!, "claude-2");
          expect(foreignClaim).toBe("");
          // A pane that stops after persisting preparation leaves the same wake owed.
          const interrupted = fromFreshPane("queue-cli.js", claimArgs, [
            queue,
            "--window-wake",
            "prepare",
            startId!,
          ]);
          const saved = fs.readFileSync(queue, "utf8");
          expect(saved).toContain("state: sent-unconfirmed");
          queueWakePending =
            runNode(
              "--input-type=module",
              "-e",
              'import { describeQueue, readQueue } from "./build/queue.js"; console.log(describeQueue(readQueue(process.argv[1])).windowWakePending)',
              queue,
            ).trim() === "true";
          // Both a dispatcher starting and the ready line leaving admission invalidate the old start.
          fs.writeFileSync(
            sessionFile,
            JSON.stringify({
              ...before,
              context: { ...before.context, task_workflow: "batch-task" },
            }),
          );
          expect(cli("--window-wake")).toBe("");
          expect(cli("--batch-size", "1", "--reason", "same window")).not.toContain(
            "Start a dispatcher",
          );
          fs.writeFileSync(sessionFile, after);
          fs.writeFileSync(queue, saved.replace("parked: false", "parked: true"));
          expect(cli("--window-wake")).toBe("");
          expect(queueWake("claim")).toBe("");

          // A real queue writer gets the lock first, after refresh's initial read of the parked line.
          const preload = path.join(dir, "unpark-before-lock.cjs");
          fs.writeFileSync(
            preload,
            `
const lockfile = require('proper-lockfile');
const { execFileSync } = require('node:child_process');
const [cli, queue] = process.argv.slice(1);
const original = lockfile.lock;
lockfile.lock = (file, options) => {
  if (file === queue) execFileSync(process.execPath, [cli, queue, '--edit', 'NEXT', '--set', 'parked=false']);
  return original(file, options);
};
`,
          );
          fs.writeFileSync(queue, saved.replace("parked: false", "parked: true"));
          expect(
            runNode(
              "--require",
              preload,
              path.join(dir, "build", "queue-cli.js"),
              queue,
              "--window-wake",
            ),
          ).toBe(stdout);
          expect(cli("--window-wake")).toBe(stdout);

          fs.writeFileSync(queue, saved);
          expect(cli("--window-wake")).toBe(stdout);
          // Admission can also disappear between processing the queue and preparing delivery.
          const staleToken = queueWake("claim").trim();
          fs.writeFileSync(
            queue,
            fs.readFileSync(queue, "utf8").replace("parked: false", "parked: true"),
          );
          expect(queueWake("prepare", staleToken)).toBe("");
          expect(queueWake("claim")).toBe("");
          fs.writeFileSync(queue, saved);
          startToken = queueWake("claim").trim();
          expect(startToken).toMatch(/^\S+$/);
          expect(startToken).not.toBe(interrupted);
          expect(fromFreshPane("queue-cli.js", claimArgs)).toBe("");
          expect(queueWake("confirm", startToken)).toBe("");
        }

        // The pane harness bridges the host process and filesystem APIs to the actual CLI reply
        // and persisted session, swapping them in only when the real button requests the write.
        const plugin = path.join(dir, "plugin");
        fs.mkdirSync(plugin);
        for (const entry of [".claude-plugin", "hooks", "types"]) {
          fs.cpSync(entry, path.join(plugin, entry), { recursive: true });
        }
        const harness = path.join(plugin, "hooks", "plan-pane.test.tsx");
        const setup = fs.readFileSync(harness, "utf8").split(/^test\(/m)[0];
        fs.writeFileSync(
          harness,
          setup +
            `
test('pane window write delivers the routed wake once', async ($, on) => {
  let paneConversation = SID
  const clock = engine(on, true, undefined, true, () => paneConversation)
  mockWakeTurns($, on, () => paneConversation)
  missingRecipient = ${dead ? "'agent-9'" : "undefined"}
  const paneSession = session => JSON.stringify({
    ...session, claude_session_id: paneConversation, context: { ...session.context, queue_file: QUEUE },
  })
  sessionText = paneSession(${JSON.stringify(before)})
  const originalQueue = { ...API_QUEUE }
  API_QUEUE.batchSize = ${dispatcher ? 0 : 1}
  API_QUEUE.windowWakePending = ${JSON.stringify(queueWakePending)}
  API_QUEUE.lines = API_QUEUE.lines.filter(line => line.id === 'NEXT-1')
  let writes = 0
  const startActions = []
  wfQueue = argv => {
    if (argv[2] === '--batch-size') {
      expect(argv.slice(1)).toEqual([QUEUE, '--batch-size', '1', '--reason', 'owner, plan pane', '--defer-wake', '--conversation', SID])
      writes++
      API_QUEUE.batchSize = 1
      return { exitCode: 0, stdout: ${JSON.stringify(header)}, stderr: '' }
    }
    if (argv[3]) {
      const action = argv[3]
      startActions.push([paneConversation, action])
      expect(argv.slice(1)).toEqual([QUEUE, '--window-wake', action, ${JSON.stringify(startId)}, action === 'claim' ? paneConversation : ${JSON.stringify(startToken)}, ...(action === 'authorize' ? [SID] : [])])
      if (paneConversation !== SID) return { exitCode: 0, stdout: ${JSON.stringify(foreignClaim)}, stderr: '' }
      if (action === 'prepare') expect(sent).toHaveLength(0)
      if (action === 'authorize') return { exitCode: 0, stdout: 'The queue can admit work. Start a dispatcher session', stderr: '' }
      if (action === 'confirm') {
        API_QUEUE.windowWakePending = false
        expect(sent).toHaveLength(1)
        expect(sent[0].text).toContain('Wake ID: ' + ${JSON.stringify(startId)})
      }
      return { exitCode: 0, stdout: action === 'claim' ? ${JSON.stringify(startToken)} : 'ok', stderr: '' }
    }
    expect(argv.slice(1)).toEqual([QUEUE, '--window-wake'])
    if (${JSON.stringify(!dispatcher)} && !API_QUEUE.windowWakePending)
      return { exitCode: 0, stdout: '', stderr: '' }
    sessionText = paneSession(JSON.parse(${JSON.stringify(after)}))
    sessionTouch++
    return { exitCode: 0, stdout: ${JSON.stringify(stdout)}, stderr: '' }
  }
  const claims = []
  sessionCli = argv => {
    if (argv[2] === 'release-owner-wake') {
      expect(argv.slice(-2)).toEqual([${JSON.stringify(claimKey)}, ${JSON.stringify(token)}])
      claims.push('release')
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    }
    if (argv[2] === 'prepare-owner-wake' || argv[2] === 'confirm-owner-wake') {
      const action = argv[2].split('-')[0]
      if (action === 'confirm') expect(sent.at(-1).to).toBe(SID)
      expect(argv.at(-1)).toBe(${JSON.stringify(token)})
      expect([${JSON.stringify(claimKey)}, ${JSON.stringify(mainClaimKey)}]).toContain(argv.at(-2))
      claims.push(action)
      if (action === 'confirm') return { exitCode: 1, stdout: '', stderr: 'session lock unavailable' }
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    }
    expect(argv[2]).toBe('claim-owner-wake')
    const key = argv.at(-1)
    expect([${JSON.stringify(claimKey)}, ${JSON.stringify(mainClaimKey)}]).toContain(key)
    if (claims.includes(key) && claims.at(-1) !== 'release') return { exitCode: 0, stdout: '', stderr: '' }
    claims.push(key)
    return { exitCode: 0, stdout: ${JSON.stringify(token)}, stderr: '' }
  }
  try {
    let foreignUi
    if (${JSON.stringify(!dispatcher)}) {
      paneConversation = 'claude-2'
      sessionText = paneSession(${JSON.stringify(before)})
      sessionTouch++
    }
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    if (${JSON.stringify(!dispatcher)}) {
      foreignUi = await $.ui.mount({ ...PANE, requestId: 'foreign-plan', surface: 'terminal' })
      await $.command.run({ command: 'wf-plan', args: '' })
      await clock.settle()
      expect(startActions).toContainEqual(['claude-2', 'claim'])
      expect(startActions.every(([, action]) => action === 'claim')).toBe(true)
      expect(sent).toEqual([])
      expect(API_QUEUE.windowWakePending).toBe(true)
      paneConversation = SID
      sessionText = paneSession(${JSON.stringify(before)})
      sessionTouch++
    }
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    ${
      dispatcher
        ? "await ui.press({ key: 'window-inc' })"
        : "await $.command.run({ command: 'wf-plan', args: '' })"
    }
    await clock.settle()
    await $.command.run({ command: 'wf-plan', args: '' })
    await clock.settle()
    await $.command.run({ command: 'wf-plan', args: '' })
    await ui.unmount()
    await foreignUi?.unmount()
    expect(writes).toBe(${dispatcher ? 1 : 0})
    if (${JSON.stringify(!dispatcher)}) expect(startActions.filter(([id]) => id === SID)).toEqual([[SID, 'claim'], [SID, 'prepare'], [SID, 'authorize'], [SID, 'confirm']])
    if (${JSON.stringify(Boolean(claimKey))}) {
      expect(claims.slice(0, ${dead ? 7 : linked ? 2 : 4})).toEqual(${
        dead
          ? `[${JSON.stringify(claimKey)}, 'prepare', 'release', ${JSON.stringify(mainClaimKey)}, 'prepare', 'prepare', 'confirm']`
          : linked
            ? `[${JSON.stringify(claimKey)}, 'prepare']`
            : `[${JSON.stringify(claimKey)}, 'prepare', 'prepare', 'confirm']`
      })
      if (${JSON.stringify(!linked || !!dead)}) expect(logs.join('\\n')).toContain('confirm-owner-wake: Error: session lock unavailable')
    }
    console.log('PANE-MAIN-WAKES ' + JSON.stringify(sent))
  } finally {
    Object.assign(API_QUEUE, originalQueue)
  }
})
`,
        );
        const result = spawnSync("claude", ["plugin", "test", plugin], {
          encoding: "utf8",
          timeout: 120_000,
          cwd: dir,
          env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(dir, "claude-config") },
        });
        const output = result.stdout + result.stderr;
        expect(result.status, output).toBe(0);
        const wakeLine = /PANE-MAIN-WAKES (\[.*\])/m.exec(output);
        expect(wakeLine, output).not.toBeNull();
        const wakes = JSON.parse(wakeLine![1]) as { to: string; text: string }[];
        expect(wakes).toHaveLength(dead ? 2 : pending ? 1 : 0);
        if (linked && (at === "report" || at === "dispatch")) {
          const claimedSession = fs.readFileSync(sessionFile);
          fs.writeFileSync(sessionFile, JSON.stringify(before));
          fs.writeFileSync(
            queue,
            "batch_size: 0\ntasks:\n  - {id: NEXT, status: pending, repo: " +
              dir +
              ", workflow: batch-task, difficulty: 3}\n",
          );
          expect(cli("--batch-size", "1", "--reason", "direct CLI")).toContain(
            'SendMessage({ to: "agent-9", message: "dispatch" })',
          );
          fs.writeFileSync(sessionFile, claimedSession);
        }
        if (!pending) return;
        expect(wakes[0].to).toBe(linked ? "agent-9" : "claude-1");
        if (dead) {
          expect(wakes[0].text).toBe("dispatch");
          expect(wakes[1].to).toBe("claude-1");
          expect(wakes[1].text).toContain(
            'status({ session_id: "wf-root", key: "dispatcher_call" })',
          );
        } else if (linked) {
          // the engine's pick admitted the line, so the agent gets the dispatch wake, never `lines added`
          expect(wakes[0].text).toBe("dispatch");
        } else if (dispatcher) {
          expect(wakes[0].text).toContain(sessionId);
          expect(wakes[0].text).toContain('transition: "refill"');
          expect(wakes[0].text).toContain(`Wake ID: ${wake!.id}`);
          if (optIn) expect(wakes[0].text).toContain("DRIVER — the dispatcher");
        } else {
          expect(wakes[0].text).toContain("Start a dispatcher session");
          expect(wakes[0].text).toContain(`Wake ID: ${startId}`);
          expect(queueWake("prepare", startToken)).toBe("ok\n");
          const authorize = (conversation = "claude-1") =>
            cli("--window-wake", "authorize", startId!, startToken, conversation);
          expect(authorize("claude-2")).toBe("");
          expect(authorize()).toContain("Start a dispatcher session");
          const raised = fs.readFileSync(queue, "utf8");
          cli("--batch-size", "0", "--reason", "closed while prompt waits");
          expect(authorize()).toBe("");
          fs.writeFileSync(queue, raised);
          expect(queueWake("confirm", startToken)).toBe("ok\n");
          expect(queueWake("claim")).toBe("");
          expect(cli("--batch-size", "1", "--reason", "owner, /wf-window")).toBe(
            "batch_size 1 → 1  # owner, /wf-window\n",
          );
        }
        if (claimKey) {
          expect(ownerWake("release", token)).toBe("ok\n");
          // Model a dead conversation as well as a pane lost before confirmation.
          const beforeRecovery = JSON.parse(fs.readFileSync(sessionFile, "utf8")) as {
            context: { claude_code_pid?: number };
          };
          delete beforeRecovery.context.claude_code_pid;
          fs.writeFileSync(sessionFile, JSON.stringify(beforeRecovery));
          const interrupted = fromFreshPane(
            "session-cli.js",
            ["claim-owner-wake", ...ownerArgs],
            ["prepare-owner-wake", ...ownerArgs],
          );
          expect(readContext().owner_wake_claimed).toMatchObject({
            key: claimKey,
            token: interrupted,
            state: "sent-unconfirmed",
          });
          const recovery = ownerWake("claim").trim();
          expect(recovery).toMatch(/^\S+$/);
          expect(recovery).not.toBe(interrupted);
          expect(ownerWake("claim")).toBe("");
          expect(ownerWake("confirm", recovery)).toBe("");
          const restarted = fs.readFileSync(sessionFile, "utf8");
          fs.writeFileSync(
            harness,
            setup +
              `
test('a fresh pane resends an unacknowledged owner wake', async ($, on) => {
  const clock = engine(on, true, undefined, true)
  missingRecipient = ${dead ? "'agent-9'" : "undefined"}
  const session = JSON.parse(${JSON.stringify(restarted)})
  session.context.queue_file = QUEUE
  sessionText = JSON.stringify(session)
  const actions = []
  const confirmed = Promise.withResolvers()
  let claimed = false
  let sentAtConfirm
  sessionCli = argv => {
    const action = argv[2]
    if (action === 'claim-owner-wake') {
      if (claimed) return { exitCode: 0, stdout: '', stderr: '' }
      claimed = true
      actions.push(action)
      return { exitCode: 0, stdout: ${JSON.stringify(recovery)}, stderr: '' }
    }
    actions.push(action)
    expect(argv.at(-1)).toBe(${JSON.stringify(recovery)})
    if (action === 'release-owner-wake') claimed = false
    if (action === 'prepare-owner-wake') expect(sent.filter(wake => wake.to === SID)).toEqual([])
    if (action === 'confirm-owner-wake') {
      sentAtConfirm = [...sent]
      confirmed.resolve()
    }
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.settle()
  if (${JSON.stringify(!linked || !!dead)}) await confirmed.promise
  await $.command.run({ command: 'wf-plan', args: '' })
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(actions).toEqual(${JSON.stringify([
    ...(dead ? ["claim-owner-wake", "prepare-owner-wake", "release-owner-wake"] : []),
    "claim-owner-wake",
    "prepare-owner-wake",
    ...(!linked || dead ? ["prepare-owner-wake"] : []),
    ...(!linked || dead ? ["confirm-owner-wake"] : []),
  ])})
  if (${JSON.stringify(!linked || !!dead)}) expect(sentAtConfirm).toEqual(${JSON.stringify(wakes)})
  expect(sent).toEqual(${JSON.stringify(wakes)})
})
`,
          );
          const restart = spawnSync("claude", ["plugin", "test", plugin], {
            encoding: "utf8",
            timeout: 120_000,
            cwd: dir,
            env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(dir, "claude-config") },
          });
          expect(restart.status, restart.stdout + restart.stderr).toBe(0);
          expect(ownerWake("prepare", recovery)).toBe(linked ? "ok\nagent-9\n" : "ok\n");
          expect(ownerWake("confirm", recovery)).toBe(linked ? "" : "ok\n");
          expect(ownerWake("claim")).toBe("");
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    150_000,
  );
}
