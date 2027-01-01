import { expect, mock, test } from 'claude-code/testing'

import { parseSession, agentIdOf, countOf, wakesOf, wakesOwed, daySpends, failedSpend, landedUsd, ledgerClosedOf, ledgerLandedOf, ledgerParentOf, ledgerRunsOf, ledgerSpendOf, ledgerTotalsOf, landMs, parentUsd, projectDirOf, modelOf, movedTo, poolView, queueView, recentLand, spawnOf, startText } from './plan-pane'
import { SINGLE_FOLD_LEVELS, SINGLE_FOLD_ORDER, TAB_LINKS, cells, dayOf, dayText, execDeadlineMs, failedHeading, fitCells, foldFlipped, momentOf, nextGroups, planLayout, nodeText, paneTree, prioGlyph, doneHeading, spanText, statusBandTree, stepped, usdText } from './pane-view'
import type { PaneEl, PaneNode } from './pane-view'
import type { PoolState, SessionRow, Snapshot, View } from '../types'
import { API_POOL } from './fixtures/api-pool'
import { API_QUEUE as RECORDED_QUEUE } from './fixtures/api-queue'
import { START_REPLY, TRANSITION_REPLY } from './fixtures/engine-replies'

// Synthetic queues edit lines directly and exercise compatibility with older engine replies.
const { next: _recordedNext, ...recordedWithoutNext } = RECORDED_QUEUE
// the build of the server that answered: an answer naming none is an old engine's, which the pane says
const SERVED_BY = { version: '1.0.0', built: 1000, pid: 4242, started: '2026-11-07T09:00:00Z' }
const API_QUEUE = { ...recordedWithoutNext, engine: SERVED_BY, lines: recordedWithoutNext.lines.filter(l => !['NEXT-3', 'NEXT-4', 'NEXT-5'].includes(l.id)) }

const STATE_DIR = '/state'
const QUEUE = '/proj/.claude/batch/queue.yaml'
const SID = 'claude-1'

/** A root workflow session of this Claude session, naming the queue. */
const SESSION = JSON.stringify({
  session_id: 'wf-root',
  claude_session_id: SID,
  started_at: '2026-11-07T10:00:00Z',
  context: { queue_file: QUEUE },
  stack: [{ workflow: 'batch', current_state: 'dispatch', state_visits: { dispatch: 1 } }],
  history: [],
})

const PANE = {
  plugin: 'workflow',
  component: 'Pane',
  requestId: 'workflow-plan',
  props: { title: 'Workflow plan', isFocused: true, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

/** The panes the engine holds open, as the test's `ui.open` / `ui.close` stand-ins keep them. */
const panes: string[] = []
/** Every URL the pane fetched, in order. */
const fetched: string[] = []
/** What GET /api/pool answers: a status, or undefined for a refused connection. */
let queueDown = false
let queueReply: { status: number; text: string } | undefined
// whether lsof and ps name a listener of the dashboard's port
let portListener = false
/** `ui.open` fails (the pane cannot be seated). */
let openFails = false
let poolReply: { status: number; text: string } | undefined = { status: 200, text: JSON.stringify(API_POOL) }
/** What GET /api/pool?counts=1 answers (the tab label's cheap read): a status, or undefined for a refused connection. */
let countsReply: { status: number; text: string } | undefined = { status: 200, text: JSON.stringify({ budget: 12, held: 6 }) }
const NOW = Date.parse('2026-11-07T10:05:00Z')

/** What a session file reads as; a test that needs an agent linked to it swaps it. */
let sessionText = SESSION

/** A child session file beside the root's (its stage agent); undefined: none. */
let childText: string | undefined

/** How far past NOW the non-ticking clock reads (a test moves it to cross midnight). */
let clockShift = 0

/** How much later the session file reads as written (a test that swaps `sessionText` moves it so the pane re-reads it). */
let sessionTouch = 0

/** What GET /api/workflows answers (the graph: where a state goes, an exec's command and timeout, a driver's model); undefined: 404. */
let workflowsReply: string | undefined

/** What an exec's `.wait` file reads as (the pool wait the engine counted, ms); undefined: no such file. */
let waitFileText: string | undefined

/** Every `process.run` request, as JSON (the git log of the Landed tree). */
const ran: string[] = []

/** What a `wf-queue` run answers (the engine's own script, run by `/wf-window`, `/wf-reserve` and the Plan tab's buttons); undefined: the script is not stubbed (exit 1). */
let wfQueue: ((argv: string[]) => { exitCode: number; stdout: string; stderr: string }) | undefined
let sessionCli: ((argv: string[]) => { exitCode: number; stdout: string; stderr: string }) | undefined
/** What a `wf-run` run answers (the Pool tab's budget buttons run `wf-run --budget-by`); undefined: the script is not stubbed (exit 1). */
let wfRun: ((argv: string[]) => { exitCode: number; stdout: string; stderr: string }) | undefined
/** While set, a `wf-queue` run waits for it: a slow script, so a second press comes in before the first one is done. */
let wfQueueGate: Promise<void> | undefined

/** Agent messages and prompts delivered to the main conversation, and every toast and log line. */
const sent: unknown[] = []
let missingRecipient: string | undefined
let endedAgent: string | undefined
let pickupMarker: string | undefined
let appendWakePrompt: ((door: 'queue' | 'prompt', text: string) => Promise<unknown>) | undefined
let submitWake: ((text: string) => Promise<{ drop?: string }>) | undefined
const toasts: string[] = []
const logs: string[] = []
/** Every `ui.notify` of the pane, and the answer the host gives it; the durable owner-notice records, shared by every pane of the test. */
const notices: { text: string; title?: string }[] = []
/** The `key` of every `ui.notify` call, the refused ones included. */
const noticeKeys: (string | undefined)[] = []
let noticeAnswer: unknown = { isSent: true, channel: 'client' }
const noticeRecords = new Set<string>()
/** Command names `command.register` refuses (a built-in holds them). */
const takenNames = new Set<string>()
/** Every command the pane registered: name, description and argument hint, all the owner sees of it before running it. */
const registered: string[] = []

function mockWakeTurns($: any, on: any, conversation = () => SID): void {
  appendWakePrompt = (door, text) => $.session.append({
    door, origin: { kind: 'plugin', name: 'workflow' }, uuid: 'wake-turn',
    message: { type: 'user', role: 'user', content: [{ type: 'text', text }] },
  })
  on('session.append', (_: unknown, e: { message: { content: { text: string }[] } }, next: any) => {
    const text = e.message.content[0]?.text
    if (text?.includes('Wake ID: ')) sent.push({ to: conversation(), text })
    return next(e)
  })
}

/** `ticking`: the clock moves only when the test advances it, and the 15 s refresh fires on that (returned). */
function engine(on: any, withQueue: boolean | 'recorded', landed?: { git: string | ((req: unknown) => string); ledger: string }, ticking = false, conversation = () => SID, cancelTimer?: () => boolean) {
  panes.splice(0)
  fetched.splice(0)
  ran.splice(0)
  sent.splice(0)
  missingRecipient = undefined
  endedAgent = undefined
  pickupMarker = undefined
  appendWakePrompt = undefined
  submitWake = undefined
  toasts.splice(0)
  logs.splice(0)
  notices.splice(0)
  noticeKeys.splice(0)
  noticeAnswer = { isSent: true, channel: 'client' }
  noticeRecords.clear()
  takenNames.clear()
  wfQueue = undefined
  sessionCli = undefined
  wfRun = undefined
  wfQueueGate = undefined
  portListener = false
  queueReply = undefined
  sessionText = SESSION
  childText = undefined
  clockShift = 0
  sessionTouch = 0
  queueDown = false
  openFails = false
  poolReply = { status: 200, text: JSON.stringify(API_POOL) }
  countsReply = { status: 200, text: JSON.stringify({ budget: 12, held: 6 }) }
  workflowsReply = undefined
  waitFileText = undefined
  const clockHooks = (name: string, hook: (...args: any[]) => unknown) => on(name,
    name === 'clock.after' && cancelTimer
      ? (...args: any[]) => cancelTimer() ? { deny: 'module reloaded' } : hook(...args)
      : hook)
  const clock = ticking ? mock.clock(clockHooks, { now: NOW }) : undefined
  on('session.id', () => ({ value: conversation() }))
  if (!ticking) on('clock.now', () => ({ value: NOW + clockShift }))
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'WF_STATE_DIR' ? STATE_DIR : undefined }))
  on('fs.list', () => ({
    value: [
      { name: 'wf-root.json', kind: 'file', size: 1, mtimeMs: Date.parse('2026-11-07T10:04:00Z') + sessionTouch },
      ...(pickupMarker ? [{ name: pickupMarker, kind: 'file', size: 1, mtimeMs: NOW }] : []),
      ...(childText !== undefined ? [{ name: 'wf-child.json', kind: 'file', size: 1, mtimeMs: Date.parse('2026-11-07T10:04:00Z') }] : []),
      ...(landed ? [{ name: 'ledger.jsonl', kind: 'file', size: 9, mtimeMs: 1 }] : []),
    ],
  }))
  on('fs.read', (_: unknown, e: { path: string }) => {
    if (e.path.endsWith('.wait')) {
      if (waitFileText === undefined) throw new Error('ENOENT')
      return { value: waitFileText }
    }
    if (e.path.endsWith('wf-child.json')) return { value: childText ?? '' }
    return { value: e.path.endsWith('ledger.jsonl') ? (landed?.ledger ?? '') : withQueue ? sessionText : sessionText.replace(`"queue_file":"${QUEUE}"`, '"x":1') }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/engine' } }))
  on('agent.list', () => ({ value: endedAgent ? [{ id: endedAgent, status: 'completed' }] : [] }))
  on('session.send', (_: unknown, e: { to: string }) => {
    sent.push(e)
    return missingRecipient === e.to
      ? { isDelivered: false, reason: 'no live teammate of this session has the address' }
      : { isDelivered: true }
  })
  on('prompt.submit', async (_: unknown, e: { text: string }) => {
    const start = e.text.startsWith('Plan pane dispatcher-start wake: ')
    if (start) await appendWakePrompt?.('queue', e.text)
    const result = await submitWake?.(e.text) ?? {}
    if (result.drop) return result
    if (start) {
      await appendWakePrompt?.('prompt', e.text)
    } else {
      sent.push({ to: conversation(), text: e.text })
    }
    return { text: e.text }
  })
  on('ui.toast', (_: unknown, e: { text: string }) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.log', (_: unknown, e: { text: string }) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', (_: unknown, e: { text: string; title?: string; key?: string }) => {
    noticeKeys.push(e.key)
    if (noticeAnswer instanceof Error) throw noticeAnswer
    notices.push({ text: e.text, ...(e.title !== undefined ? { title: e.title } : {}) })
    return { value: noticeAnswer }
  })
  const agentClaims = new Set<string>()
  on('process.run', async (_: unknown, e: unknown) => {
    ran.push(JSON.stringify(e))
    const argv = (e as { argv?: string[] }).argv ?? []
    if (portListener && argv[0] === 'lsof') return { value: { exitCode: 0, stderr: '', stdout: '58844\n' } }
    if (portListener && argv.includes('lstart=')) return { value: { exitCode: 0, stderr: '', stdout: 'Thu Nov  5 20:12:00 2026\n' } }
    if (argv[0]?.endsWith('/scripts/wf-queue') && wfQueue) {
      await wfQueueGate
      return { value: wfQueue(argv) }
    }
    if (argv[0]?.endsWith('/scripts/wf-run') && wfRun) return { value: wfRun(argv) }
    if (argv[1]?.endsWith('/build/session-cli.js')) {
      if (argv[2] === 'claim-owner-notice' || argv[2] === 'release-owner-notice') {
        const record = argv.slice(4).join('|')
        const claimed = argv[2] === 'claim-owner-notice' && !noticeRecords.has(record)
        if (argv[2] === 'release-owner-notice') noticeRecords.delete(record)
        else noticeRecords.add(record)
        return { value: { exitCode: 0, stdout: claimed ? 'claimed' : '', stderr: '' } }
      }
      if (sessionCli) return { value: sessionCli(argv) }
      const key = argv[6] ?? ''
      let stdout = 'ok'
      if (key.startsWith('agent:')) {
        if (argv[2] === 'claim-owner-wake') {
          stdout = agentClaims.has(key) ? '' : 'token'
          agentClaims.add(key)
        }
        if (argv[2] === 'release-owner-wake') agentClaims.delete(key)
      }
      return { value: { exitCode: 0, stdout, stderr: '' } }
    }
    return { value: landed ? { exitCode: 0, stdout: typeof landed.git === 'function' ? landed.git(e) : landed.git, stderr: '' } : { exitCode: 1, stdout: '', stderr: '' } }
  })
  on('http.fetch', (_: unknown, e: { url: string }) => {
    fetched.push(e.url)
    if (queueDown) throw new Error('ECONNREFUSED')
    if (e.url.endsWith('/api/workflows') && workflowsReply !== undefined) return { value: { status: 200, ok: true, headers: {}, text: workflowsReply } }
    if (e.url.endsWith('/api/pool?counts=1')) {
      if (!countsReply) throw new Error('ECONNREFUSED')
      return { value: { status: countsReply.status, ok: countsReply.status === 200, headers: {}, text: countsReply.text } }
    }
    if (e.url.endsWith('/api/pool')) {
      if (!poolReply) throw new Error('ECONNREFUSED')
      return { value: { status: poolReply.status, ok: poolReply.status === 200, headers: {}, text: poolReply.text } }
    }
    if (e.url.includes('/api/queue?file=') && queueReply) return { value: { ...queueReply, ok: queueReply.status === 200, headers: {} } }
    return e.url.includes('/api/queue?file=')
      ? { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(withQueue === 'recorded' ? { ...RECORDED_QUEUE, engine: SERVED_BY } : API_QUEUE) } }
      : { value: { status: 404, ok: false, headers: {}, text: '{}' } }
  })
  if (!ticking) on('clock.every', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  registered.splice(0)
  on('command.register', (_: unknown, e: { name: string; description?: string; argumentHint?: string }) => {
    if (takenNames.has(e.name)) throw new Error(`"/${e.name}" refused: it is the built-in /${e.name}`)
    registered.push(`${e.name} ${e.description ?? ''} ${e.argumentHint ?? ''}`)
    return { value: { command: e.name } }
  })
  on('ui.panes', () => ({ value: panes.map(id => ({ id })) }))
  on('ui.open', (_: unknown, e: { id: string }) => {
    if (openFails) throw new Error('no surface')
    panes.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.close', (_: unknown, e: { id: string }) => {
    panes.splice(panes.indexOf(e.id), 1)
    return { value: undefined }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  return clock
}

test('the Plan tab is drawn from the engine\'s /api/queue answer', async ($, on) => {
  engine(on, 'recorded')
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Plan 1 \/ 2/ }))?.text).toContain('Plan 1 / 2')
    expect(await ui.find({ type: 'Text', text: /RUN-1/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /NEXT-1/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /NEXT-2/ })).toBeDefined()
    for (const id of ['NEXT-3', 'NEXT-4', 'NEXT-5']) expect(await ui.find({ type: 'Text', text: new RegExp(id) })).toBeDefined()
    // Five admissible lines fill Next, so the dependent line remains in Waiting.
    expect(await ui.find({ type: 'Text', text: /WAIT-1/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /Waiting/ }))?.text).toContain('Waiting 1')
    expect(await ui.find({ type: 'Text', text: /Next \(5\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /PARK-1/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('each row shows its kind glyph right after the bar: bug ※, research ⚑, feature and an absent kind ◆, the same column in all', async ($, on) => {
  engine(on, true, { git: ['ddd444\t07.11 10:00\tDONE-1', 'eee555\t07.11 09:00\tNOT-IN-QUEUE'].join('\n'), ledger: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /▰▰▰▰▱ ※ RUN-1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /▰▱▱▱▱ ⚑ NEXT-2 ↑/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /▰▰▱▱▱ ◆ NEXT-1  / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\?\?\?\?\? ◆ — \?    -10:00 ddd444 DONE-1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\?\?\?\?\?   — \?    -09:00 eee555 NOT-IN-QUEUE/ })).toBeDefined()
  // WAIT-1 hangs under NEXT-1 in Next
  expect(await ui.find({ type: 'Text', text: /▰▰▰▱▱ ◆ WAIT-1/ })).toBeDefined()
  await ui.unmount()
})

test('no queue: no tabs, the session tree alone', async ($, on) => {
  engine(on, false)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Plan/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /dispatch/ })).toBeDefined()
  await ui.unmount()
})

test('the Sessions tab: a session row opens its card', async ($, on) => {
  engine(on, true)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-sessions' })
  expect(await ui.find({ type: 'Text', text: /^now {3}$/ })).toBeUndefined()
  await ui.press({ key: 's-wf-root' })
  expect(await ui.find({ type: 'Text', text: /\(start\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^now {3}$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /waiting/ })).toBeDefined()
  await ui.unmount()
})

const WF = 'mcp__plugin_workflow_wf__'
const GROUP = {
  plugin: 'workflow',
  component: 'ToolGroup',
  props: {
    isActive: false,
    isExpanded: false,
    isCallsOnly: true,
    calls: [
      { tool: WF + 'start', input: { workflow: 'pipe' }, isRunning: false, isErrored: false, isInterrupted: false, output: [{ type: 'text', text: START_REPLY }] },
      { tool: WF + 'transition', input: { session_id: 'SID', transition: 'go' }, isRunning: false, isErrored: false, isInterrupted: false, output: [{ type: 'text', text: TRANSITION_REPLY }] },
      { tool: WF + 'queue_mark', input: {}, isRunning: false, isErrored: false, isInterrupted: false, output: 'A: running → done' },
    ],
  },
} as const

test('a group of engine calls draws as its chain of moves, read off the recorded replies', async ($, on) => {
  engine(on, true)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...GROUP, surface })
    const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text).join('')
    expect(texts).toContain('start pipe→plan')
    expect(texts).toContain('go→work')
    expect(texts).toContain('☰✓1')
    await ui.unmount()
  }
})

/** A session of the pipeline `ENG-X` (its queue line) with the agent `a6519b13` linked to it. */
const LINKED = JSON.stringify({ ...JSON.parse(SESSION), context: { queue_file: QUEUE, task: 'ENG-X' }, agent_id: 'a6519b13' })
const HARNESS_ROW = 'HARNESS ROW'
const SPAWN_INPUT = { description: 'drive ENG-X', subagent_type: 'workflow:driver', model: 'haiku', prompt: 'P = wf-root' }
const LAUNCHED = { status: 'async_launched', isAsync: true, agentId: 'a6519b13', description: 'drive ENG-X', resolvedModel: 'claude-haiku-5-5', prompt: 'p', outputFile: '/tmp/o' }

/** An Agent call's row as the plugin sees it, over the harness's own row (`HARNESS_ROW`). */
async function agentRow($: any, on: any, session: string, props: Record<string, unknown>) {
  engine(on, true)
  sessionText = session
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{HARNESS_ROW}</Text>
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'workflow',
    component: 'ToolUse',
    surface: 'terminal',
    props: { tool: 'Agent', tool_use_id: 'toolu_1', input: SPAWN_INPUT, isRunning: false, isErrored: false, isInterrupted: false, output: LAUNCHED, ...props },
  })
  const text = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text).join('')
  return { ui, text }
}

test('an Agent call linked to a session draws one line in the group style instead of the harness row: role, slice, model, state, age, lane link', async ($, on) => {
  const { ui, text } = await agentRow($, on, LINKED, {})
  expect(text).not.toContain(HARNESS_ROW)
  expect(text).toContain('⚙ [ENG-X] ')
  expect(text).toContain('driver')
  expect(text).toContain('haiku 5.5')
  expect(text).toContain('batch @ dispatch')
  expect(text).toContain('5m')
  expect(JSON.stringify(await ui.find({ type: 'Link' }))).toContain('http://127.0.0.1:3100/map/wf-root')
  await ui.unmount()
})

for (const running of [true, false])
  test(`an Agent call not yet linked reads as a workflow line off its own input: subagent type, description, model (${running ? 'running' : 'launched'})`, async ($, on) => {
    const { ui, text } = await agentRow($, on, SESSION, running ? { isRunning: true, output: undefined } : {})
    expect(text).not.toContain(HARNESS_ROW)
    expect(text).toContain('⚙ [ENG-X] ')
    expect(text).toContain('driver')
    expect(text).toContain(running ? 'haiku' : 'haiku 5.5')
    await ui.unmount()
  })

test('an Agent call of no workflow keeps the harness row', async ($, on) => {
  const input = { description: 'find x', subagent_type: 'Explore', model: 'haiku', prompt: 'p' }
  const { ui, text } = await agentRow($, on, SESSION, { input, output: { ...LAUNCHED, agentId: 'zzz' } })
  expect(text).toBe(HARNESS_ROW)
  await ui.unmount()
})

test('an expanded Agent row keeps the harness row', async ($, on) => {
  const { ui, text } = await agentRow($, on, LINKED, { isExpanded: true })
  expect(text).toBe(HARNESS_ROW)
  await ui.unmount()
})

for (const failure of [{ isErrored: true, output: 'Error: no such agent type' }, { isInterrupted: true }])
  test(`a failed or interrupted spawn keeps the harness row so the error stays readable (${Object.keys(failure)[0]})`, async ($, on) => {
    const { ui, text } = await agentRow($, on, LINKED, failure)
    expect(text).toBe(HARNESS_ROW)
    await ui.unmount()
  })

test('spawnOf, agentIdOf and modelOf read the call: the plugin\'s subagent types only, the result object or the text reply, the harness\'s model name', () => {
  expect(spawnOf(SPAWN_INPUT)).toEqual({ role: 'driver', label: 'ENG-X', model: 'haiku' })
  expect(spawnOf({ description: 'review the diff', subagent_type: 'workflow:reviewer' })).toEqual({ role: 'reviewer', label: 'review the diff', model: '' })
  expect(spawnOf({ description: 'x', subagent_type: 'Explore' })).toBeUndefined()
  expect(spawnOf({ description: 'x', subagent_type: 'other:workflow:driver' })).toBeUndefined()
  expect(spawnOf(undefined)).toBeUndefined()
  expect(agentIdOf(LAUNCHED)).toBe('a6519b13')
  expect(agentIdOf([{ type: 'text', text: 'Async agent launched.\nagentId: a6519b13dafdc6d3f (internal)' }])).toBe('a6519b13dafdc6d3f')
  expect(agentIdOf('Error: nope')).toBeUndefined()
  expect(agentIdOf(undefined)).toBeUndefined()
  expect(modelOf(LAUNCHED, 'haiku')).toBe('haiku 5.5')
  expect(modelOf({ resolvedModel: 'gpt-x' }, 'haiku')).toBe('gpt-x')
  expect(modelOf(undefined, 'haiku')).toBe('haiku')
})

const BAND = {
  plugin: 'workflow',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 3 },
} as const

test('the band hides while the pane is open and comes back after ui.close', async ($, on) => {
  engine(on, true)
  // the engine's own drawing, beneath the plugin: what a hidden band leaves
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ key: 'band-plan' })).toBeDefined()
  await band.press({ key: 'band-plan' })
  await band.unmount()
  const hidden = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await hidden.find({ key: 'band-plan' })).toBeUndefined()
  await hidden.unmount()
  // /wf-plan again closes the pane ($.ui.close through the plugin's own ui.close hook)
  await $.command.run({ command: 'wf-plan', args: '' })
  const back = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await back.find({ key: 'band-plan' })).toBeDefined()
  await back.unmount()
})

for (const withQueue of [true, false])
  test(`/wf-map prints the live map's URL; the pane's header links to it (${withQueue ? 'with' : 'without'} a queue)`, async ($, on) => {
    engine(on, withQueue)
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const out = await $.command.run({ command: 'wf-map', args: '' })
    expect(JSON.stringify(out)).toContain('http://127.0.0.1:3100/map')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const links = JSON.stringify(await ui.findAll({ type: 'Link' }))
    expect(links).toContain('http://127.0.0.1:3100/map')
    await ui.unmount()
  })

/** Every element of a pane tree, depth first. */
function elements(n: PaneNode): PaneEl[] {
  if (n === null || typeof n === 'string') return []
  if (Array.isArray(n)) return n.flatMap(elements)
  const el = n as PaneEl
  return [el, ...(el.el === 'link' ? [] : el.children.flatMap(elements))]
}

const EMPTY_QUEUE = { file: '/q', window: 3, done: 0, failed: 0, pending: 0, running: [], awaiting: [], ready: [], unblocked: [], waiting: [], failedLines: [], marks: {} }

/** The pane's tree on a view, with or without a work queue. */
function treeOn(tab: View, withQueue = true): PaneEl[] {
  const snapshot = { at: 0, sessions: [], queue: withQueue ? EMPTY_QUEUE : null, lands: [], recent: 0, days: {}, error: '' } as unknown as Snapshot
  const tree = paneTree({ snapshot, tab, expanded: '', folded: [], now: 0, columns: 100, rows: 30, poolCounts: { held: 14, budget: 14 }, pool: null })
  return (tree as PaneEl).el === 'box' ? ((tree as PaneEl & { el: 'box' }).children as PaneEl[]) : []
}

test("the header's first link is the open tab's own dashboard view, `map ↗` beside it", () => {
  // the paths are pinned to the dashboard's `routePath` in src/dashboard-routes.test.ts
  for (const tab of ['plan', 'sessions', 'waiting', 'pool'] as const) {
    const links = elements(treeOn(tab)).filter(e => e.el === 'link') as (PaneEl & { el: 'link' })[]
    expect(links.slice(0, 2).map(l => [l.href, l.label])).toEqual([
      [`http://127.0.0.1:3100${TAB_LINKS[tab].path}`, TAB_LINKS[tab].label],
      ['http://127.0.0.1:3100/map', 'map ↗'],
    ])
  }
  // Waiting has no view of its own: the Plan view
  expect(TAB_LINKS.waiting).toEqual(TAB_LINKS.plan)
  // no queue: the pane is the Sessions tree whatever tab was chosen
  const bare = elements(treeOn('pool', false)).filter(e => e.el === 'link') as (PaneEl & { el: 'link' })[]
  expect(bare[0]!.href).toBe('http://127.0.0.1:3100/sessions')
})

test("the tab row never includes a link: it is its own row, the links on the row under it", () => {
  const rows = treeOn('pool')
  const tabRow = rows[0]!
  expect(tabRow.el).toBe('box')
  const inTabRow = elements(tabRow)
  expect(inTabRow.filter(e => e.el === 'button').map(e => (e as PaneEl & { el: 'button' }).key)).toEqual(['tab-plan', 'tab-sessions', 'tab-waiting', 'tab-pool'])
  expect(inTabRow.some(e => e.el === 'link')).toBe(false)
  const linksRow = rows[1]!
  expect(elements(linksRow).filter(e => e.el === 'link')).toHaveLength(2)
  expect(elements(linksRow).some(e => e.el === 'button')).toBe(false)
})

test('movedTo names the active frame of a nested reply, the flat line otherwise, else nothing', () => {
  expect(movedTo('slice-dispatch @ collect (visit 304)\n\nbody')).toBe('collect')
  expect(movedTo('SESSION: S\npipe @ plan\n\nPlan')).toBe('plan')
  expect(movedTo('SESSION: S @ claim')).toBe('claim')
  expect(movedTo('SESSION: S @ claim\n\n---\nDRIVER — body')).toBe('claim')
  expect(movedTo('  [0] entry @ run_bug_fix (waiting)\n  [1] bug-fix @ classify ← ACTIVE\n\nbody')).toBe('classify')
  expect(movedTo('  [0] entry @ a (waiting)\n  [1] mid @ b (waiting)\n  [2] leaf @ c (visit 2) ← ACTIVE\n\nx')).toBe('c')
  expect(movedTo('done, nothing here')).toBeUndefined()
})

const GIT = ['aaa111\t07.11 13:49\tL-ONE', 'bbb222\t07.11 09:10\tL-NOLEDGER', 'ccc333\t06.11 00:20\tL-MIDNIGHT'].join('\n')
const row = (task: string, started: string, difficulty?: number) =>
  JSON.stringify({ workflow: 'engine-task', task, started_at: started, ...(difficulty ? { difficulty } : {}) })
/** A finished task run as the ledger holds it: `usd` its real spend (none: the run recorded no spend), `how` how it ended. */
const ran1 = (task: string, ended: string, usd?: number, how: 'landed' | 'closed' | 'failed' = 'landed') =>
  JSON.stringify({
    workflow: 'engine-task',
    task,
    started_at: '2026-11-07T08:00:00Z',
    ended_at: ended,
    outcome: how === 'failed' ? 'abandoned' : 'completed',
    visits: how === 'landed' ? { land: 1 } : { work: 1 },
    ...(usd !== undefined ? { spend: { agents: 1, usd, input: 1, output: 1, cache_read: 1, cache_write: 1 } } : {}),
  })
const LEDGER = [row('L-ONE', '2026-11-07T11:02:00Z', 4), row('L-MIDNIGHT', '2026-11-05T12:00:00Z'), ran1('L-ONE', '2026-11-07T11:50:00Z', 1.234)].join('\n')

test('ledgerRunsOf: latest run per line, foreign rows skipped', () => {
  const text = [
    row('A', '2026-11-08T10:00:00Z', 2),
    row('A', '2026-11-08T11:00:00Z', 6),
    '{"task":"B","workflow":"other","started_at":"2026-11-08T11:00:00Z"}',
    'torn{"task"',
  ].join('\n')
  const runs = ledgerRunsOf(text)
  expect([...runs.keys()]).toEqual(['A'])
  expect(runs.get('A')?.difficulty).toBe('6')
})

test('ledgerSpendOf: a line costs the sum of its runs; one run with no spend leaves the line unmeasured, never $0; the latest run decides the outcome', () => {
  const text = [
    ran1('A', '2026-11-07T08:00:00Z', 1.5, 'failed'),
    ran1('A', '2026-11-07T09:00:00Z', 2, 'landed'),
    ran1('B', '2026-11-07T09:00:00Z', 4),
    ran1('B', '2026-11-07T10:00:00Z'),
    ran1('C', '2026-11-07T10:00:00Z', 0.5, 'closed'),
    ran1('D', '2026-11-07T10:00:00Z'),
    '{"task":"E","workflow":"other","ended_at":"2026-11-07T09:00:00Z","spend":{"usd":9}}',
    JSON.stringify({ workflow: 'engine-task', task: 'F', ended_at: '2026-11-07T09:00:00Z', outcome: 'completed', spend: { usd: 3 } }),
    'torn{"task"',
  ].join('\n')
  const m = ledgerSpendOf(text)
  expect([...m.keys()]).toEqual(['A', 'B', 'C', 'D', 'F'])
  expect(m.get('A')).toMatchObject({ usd: 3.5, outcome: 'landed' })
  expect(m.get('B')?.usd).toBeUndefined()
  expect(m.get('B')).toHaveProperty('outcome', 'landed')
  expect(m.get('C')).toMatchObject({ usd: 0.5, outcome: 'closed' })
  expect(m.get('D')?.usd).toBeUndefined()
  expect(m.get('F')).toMatchObject({ usd: 3, outcome: 'unknown' })
})

test('usdText: cents under $100, whole dollars above; no figure is `—`, never $0; a floor is `≥$x`', () => {
  expect([usdText(1.234), usdText(0), usdText(12.345), usdText(412.6), usdText(undefined), usdText(undefined, 17.4), usdText(2, 1)]).toEqual(['$1.23', '$0.00', '$12.35', '$413', '—', '≥$17.40', '$2.00'])
})

test('landMs reads `DD.MM HH:MM` into the latest year that is not past now; dayOf is its `DD.MM`', () => {
  const now = new Date(2027, 0, 2, 10, 0).getTime()
  expect(landMs('31.12 23:50', now)).toBe(new Date(2026, 11, 31, 23, 50).getTime())
  expect(landMs('02.01 09:00', now)).toBe(new Date(2027, 0, 2, 9, 0).getTime())
  expect(landMs('garbage', now)).toBe(0)
  expect(dayOf(new Date(2027, 0, 2, 9, 0).getTime())).toBe('02.01')
})

test('daySpends: a day sums its landed lines and the failed and closed lines that ended on it, a line once; dayText says what it includes', () => {
  const spends = ledgerSpendOf(
    [
      ran1('L1', '2026-11-07T08:00:00Z', 1),
      ran1('L2', '2026-11-07T08:00:00Z'),
      ran1('X', new Date(2026, 10, 7, 12).toISOString(), 2, 'failed'),
      ran1('Y', new Date(2026, 10, 7, 12).toISOString(), 0.5, 'closed'),
      ran1('Z', new Date(2026, 10, 7, 12).toISOString(), undefined, 'failed'),
      ran1('OLD', new Date(2026, 10, 1, 12).toISOString(), 8, 'failed'),
    ].join('\n'),
  )
  const land = (slice: string, d: string): never => ({ sha: 'a', slice, at: d + ' 10:00', start: '?', difficulty: '', ...(spends.get(slice)?.usd !== undefined ? { usd: spends.get(slice)!.usd } : {}) }) as never
  const days = daySpends([land('L1', '07.11'), land('L2', '07.11'), land('L1', '07.11')], spends)
  expect(days).toEqual({ '07.11': { usd: 3.5, lines: 5, measured: 3, failed: 2, closed: 1 } })
  expect(dayText(days['07.11']!)).toBe('$3.50 incl. 2 failed, 1 closed')
  expect(dayText({ usd: 0, lines: 2, measured: 0, failed: 0, closed: 0 })).toBe('—')
  expect(dayText({ usd: 7.5, lines: 2, measured: 2, failed: 0, closed: 0 })).toBe('$7.50')
})

test('startText: the time, with its date when the run began on another day', () => {
  const at = new Date(2026, 10, 7, 23, 50).getTime()
  expect(startText(at, '08.11 00:20')).toBe('07.11 23:50')
  expect(startText(at, '07.11 23:59')).toBe('23:50')
})

/** A task run's ledger line holding the parent's stretch that ended at `to` and cost `usd`, from the conversation of project directory `project` (default: the queue's repo, `/proj`). */
const parentRow = (to: string, usd: number, project = '-proj') =>
  JSON.stringify({ workflow: 'engine-task', task: 'P', parent_spend: { conversation: 'c', project, from: '2026-11-01T00:00:00Z', to, offset: 1, usd } })

test('ledgerParentOf: the parent\'s recorded stretches; a row with no end, project or cost, a torn one and a row with none are skipped', () => {
  const text = [
    parentRow('2026-11-07T10:00:00Z', 2.5),
    parentRow('2026-11-07T11:00:00Z', 1, '-other'),
    '{"parent_spend":{"to":"nope","project":"-proj","usd":3}}',
    '{"parent_spend":{"to":"2026-11-07T10:00:00Z","project":"-proj"}}',
    '{"parent_spend":{"to":"2026-11-07T10:00:00Z","usd":4}}',
    '{"task":"A","spend":{"usd":9}}',
    'torn{"parent_spend"',
  ].join('\n')
  expect(ledgerParentOf(text).map(p => [p.project, p.usd])).toEqual([['-proj', 2.5], ['-other', 1]])
})

test('projectDirOf: the project directory name Claude Code gives a repo (every character but a letter or digit becomes a dash)', () => {
  expect(projectDirOf('/Users/axg/dev/lab/anyparse')).toBe('-Users-axg-dev-lab-anyparse')
  expect(projectDirOf('/Users/axg/.claude/x')).toBe('-Users-axg--claude-x')
})

test('landedUsd: each landed line once, a line with no spend adds nothing, none measured is no sum', () => {
  const land = (slice: string, usd?: number) => ({ sha: 'x', at: '07.11 10:00', slice, start: '10:00', difficulty: '', ...(usd !== undefined ? { usd } : {}) })
  expect(landedUsd([land('A', 1.5), land('B'), land('C', 2), land('A', 1.5)])).toBe(3.5)
  expect(landedUsd([land('A'), land('B')])).toBeUndefined()
  expect(landedUsd([])).toBeUndefined()
})

test('parentUsd: only the stretches that ended inside the 14 days and belong to the queue repo\'s project count; none recorded is no figure', () => {
  const now = Date.parse('2026-11-10T12:00:00Z')
  const parent = ledgerParentOf([parentRow('2026-11-10T11:00:00Z', 10), parentRow('2026-10-27T13:00:00Z', 5), parentRow('2026-10-20T00:00:00Z', 100), parentRow('2026-11-10T11:00:00Z', 1000, '-another-repo')].join('\n'))
  expect(parentUsd(parent, now, '-proj')).toBe(15)
  expect(parentUsd(parent, now, '-another-repo')).toBe(1000)
  expect(parentUsd(parent, now, '-nobody')).toBeUndefined()
  expect(parentUsd(ledgerParentOf(parentRow('2026-10-20T00:00:00Z', 100)), now, '-proj')).toBeUndefined()
  expect(parentUsd([], now, '-proj')).toBeUndefined()
})

test('doneHeading: count, landed $, parent $ and the parent\'s share of the landed sum', () => {
  expect(doneHeading(434, 1234.4, 310.2)).toBe('✓ Done · 14d (434) · $1234 · parent $310 (25%)')
  expect(doneHeading(434, 1234.4, undefined)).toBe('✓ Done · 14d (434) · $1234')
  // a line with no spend adds nothing: no landed figure at all when none is measured, and no unpriced marker
  expect(doneHeading(3, undefined, undefined)).toBe('✓ Done · 14d (3)')
  // the parent without a landed sum has no share to give
  expect(doneHeading(3, undefined, 12.5)).toBe('✓ Done · 14d (3) · parent $12.50')
  expect(doneHeading(2, 8, 2)).toBe('✓ Done · 14d (2) · $8.00 · parent $2.00 (25%)')
  expect(doneHeading(2, 3, 2)).toBe('✓ Done · 14d (2) · $3.00 · parent $2.00 (67%)')
})

test('the Done heading carries the landed lines\' $ and the parent\'s $ with its share, over the same 14 days', async ($, on) => {
  // L-ONE costs $1.234 (the one measured landed line); the parent spent $0.617 in the window, $50 on a stretch 20 days ago and $900 in another project's conversation
  const ledger = [LEDGER, parentRow('2026-11-07T11:50:00Z', 0.617), parentRow('2026-10-18T11:50:00Z', 50), parentRow('2026-11-07T11:55:00Z', 900, '-elsewhere')].join('\n')
  engine(on, true, { git: GIT, ledger })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /✓ Done · 14d \(3\) · \$1\.23 · parent \$0\.62 \(50%\)$/ })).toBeDefined()
  await ui.unmount()
})

test('a pane narrower than the Done heading cuts it with an ellipsis: it never wraps', async ($, on) => {
  const ledger = [LEDGER, parentRow('2026-11-07T11:50:00Z', 0.617)].join('\n')
  engine(on, true, { git: GIT, ledger })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 30 }, surface: 'terminal' })
  const full = `▾ ${doneHeading(3, 1.234, 0.617)}`
  expect(cells(full)).toBeGreaterThan(30)
  expect(cells(fitCells(full, 30))).toBeLessThanOrEqual(30)
  expect(await ui.find({ type: 'Text', text: fitCells(full, 30) })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: full })).toBeUndefined()
  await ui.unmount()
})

test('the Done heading shows the landed $ and no parent figure while the ledger recorded none', async ($, on) => {
  engine(on, true, { git: GIT, ledger: LEDGER })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /✓ Done · 14d \(3\) · \$1\.23$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /parent/ })).toBeUndefined()
  await ui.unmount()
})

test('Landed is a tree of the last 14 days: today open, older days folded; per row the cost (`—` when not measured), per day its sum, a day folds alone', async ($, on) => {
  engine(on, true, { git: GIT, ledger: LEDGER })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(ran.some(r => r.includes('--since=14 days ago'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Done · 14d \(3\)/ })).toBeDefined()
  // today: two lands, one measured; the older day's sum is there, its rows are not
  expect(await ui.find({ type: 'Text', text: /▾ ▦ 07\.11 \(2\) \$1\.23$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /▸ ▦ 06\.11 \(1\) —$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /▰▰▱▱▱   \$1\.23 \d\d:\d\d-13:49 aaa111 L-ONE/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\?\?\?\?\? {7}— \?    -09:10 bbb222 L-NOLEDGER/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\$0/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /L-MIDNIGHT/ })).toBeUndefined()
  await ui.press({ key: 'fold-lands-06.11' })
  expect(await ui.find({ type: 'Text', text: /▾ ▦ 06\.11/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\?\?\?\?\? {7}— 05\.11 \d\d:\d\d-00:20 ccc333/ })).toBeDefined()
  await ui.press({ key: 'fold-lands-07.11' })
  expect(await ui.find({ type: 'Text', text: /L-ONE/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /L-MIDNIGHT/ })).toBeDefined()
  await ui.unmount()
})

test('a day the person folded while it was today stays folded the next day; one they opened stays open', async ($, on) => {
  engine(on, true, { git: GIT, ledger: LEDGER })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'fold-lands-07.11' })
  await ui.press({ key: 'fold-lands-06.11' })
  expect(await ui.find({ type: 'Text', text: /▸ ▦ 07\.11/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /▾ ▦ 06\.11/ })).toBeDefined()
  // midnight: the pane's `today` is the next day, the folds stay as chosen
  clockShift = 24 * 3600 * 1000
  await ui.press({ key: 'tab-plan' })
  expect(await ui.find({ type: 'Text', text: /▸ ▦ 07\.11/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /L-ONE/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /▾ ▦ 06\.11/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /L-MIDNIGHT/ })).toBeDefined()
  await ui.unmount()
})

test('a row too long inside a folded day does not put the open days on two lines', async ($, on) => {
  const long = 'L-' + 'A-VERY-LONG-IDENTIFIER-'.repeat(4)
  engine(on, true, { git: [GIT, `ddd444\t06.11 08:00\t${long}`].join('\n'), ledger: LEDGER })
  const all = await paneTexts($, 60)
  // 06.11 is folded: its long row is not drawn and does not size the section
  expect(all.some(t => t.includes(long.slice(0, 12)))).toBe(false)
  expect(all.some(t => /aaa111.*L-ONE/.test(t))).toBe(true)
  // opened, the long row is drawn and the section takes the two-line form
  const open = await paneTexts($, 60, ['fold-lands-06.11'])
  expect(open.some(t => /aaa111.*L-ONE/.test(t))).toBe(false)
})

test('a driver\'s end notification drawn more than 2 days after its land still says landed: the land is looked up from the agent\'s own time, not the clock', async ($, on) => {
  engine(on, true, { git: 'aaa111\t07.11 09:00\tENG-X', ledger: '' })
  // the agent is a driver because its workflow declares a `driver:` block, which the pane reads from the dashboard
  workflowsReply = JSON.stringify({ batch: { name: 'batch', driver: { model: 'haiku', effort: 'medium' }, states: {} } })
  sessionText = LINKED
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>{HARNESS_ROW}</Text>
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  // the refresh that sees the linked agent stamps it (the pane's first draw waits for it); 2.5 days later the agent is no
  // longer linked (so it is not stamped again) and the session is still fresh, so the land stays in the snapshot
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /aaa111/ })).toBeDefined()
  await pane.unmount()
  sessionText = SESSION
  sessionTouch = 1000
  clockShift = 2.5 * 24 * 3600 * 1000
  const ui = await $.ui.mount({
    plugin: 'workflow',
    component: 'UserMessage',
    surface: 'terminal',
    props: { origin: { kind: 'task-notification' }, task: { id: 'a6519b13', status: 'completed', durationMs: 120000 }, isExpanded: false },
  })
  const text = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text).join('')
  expect(text).toContain('⚙ [ENG-X] ')
  expect(text).toContain('✓ landed aaa111')
  await ui.unmount()
})

test('ready lines come in the picker\'s order, the priority named', () => {
  const view = queueView('/proj/q.yaml', API_QUEUE as never)
  expect(view.ready.map(l => l.id)).toEqual(['NEXT-2', 'NEXT-1'])
  expect(view.ready[0].priority).toBe('high')
})

// Waiting is in the picker's own visiting order: the engine's `admitOrder` (priority, then file order), not the file's
test('Waiting lists the lines in the picker\'s order: a high line below a low one in the file shows above it', () => {
  const held = (id: string, extra: object) => ({ id, status: 'pending' as const, exclusive: false, paused: false, reason: 'overlaps RUN (exclusive RUN)', ...extra })
  const view = queueView('/q.yaml', {
    batchSize: 1,
    lines: [
      held('W-LOW', { priority: 'low', admitOrder: 2 }),
      held('W-NORMAL', { admitOrder: 1 }),
      held('W-HIGH', { priority: 'high', admitOrder: 0 }),
      held('W-OLD-ENGINE', {}),
    ],
  })
  expect(view.waiting.map(w => w.id)).toEqual(['W-HIGH', 'W-NORMAL', 'W-LOW', 'W-OLD-ENGINE'])
  // an answer with no `admitOrder` at all keeps the file's order
  const plain = queueView('/q.yaml', { batchSize: 1, lines: [held('B', {}), held('A', {})] })
  expect(plain.waiting.map(w => w.id)).toEqual(['B', 'A'])
})

// ENG-QUEUE-RESERVE-SLOTS, ENG-PANE-RUNNING-COUNT-FORMAT: the count reads `<running> / <window>+<reserve>`: every running line left of the slash, what is allowed right of it; a left number above the right's sum is warning-coloured
test('queueView carries reserve_slots; the tab, the band and the Running header draw the count as `3 / 3+1`', () => {
  const run = (id: string) => ({ id, status: 'running' as const, exclusive: false, paused: false })
  const lines = ['A', 'B', 'C', 'D'].map(run)
  const tree = (api: { batchSize: number; reserveSlots?: number; lines: ReturnType<typeof run>[] }, tab: View) => {
    const snapshot = { at: 0, sessions: [], queue: queueView('/q.yaml', api), lands: [], recent: 0, days: {}, error: '' } as unknown as Snapshot
    return paneTree({ snapshot, tab, expanded: '', folded: [], now: 0, columns: 100, rows: 30, poolCounts: { held: 14, budget: 14 }, pool: null })
  }
  const drawn = (api: { batchSize: number; reserveSlots?: number; lines: ReturnType<typeof run>[] }, tab: View) => nodeText(tree(api, tab))
  /** The warning-coloured texts the tree draws. */
  const warned = (api: { batchSize: number; reserveSlots?: number; lines: ReturnType<typeof run>[] }) => elements(tree(api, 'plan')).filter(e => e.el === 'text' && e.props.color === 'warning').map(nodeText).filter(t => / \/ \d/.test(t))
  expect(queueView('/q.yaml', { batchSize: 3, reserveSlots: 1, lines }).reserve).toBe(1)
  expect(queueView('/q.yaml', { batchSize: 3, lines }).reserve).toBeUndefined()
  expect(queueView('/q.yaml', { batchSize: 3, reserveSlots: 0, lines }).reserve).toBeUndefined()
  // 3 run, window 3, reserve 1 free
  const plan = drawn({ batchSize: 3, reserveSlots: 1, lines: lines.slice(0, 3) }, 'plan')
  expect(plan).toContain('Plan 3 / 3+1')
  expect(plan).toContain('▶ Running 3 / 3+1')
  expect(warned({ batchSize: 3, reserveSlots: 1, lines: lines.slice(0, 3) })).toEqual([])
  // the reserve used: 4 run, still within 3+1
  expect(drawn({ batchSize: 3, reserveSlots: 1, lines }, 'plan')).toContain('▶ Running 4 / 3+1')
  expect(warned({ batchSize: 3, reserveSlots: 1, lines })).toEqual([])
  // the window cut to 2 under 4 running lines: 4 above 2+1, the tab label and the Running header turn to the warning colour
  const cut = { batchSize: 2, reserveSlots: 1, lines }
  expect(drawn(cut, 'plan')).toContain('Plan 4 / 2+1')
  expect(drawn(cut, 'plan')).toContain('▶ Running 4 / 2+1')
  expect(warned(cut)).toEqual(expect.arrayContaining(['Plan 4 / 2+1', '▾ ▶ Running 4 / 2+1']))
  // the status band: the count is warning-coloured over the sum, dim within it
  const band = (api: { batchSize: number; reserveSlots?: number; lines: ReturnType<typeof run>[] }) => {
    const snapshot = {
      at: 0,
      sessions: [{ id: 's', parent: '', workflow: 'w', state: 'x', isWorking: true }],
      queue: queueView('/q.yaml', api),
      lands: [],
      recent: 0,
      days: {},
      error: '',
    } as unknown as Snapshot
    const countText = elements(statusBandTree(snapshot)!).filter(e => e.el === 'text' && /^▶ \d+ \/ \d+(\+\d+)?$/.test(nodeText(e)))
    return countText.map(e => ({ text: nodeText(e), props: (e as PaneEl & { el: 'text' }).props }))
  }
  expect(band(cut)).toEqual([{ text: '▶ 4 / 2+1', props: { color: 'warning' } }])
  expect(band({ batchSize: 3, reserveSlots: 1, lines: lines.slice(0, 3) })).toEqual([{ text: '▶ 3 / 3+1', props: { dimColor: true } }])
  // reserve off: the right side is the window alone
  const off = drawn({ batchSize: 3, lines: lines.slice(0, 3) }, 'plan')
  expect(off).toContain('Plan 3 / 3')
  expect(off).not.toMatch(/\d\+\d/)
  expect(warned({ batchSize: 3, lines })).toEqual(expect.arrayContaining(['Plan 4 / 3']))
})

test('the Waiting tab draws the top row first: the high line, though it sits below a low one in the file', async ($, on) => {
  engine(on, true)
  const rows = [heldRow('W-LOW', { priority: 'low', admitOrder: 1 }), heldRow('W-HIGH', { priority: 'high', admitOrder: 0 })]
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(rows as never[]))
  try {
    const all = await paneTexts($, 100, ['tab-waiting'])
    const order = all.map(t => /W-(LOW|HIGH)/.exec(t)?.[0]).filter(Boolean)
    expect(order).toEqual(['W-HIGH', 'W-LOW'])
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
})

// the engine's /api/queue answer for one running exclusive line and pending lines of its repo: `unblockOrder` is the picker's own
// pass with the running lines done; a line kept out by something else (`after:` a pending line) has none
const unblockQueue = (pending: { id: string; unblockOrder?: number; priority?: string; wait?: string; reason?: string }[]) => {
  const base = API_QUEUE.lines.find(l => l.id === 'NEXT-1')!
  const mk = (id: string, status: string, extra: object = {}) => ({ ...base, id, status, priority: undefined, pickOrder: undefined, ...extra })
  return {
    ...API_QUEUE,
    lines: [mk('EXCL-RUN', 'running', { exclusive: true, reason: undefined }), ...pending.map(p => mk(p.id, 'pending', { reason: 'overlaps EXCL-RUN (exclusive EXCL-RUN)', ...p }))],
  }
}

test('nothing admittable: Next lists what the running lines unblock, in the picker\'s order; a line still blocked after them is not listed', () => {
  const view = queueView('/proj/q.yaml', unblockQueue([
    { id: 'P-2', unblockOrder: 1 },
    { id: 'P-AFTER' },
    { id: 'P-1', unblockOrder: 0, priority: 'high' },
  ]) as never)
  expect(view.ready).toEqual([])
  expect(view.unblocked.map(l => l.id)).toEqual(['P-1', 'P-2'])
  expect(view.unblocked[0].priority).toBe('high')
  expect(queueView('/proj/q.yaml', API_QUEUE as never).unblocked).toEqual([])
})

test('Next: with a running exclusive line the pane lists the two lines it unblocks and not the one that waits for a pending line', async ($, on) => {
  engine(on, true)
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(unblockQueue([{ id: 'P-1', unblockOrder: 0 }, { id: 'P-2', unblockOrder: 1 }, { id: 'P-AFTER' }]).lines as never[]))
  try {
    const all = (await paneTexts($, 100, [])).join('\n')
    expect(all).toContain('Next (2)')
    expect(all).not.toContain('nothing ready')
    expect(all).toContain('P-1')
    expect(all).toContain('P-2')
    // P-AFTER shows in Waiting only (a tab the pane has not opened)
    expect(all).not.toContain('P-AFTER')
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
})

test('Next: an unblocked row carries the picker\'s wait as a dim tail, cut before the id; a ready row carries none', async ($, on) => {
  engine(on, true)
  const view = queueView('/proj/q.yaml', unblockQueue([
    { id: 'P-1', unblockOrder: 0, wait: 'waits: EXCL-RUN (overlap)' },
    { id: 'P-2', unblockOrder: 1, wait: 'after: EXCL-RUN (running)' },
  ]) as never)
  expect(view.unblocked.map(l => l.wait)).toEqual(['waits: EXCL-RUN (overlap)', 'after: EXCL-RUN (running)'])
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(unblockQueue([
    { id: 'P-1', unblockOrder: 0, wait: 'waits: EXCL-RUN (overlap)' },
    { id: 'P-2', unblockOrder: 1, wait: 'after: EXCL-RUN (running)' },
  ]).lines as never[]))
  try {
    const wide = (await paneTexts($, 100, [])).join('\n')
    expect(wide).toContain('waits: EXCL-RUN (overlap)')
    expect(wide).toContain('after: EXCL-RUN (running)')
    // a narrow pane cuts the tail with an ellipsis and keeps the id whole
    const narrow = await paneTexts($, 24, [])
    expect(narrow.some(t => /P-1/.test(t))).toBe(true)
    expect(narrow.join('\n')).not.toContain('waits: EXCL-RUN (overlap)')
    expect(narrow.some(t => /waits: .*…/.test(t))).toBe(true)
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
  // an admissible line (the default queue's ready rows) has no tail
  expect(queueView('/proj/q.yaml', API_QUEUE as never).ready.every(l => l.wait === undefined)).toBe(true)
})

test('Next: nothing pending keeps `nothing ready`', async ($, on) => {
  engine(on, true)
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(unblockQueue([]).lines as never[]))
  try {
    const all = (await paneTexts($, 100, [])).join('\n')
    expect(all).toContain('Next (0)')
    expect(all).toContain('nothing ready')
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
})

test('failed lines come newest first, undated last, each with its reason', () => {
  const view = queueView('/proj/q.yaml', API_QUEUE as never, NOW)
  expect(view.failedLines.map(l => l.id)).toEqual(['FAIL-LONG', 'FAIL-NEW', 'FAIL-OLD', 'FAIL-BARE'])
  expect(view.failedLines.slice(1)).toEqual([
    { id: 'FAIL-NEW', difficulty: '', date: '2026-11-07', reason: 'closed as a split', recent: true },
    { id: 'FAIL-OLD', difficulty: '4', date: '2026-11-06', reason: 'gate red: the suite', recent: false },
    { id: 'FAIL-BARE', difficulty: '', date: '', reason: '', recent: false },
  ])
})

test('a line that ended today shows; one that ended 3 days ago and one with no `ended` are older; the header count is of the recent ones', () => {
  const at = (ended?: string) => ({ id: 'X' + (ended ?? 'NONE'), status: 'failed' as const, exclusive: false, paused: false, ...(ended ? { ended } : {}) })
  const now = new Date(2026, 10, 9, 12).getTime()
  const view = queueView('/q.yaml', { batchSize: 1, lines: [at('2026-11-09'), at('2026-11-06'), at()] }, now)
  expect(view.failedLines.map(l => [l.id, l.recent])).toEqual([['X2026-11-09', true], ['X2026-11-06', false], ['XNONE', false]])
  expect(view.failed).toBe(1)
  // the edge: two days ago is still recent
  expect(queueView('/q.yaml', { batchSize: 1, lines: [at('2026-11-07')] }, now).failedLines[0].recent).toBe(true)
})

test('Failed is folded by default, shows its count, and unfolds on a click with bar, id, date and reason per row', async ($, on) => {
  engine(on, true)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  // wide enough for the longest reason: the one-line form
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 200 }, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /▸ ✗ Failed \(2\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /FAIL-NEW/ })).toBeUndefined()
  await ui.press({ key: 'fold-failed' })
  expect(await ui.find({ type: 'Text', text: /▾ ✗ Failed \(2\)/ })).toBeDefined()
  // the two older lines sit under one row until it is pressed
  expect(await ui.find({ type: 'Text', text: /▸ \+2 older/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /FAIL-OLD|FAIL-BARE/ })).toBeUndefined()
  await ui.press({ key: 'fold-failed-older' })
  expect(await ui.find({ type: 'Text', text: /▾ \+2 older/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /▰▰▱▱▱ ※ — FAIL-OLD 06\.11 gate red: the suite/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\?\?\?\?\? ◆ — FAIL-NEW 07\.11 closed as a split/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\?\?\?\?\? ◆ — FAIL-BARE date unknown no note/ })).toBeDefined()
  const order = (await ui.findAll({ type: 'Text', text: /FAIL-/ })).map(t => /FAIL-\w+/.exec(t.text)?.[0])
  expect(order).toEqual(['FAIL-LONG', 'FAIL-NEW', 'FAIL-OLD', 'FAIL-BARE'])
  await ui.press({ key: 'fold-failed' })
  expect(await ui.find({ type: 'Text', text: /FAIL-NEW/ })).toBeUndefined()
  await ui.unmount()
})

const DROPPED_LINE = { id: 'DROP-ONE', afterIds: [], status: 'dropped', kind: 'feature', mark: '◆', exclusive: false, paused: false, notes: 1, lastNoteDate: '2026-11-07', lastNote: 'premise refuted', ended: '2026-11-07', text: 'dropped' }

test('a dropped line is its own list: not a failed line, not counted as failed or done, and the key is absent with none', () => {
  const view = queueView('/proj/q.yaml', { ...API_QUEUE, lines: [...API_QUEUE.lines, DROPPED_LINE] } as never, NOW)
  expect(view.droppedLines).toEqual([{ id: 'DROP-ONE', difficulty: '', date: '2026-11-07', reason: 'premise refuted', recent: true }])
  expect(view.failedLines.map(l => l.id)).not.toContain('DROP-ONE')
  expect(view.failed).toBe(queueView('/proj/q.yaml', API_QUEUE as never, NOW).failed)
  expect(view.done).toBe(queueView('/proj/q.yaml', API_QUEUE as never, NOW).done)
  expect('droppedLines' in queueView('/proj/q.yaml', API_QUEUE as never, NOW)).toBe(false)
})

test('Dropped is a folded section of its own with the line, its day and its reason, and the Failed header does not count it', async ($, on) => {
  engine(on, true)
  API_QUEUE.lines.push(DROPPED_LINE as never)
  try {
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 200 }, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /▸ ⊘ Dropped \(1\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /▸ ✗ Failed \(2\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /DROP-ONE/ })).toBeUndefined()
    await ui.press({ key: 'fold-dropped' })
    expect(await ui.find({ type: 'Text', text: /▾ ⊘ Dropped \(1\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /DROP-ONE 07\.11 premise refuted/ })).toBeDefined()
    await ui.unmount()
  } finally {
    API_QUEUE.lines.pop()
  }
})

/** A task's ledger row with the parent's own spend of that stretch beside the agents' (`parent_spend`). */
const withParent = (row: string, usd: number) => JSON.stringify({ ...JSON.parse(row), parent_spend: { conversation: 'c1', project: '-proj', from: '2026-11-07T08:00:00Z', to: '2026-11-07T09:00:00Z', usd } })

test('ledgerTotalsOf sums every run of a line: the agents\' usd and the parent\'s, a row with neither adding 0 and marking its line unmeasured, a row with no task skipped', () => {
  const text = [
    ran1('F-1', noon(5), 1.5, 'failed'),
    withParent(ran1('F-1', noon(6), 2, 'failed'), 0.25),
    ran1('F-2', noon(6), undefined, 'failed'),
    '{"workflow":"x","spend":{"usd":99}}',
    'not json',
  ].join('\n')
  expect([...ledgerTotalsOf(text)]).toEqual([['F-1', { usd: 3.5, parentUsd: 0.25 }], ['F-2', { usd: 0, parentUsd: 0, isUnmeasured: true }]])
})

test('ledgerTotalsOf: a row nested under a same-task row adds only its parent spend (the parent row\'s spend already covers it); a row under another task\'s row counts whole', () => {
  const row = (task: string, session: string, parent: string | null, usd: number, parentUsd?: number) =>
    JSON.stringify({ workflow: 'x', task, session_id: session, parent_session_id: parent, spend: { usd }, ...(parentUsd !== undefined ? { parent_spend: { usd: parentUsd } } : {}) })
  const text = [row('F-1', 'pipe', null, 5, 0.5), row('F-1', 'recon', 'pipe', 2, 0.25), row('F-2', 'other', 'pipe', 1)].join('\n')
  expect([...ledgerTotalsOf(text)]).toEqual([['F-1', { usd: 5, parentUsd: 0.75 }], ['F-2', { usd: 1, parentUsd: 0 }]])
})

test('failedSpend sums the counted lines and counts the ones the ledger has no row of; the heading says both, the parent only when it spent', () => {
  const line = (id: string) => ({ id, difficulty: '', date: '', reason: '', recent: true })
  const totals = new Map([['F-1', { usd: 3.5, parentUsd: 0.25 }], ['F-2', { usd: 0, parentUsd: 0 }]])
  const sp = failedSpend([line('F-1'), line('F-2'), line('F-3')], totals)
  expect(sp).toEqual({ usd: 3.5, parentUsd: 0.25, missing: 1 })
  expect(failedSpend([line('F-1'), line('F-2')], new Map([['F-1', { usd: 3.5, parentUsd: 0 }], ['F-2', { usd: 2, parentUsd: 1, isUnmeasured: true as const }]]))).toEqual({ usd: 3.5, parentUsd: 0, missing: 0, unmeasured: 1 })
  expect(failedHeading(3, sp)).toBe('✗ Failed (3) · $3.50 (parent $0.25) · 1 not in the ledger')
  expect(failedHeading(2, { usd: 41.2, parentUsd: 0, missing: 0 })).toBe('✗ Failed (2) · $41.20')
  expect(failedHeading(2, { usd: 0, parentUsd: 0, missing: 2 })).toBe('✗ Failed (2) · no ledger rows')
  expect(failedHeading(0, { usd: 0, parentUsd: 0, missing: 0 })).toBe('✗ Failed (0)')
  expect(failedHeading(2, undefined)).toBe('✗ Failed (2)')
  expect(failedHeading(3, { usd: 3.5, parentUsd: 0, missing: 0, unmeasured: 1 })).toBe('✗ Failed (3) · $3.50 · 1 unmeasured')
  expect(failedHeading(1, { usd: 0, parentUsd: 0, missing: 0, unmeasured: 1 })).toBe('✗ Failed (1) · 1 unmeasured')
})

test('the Failed header carries the summed spend of the lines it counts over every run of each, the parent beside it, and how many the ledger lacks', async ($, on) => {
  const ledger = [ran1('FAIL-LONG', noon(6), 2, 'failed'), withParent(ran1('FAIL-LONG', noon(7), 7.5, 'failed'), 1.25), ran1('FAIL-OLD', noon(7), 100, 'failed')].join('\n')
  engine(on, true, { git: '', ledger })
  const all = await paneTexts($, 200)
  // the recent lines are FAIL-LONG and FAIL-NEW (no row); FAIL-OLD is older and not summed
  expect(all.some(t => t.includes('✗ Failed (2) · $9.50 (parent $1.25) · 1 not in the ledger'))).toBe(true)
})

/** A ledger run ended at noon, local time, of the given `DD` of November 2026. */
const noon = (d: number) => new Date(2026, 10, d, 12).toISOString()
const DAY_GIT = ['aaa111\t07.11 13:49\tL-ONE', 'bbb222\t07.11 09:10\tL-TWO', 'ccc333\t07.11 08:00\tL-THREE'].join('\n')
const DAY_LEDGER = [
  ran1('L-ONE', noon(7), 1.5),
  ran1('L-TWO', noon(7), 2.25),
  ran1('L-THREE', noon(7)),
  ran1('FAIL-OLD', noon(7), 3, 'failed'),
  ran1('FAIL-LONG', noon(7), 7.5, 'failed'),
  ran1('CLOSED-1', noon(7), 0.5, 'closed'),
].join('\n')

test('a day header sums its landed lines and the failed and closed lines that ended that day, and says so', async ($, on) => {
  engine(on, true, { git: DAY_GIT, ledger: DAY_LEDGER })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 200 }, surface: 'terminal' })
  // 1.5 + 2.25 landed, 3 + 7.5 failed, 0.5 closed; L-THREE has no spend: 5 of 6 lines measured
  expect((await ui.find({ type: 'Text', text: /▦ 07\.11/ }))?.text).toBe('  ▾ ▦ 07.11 (3 done) $14.75 incl. 2 failed, 1 closed')
  // each landed row its own line cost; the unmeasured one `—`
  expect(await ui.find({ type: 'Text', text: /\$1\.50 \d\d:\d\d-13:49 aaa111 L-ONE|\$1\.50 \?    -13:49 aaa111 L-ONE/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: / {4}— .*ccc333 L-THREE/ })).toBeDefined()
  await ui.unmount()
})

test('a day whose every line is measured states its sum alone; a day with none says `—`, never $0', () => {
  const days = daySpends(
    [{ sha: 'a', slice: 'A', at: '07.11 10:00', start: '?', difficulty: '', usd: 2 }, { sha: 'b', slice: 'B', at: '06.11 10:00', start: '?', difficulty: '' }],
    new Map(),
  )
  expect(dayText(days['07.11']!)).toBe('$2.00')
  expect(dayText(days['06.11']!)).toBe('—')
})

test('Failed: each row carries the line\'s cost in front of its id, `—` when the ledger has none', async ($, on) => {
  engine(on, true, { git: '', ledger: DAY_LEDGER })
  const all = await paneTexts($, 200, ['fold-failed', 'fold-failed-older'])
  expect(all.some(t => /▰▰▱▱▱ ※ \$3\.00 FAIL-OLD 06\.11 gate red: the suite/.test(t))).toBe(true)
  expect(all.some(t => /\$7\.50 FAIL-LONG/.test(t))).toBe(true)
  expect(all.some(t => /\?\?\?\?\? ◆ {5}— FAIL-NEW 07\.11/.test(t))).toBe(true)
  expect(all.some(t => t.includes('$0'))).toBe(false)
})

/** A run whose spend left an agent out: its `usd` is the measured sum, marked partial. */
const partial = (line: string) => {
  const j = JSON.parse(line) as { spend: object }
  return JSON.stringify({ ...j, spend: { ...j.spend, usd_partial: true, unmeasured: ['PENDING'] } })
}

test('a run with a partial spend draws its measured sum as a lower bound, never `—` and never a whole; sums leave it out', async ($, on) => {
  const ledger = [ran1('L-ONE', noon(7), 1.5), partial(ran1('L-TWO', noon(7), 17.4)), ran1('L-THREE', noon(7)), partial(ran1('FAIL-LONG', noon(7), 7.5, 'failed'))].join('\n')
  engine(on, true, { git: DAY_GIT, ledger })
  const all = await paneTexts($, 200, ['fold-failed', 'fold-failed-older'])
  expect(all.some(t => /≥\$17\.40 .*bbb222 L-TWO/.test(t))).toBe(true)
  expect(all.some(t => /≥\$7\.50 FAIL-LONG/.test(t))).toBe(true)
  // the whole row and the unmeasured one keep their figures
  expect(all.some(t => /\$1\.50 .*aaa111 L-ONE/.test(t))).toBe(true)
  expect(all.some(t => / {4}— .*ccc333 L-THREE/.test(t))).toBe(true)
  // the partial line is no part of the day sum: it is a bound, not a cost
  expect(all.some(t => /▦ 07\.11 \(3 done\) \$1\.50/.test(t))).toBe(true)
})

test('ledgerSpendOf, ledgerLandedOf and ledgerTotalsOf: a partial run gives the floor, a run with no spend at all none', () => {
  const text = [partial(ran1('A', '2026-11-07T08:00:00Z', 2)), ran1('A', '2026-11-07T09:00:00Z', 3), ran1('B', '2026-11-07T08:00:00Z'), partial(ran1('B', '2026-11-07T09:00:00Z', 4))].join('\n')
  expect(ledgerSpendOf(text).get('A')).toEqual({ usdFloor: 5, endedAt: Date.parse('2026-11-07T09:00:00Z'), outcome: 'landed' })
  expect(ledgerSpendOf(text).get('B')).not.toHaveProperty('usdFloor')
  expect(ledgerLandedOf(partial(ran1('A', '2026-11-07T09:00:00Z', 6))).get('A')).toMatchObject({ usdFloor: 6 })
  expect(ledgerLandedOf(partial(ran1('A', '2026-11-07T09:00:00Z', 6))).get('A')).not.toHaveProperty('usd')
  expect(ledgerTotalsOf(text).get('A')).toEqual({ usd: 5, parentUsd: 0, isUnmeasured: true, isPartial: true })
  expect(ledgerTotalsOf(text).get('B')).toEqual({ usd: 4, parentUsd: 0, isUnmeasured: true })
})

test('a narrow pane keeps the cost and cuts the id: Landed and Failed rows on two lines, none past the width', async ($, on) => {
  const LONG = 'L-AN-IDENTIFIER-THAT-IS-VERY-LONG'
  engine(on, true, { git: [`ddd444\t07.11 13:49\t${LONG}`, DAY_GIT].join('\n'), ledger: [DAY_LEDGER, ran1(LONG, noon(7), 12.5)].join('\n') })
  const all = await paneTexts($, 30, ['fold-failed', 'fold-failed-older'])
  const land = all.find(t => t.includes('$12.50')) ?? ''
  // the first line is cut (times, sha) before the cost is
  expect(land).toMatch(/\$12\.50 .*…$/)
  expect(all.some(t => t.includes('L-AN-IDENT') && t.includes('…'))).toBe(true)
  const fail = all.find(t => t.includes('$7.50') && !t.includes('Failed')) ?? ''
  expect(fail).toContain('…')
  expect(fail).toMatch(/FAIL-/)
  for (const t of [land, fail, ...all.filter(t => /L-AN-|FAIL-|▦/.test(t))]) expect(cells(t)).toBeLessThanOrEqual(30)
})

test('the band counts the lands of the last 24 hours, the tree holds 14 days', async ($, on) => {
  engine(on, true, { git: ['aaa111\t07.11 09:00\tL-ONE', 'bbb222\t04.11 09:00\tL-OLD'].join('\n'), ledger: '' })
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /· ✓ 1$/ })).toBeDefined()
  await band.unmount()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Done · 14d \(2\)/ })).toBeDefined()
  await ui.unmount()
})

/** The reason a Waiting root of these tests is kept out by: a running line's hold, not a pending blocker, so the line is never hung. */
const HELD = 'overlaps RUN-1 (exclusive RUN-1)'
/** A pending line of the fixture's queue kept out by `HELD` (the fixture's own WAIT-1 waits for NEXT-1, a Next row, so it hangs there). */
const heldRow = (id: string, extra: object = {}) => ({ ...API_QUEUE.lines.find(l => l.id === 'WAIT-1')!, id, afterIds: [], after: undefined, reason: HELD, wait: HELD, ...extra })
/** Every Text of a pane mounted `columns` wide after the given presses. */
async function paneTexts($: any, columns: number, presses: string[] = []): Promise<string[]> {
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: columns }, surface: 'terminal' })
  for (const key of presses) await ui.press({ key })
  const all = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
  await ui.unmount()
  return all
}

test('Failed: all rows fit one line each; one reason too long puts EVERY row on two lines, the reason indented and cut with an ellipsis, a width change flips the form', async ($, on) => {
  engine(on, true)
  const wide = await paneTexts($, 200, ['fold-failed', 'fold-failed-older'])
  expect(wide.some(t => /FAIL-OLD 06\.11 gate red: the suite/.test(t))).toBe(true)
  const narrow = await paneTexts($, 50) // the fold persists: the section is still open
  // FAIL-LONG's reason does not fit 50 cells, so FAIL-OLD, which would, is on two lines as well
  expect(narrow.some(t => /FAIL-OLD 06\.11/.test(t) && !t.includes('gate red'))).toBe(true)
  const second = narrow.filter(t => /^ {5,}\S/.test(t) && /gate red|closed as a split|no note|a reason that/.test(t))
  expect(second).toHaveLength(4)
  expect(second.find(t => t.includes('a reason that'))).toMatch(/…$/)
  for (const t of narrow.filter(t => /FAIL-|reason that|gate red|closed as|no note/.test(t))) expect(cells(t)).toBeLessThanOrEqual(50)
})

test('Next: every row on one line while they fit; one row too long for the pane puts EVERY row on two lines, the id indented', async ($, on) => {
  engine(on, true)
  const long = { ...API_QUEUE.lines.find(l => l.id === 'NEXT-1')!, id: 'NEXT-WITH-A-LONG-ID' }
  API_QUEUE.lines.push(long as never)
  API_QUEUE.batchSize = 3
  try {
    const wide = await paneTexts($, 100)
    expect(wide.some(t => /▰▱▱▱▱ ⚑ NEXT-2 ↑/.test(t))).toBe(true)
    expect(wide.some(t => /NEXT-1/.test(t) && !/^ {5,}\S/.test(t))).toBe(true)
    // `  ▰▰▱▱▱ ◆ NEXT-1  ` is 18 cells and fits 20; the long row (31 cells) does not: the short rows go to two lines too
    const narrow = await paneTexts($, 20)
    expect(narrow.some(t => /NEXT-[12]/.test(t) && !/^ {5,}\S/.test(t))).toBe(false)
    expect(narrow.filter(t => /^ {5,}NEXT-/.test(t))).toHaveLength(3)
    expect(narrow.some(t => /^ {5,}NEXT-2 ↑$/.test(t))).toBe(true)
  } finally {
    API_QUEUE.batchSize = 2
    API_QUEUE.lines.pop()
  }
})

test('priority glyphs: urgent red, high orange, low grey (theme keys), normal and none no glyph; the text form is gone', () => {
  expect(prioGlyph('urgent')).toEqual({ glyph: '⇈', color: 'error' })
  expect(prioGlyph('high')).toEqual({ glyph: '↑', color: 'claude' })
  expect(prioGlyph('low')).toEqual({ glyph: '↓', color: 'inactive' })
  expect(prioGlyph('normal')).toBeUndefined()
  expect(prioGlyph(undefined)).toBeUndefined()
  expect(prioGlyph('constructor')).toBeUndefined()
})

test('Next: the priority glyph follows the id after ONE space, never padded to a column; no row prints [priority]', async ($, on) => {
  engine(on, true)
  const wide = await paneTexts($, 100)
  expect(wide.some(t => /\[(urgent|high|low|normal)\]/.test(t))).toBe(false)
  expect(wide.some(t => /◆ NEXT-1 {1,2}$/.test(t))).toBe(true)
  expect(wide.some(t => /⚑ NEXT-2 ↑/.test(t))).toBe(true)
  expect(wide.some(t => /[↑⇈↓] NEXT-/.test(t))).toBe(false)
})

test('Waiting: the one-line form while every reason fits; otherwise EVERY row on two lines, the reason indented and cut with an ellipsis', async ($, on) => {
  engine(on, true)
  API_QUEUE.lines.push(heldRow('WAIT-X') as never)
  try {
    const wide = await paneTexts($, 100, ['tab-waiting'])
    expect(wide.some(t => /▰▰▰▱▱ ◆ WAIT-X overlaps RUN-1 \(exclusive RUN-1\)/.test(t))).toBe(true)
    const narrow = await paneTexts($, 30, ['tab-waiting'])
    expect(narrow.some(t => t.includes('WAIT-X') && !t.includes('overlaps'))).toBe(true)
    expect(narrow.some(t => /^ {3,}\S/.test(t) && t.includes('overlaps'))).toBe(true)
    const tight = await paneTexts($, 14, ['tab-waiting'])
    expect(tight.find(t => t.includes('overl'))).toMatch(/…$/)
  } finally {
    API_QUEUE.lines.pop()
  }
})

test('Waiting: the height cap counts lines, so a two-line list shows half as many rows and says how many more', async ($, on) => {
  engine(on, true)
  const extra = Array.from({ length: 30 }, (_, i) => heldRow(`W-${String(i).padStart(2, '0')}`))
  API_QUEUE.lines.push(...(extra as never[]))
  try {
    const wide = await paneTexts($, 100, ['tab-waiting'])
    expect(wide.filter(t => /^.*W-\d\d overlaps /.test(t))).toHaveLength(24)
    expect(wide.some(t => /^▸ \+6 more$/.test(t))).toBe(true)
    const narrow = await paneTexts($, 30)
    // 30 waiting rows at 24 lines of room: 12 rows of two lines, not 24
    expect(narrow.filter(t => /^ {3,}overlaps /.test(t))).toHaveLength(12)
    expect(narrow.some(t => /^▸ \+18 more$/.test(t))).toBe(true)
  } finally {
    API_QUEUE.lines.splice(-30)
  }
})

test('Waiting: a high line shows its glyph after the id, a normal line none', async ($, on) => {
  engine(on, true)
  API_QUEUE.lines.push(heldRow('WAIT-HI', { priority: 'high' }) as never, heldRow('WAIT-NO', { priority: 'normal' }) as never)
  try {
    const wide = await paneTexts($, 100, ['tab-waiting'])
    expect(wide.some(t => /◆ WAIT-HI ↑/.test(t))).toBe(true)
    expect(wide.some(t => /WAIT-NO +overlaps/.test(t) && !/[↑⇈↓]/.test(t))).toBe(true)
  } finally {
    API_QUEUE.lines.splice(-2)
  }
})

// ENG-PANE-WAITING-TREE: Next holds the first `window` groups; every other pending line is in Waiting once, drawn as a tree by the same rule
const KEPT = 'overlaps RUN (exclusive RUN)'
/** A queue of window 2 with ready lines R1..R6 (R6 past Next's five), a high and a low line kept out by a running line, lines hung under R1 and R6, and a parked one. */
const windowQueue = (extra: object[] = []) => ({
  batchSize: 2,
  lines: [
    ...treeQueue([
      { id: 'R1', ready: true, admit: 0 },
      { id: 'R2', ready: true, admit: 1 },
      { id: 'R3', ready: true, admit: 3 },
      { id: 'R4', ready: true, admit: 4 },
      { id: 'R5', ready: true, admit: 5 },
      { id: 'R6', ready: true, admit: 7 },
      { id: 'KID1', after: ['R1'], admit: 2 },
      { id: 'HIGH', reason: KEPT, admit: 6 },
      { id: 'LOW', reason: KEPT, admit: 8 },
      { id: 'KID6', after: ['R6'], admit: 9 },
      { id: 'PARK', reason: 'parked', admit: 10 },
      ...extra.map(e => e as never),
    ]).map(l => (l.id === 'PARK' ? { ...l, paused: true } : l.id === 'HIGH' ? { ...l, priority: 'high' } : l.id === 'LOW' ? { ...l, priority: 'low' } : l)),
  ] as never,
})
const idsOf = <T extends { id: string }>(gs: { entries: ({ line: T } | { fold: number })[]; ids: string[] }[]) => gs.flatMap(g => g.ids)

test('planLayout: Next holds min(five, groups) top rows with what hangs under them, whatever the window is; the rest of the ready lines wait', () => {
  const view = queueView('/q.yaml', windowQueue())
  // six ready groups and a window of 2: the window does not cut Next, the five do
  expect(planLayout(view).next.map(g => g.entries[0] && 'line' in g.entries[0] && g.entries[0].line.id)).toEqual(['R1', 'R2', 'R3', 'R4', 'R5'])
  expect(idsOf(planLayout(view).next)).toEqual(['R1', 'KID1', 'R2', 'R3', 'R4', 'R5'])
  expect(planLayout({ ...view, window: 1 }).next.map(g => g.ids)).toEqual([['R1', 'KID1'], ['R2'], ['R3'], ['R4'], ['R5']])
  expect(planLayout({ ...view, window: 9 }).next).toHaveLength(5)
})

test('ENG-PANE-NEXT-FIVE: batch_size 1 with 8 ready lines: Next holds five, Waiting the other three, the counts add up to the pending lines', () => {
  const api = {
    batchSize: 1,
    lines: treeQueue(Array.from({ length: 8 }, (_, i) => ({ id: `P${i + 1}`, ready: true as const, admit: i }))) as never,
  }
  const view = queueView('/q.yaml', api)
  const layout = planLayout(view)
  expect(view.window).toBe(1)
  expect(idsOf(layout.next)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5'])
  expect(idsOf(layout.waiting)).toEqual(['P6', 'P7', 'P8'])
  expect(layout.nextCount).toBe(5)
  expect(layout.waitingCount).toBe(3)
  expect(layout.nextCount + layout.waitingCount).toBe(view.pending)
  // fewer than five pending: all of them are in Next
  expect(idsOf(planLayout(queueView('/q.yaml', { batchSize: 1, lines: (api.lines as never[]).slice(0, 2) as never })).next)).toEqual(['P1', 'P2'])
})

test('ENG-PANE-NEXT-FIVE: an answered wait is a pick at the head of Next (by priority, then the longest wait) and takes one of the five; an unanswered one is not in Next', () => {
  const wait = (id: string, since: string, extra: object = {}) => ({ ...TREE_BASE, id, status: 'awaiting', humanWait: { since, session: `s-${id}`, state: 'ask', question: 'q', show: [], ...extra }, admitOrder: undefined, reason: undefined })
  const api = {
    batchSize: 1,
    lines: [
      wait('OLD', '2026-12-01T10:00:00Z', { answered: 'a', route: 'ok' }),
      wait('NEW', '2026-12-01T12:00:00Z', { answered: 'a', route: 'ok' }),
      { ...wait('URG', '2026-12-01T13:00:00Z', { answered: 'a', route: 'ok' }), priority: 'urgent' },
      wait('OPEN', '2026-12-01T09:00:00Z'),
      ...treeQueue(Array.from({ length: 4 }, (_, i) => ({ id: `P${i + 1}`, ready: true as const, admit: i }))),
    ] as never,
  }
  const view = queueView('/q.yaml', api)
  expect(view.awaiting.map(a => [a.id, a.answered !== undefined])).toEqual([['OPEN', false], ['OLD', true], ['NEW', true], ['URG', true]])
  const layout = planLayout(view)
  expect(idsOf(layout.next)).toEqual(['URG', 'OLD', 'NEW', 'P1', 'P2'])
  expect(idsOf(layout.waiting)).toEqual(['P3', 'P4'])
  const first = layout.next[0]!.entries[0]!
  expect('line' in first && first.line.wait).toBe('answered ok, resumes first')
})

test('Next fills the picks after a resume and a ready line, keeping children with their blocker', () => {
  const view = queueView('/q.yaml', {
    batchSize: 2,
    lines: [
      ...treeQueue([{ id: 'RUN', status: 'running' }, { id: 'READY', ready: true }]),
      { ...TREE_BASE, id: 'RESUME', status: 'awaiting', humanWait: { since: '2026-12-01T10:00:00Z', session: 'resume', answered: 'a', route: 'ok' } },
      ...treeQueue(['U1', 'U2', 'U3', 'U4'].map(id => ({ id, reason: 'after: RUN (running)', wait: 'after: RUN (running)' })))
        .map((l, i) => ({ ...l, unblockOrder: i })),
      ...treeQueue([{ id: 'NEXT-KID', after: ['U3'] }, { id: 'WAIT-KID', after: ['U4'] }]),
    ] as never,
  })
  const layout = planLayout(view)
  expect(idsOf(layout.next)).toEqual(['RESUME', 'READY', 'U1', 'U2', 'U3', 'NEXT-KID'])
  expect(idsOf(layout.waiting)).toEqual(['U4', 'WAIT-KID'])
  expect(layout.nextPending + layout.waitingCount).toBe(view.pending)
})

test('planLayout: a ready line past the five Next holds is a Waiting root with reason `ready`, placed by the picker\'s order after a blocked higher line; what hangs under it hangs in Waiting', () => {
  const layout = planLayout(queueView('/q.yaml', windowQueue()))
  const roots = layout.waiting.map(g => g.entries[0] && 'line' in g.entries[0] ? [g.entries[0].line.id, g.entries[0].line.why] : [])
  // HIGH (admit 6) is above R6 (admit 7), though R6 is ready and HIGH is not; LOW (admit 8) is below it
  expect(roots).toEqual([['HIGH', KEPT], ['R6', 'ready'], ['LOW', KEPT]])
  expect(layout.waiting[1]!.entries.map(e => ('line' in e ? `${e.depth}:${e.line.id}` : `${e.depth}:+${e.fold}`))).toEqual(['1:R6', '2:KID6'])
  expect(layout.waitingCount).toBe(4)
})

test('planLayout: no id in both tabs, and Next + Waiting is every pending line that is not parked, in both Next modes (ready present / only unblocked)', () => {
  const check = (api: ReturnType<typeof windowQueue>) => {
    const view = queueView('/q.yaml', api)
    const layout = planLayout(view)
    const next = idsOf(layout.next)
    const waiting = idsOf(layout.waiting)
    expect(next.filter(id => waiting.includes(id))).toEqual([])
    expect(new Set(waiting).size).toBe(waiting.length)
    expect(layout.nextCount + layout.waitingCount).toBe(view.pending)
    expect(layout.nextCount).toBe(next.length)
    expect(layout.waitingCount).toBe(waiting.length)
    return { view, layout }
  }
  const ready = check(windowQueue())
  expect(ready.view.ready).not.toEqual([])
  // nothing ready, a line running: Next lists what the running line unblocks (Next takes all three, a window of 2 or not), a line hangs under U1, one waits for two
  const unblocked = check({
    batchSize: 2,
    lines: [
      ...treeQueue([{ id: 'RUN', status: 'running' }]),
      ...treeQueue([
        { id: 'U1', reason: 'after: RUN (running)', admit: 0 },
        { id: 'U2', reason: 'after: RUN (running)', admit: 1 },
        { id: 'U3', reason: 'after: RUN (running)', admit: 2 },
        { id: 'UKID', after: ['U1'], admit: 3 },
        { id: 'BOTH', after: ['U1', 'U2'], admit: 4 },
        { id: 'PARK', reason: 'parked', admit: 5 },
      ]).map((l, i) => ({ ...l, ...(i < 3 ? { unblockOrder: i } : {}), ...(l.id === 'PARK' ? { paused: true } : {}) })),
    ] as never,
  })
  expect(unblocked.view.ready).toEqual([])
  expect(idsOf(unblocked.layout.next)).toEqual(['U1', 'UKID', 'U2', 'U3'])
  expect(idsOf(unblocked.layout.waiting)).toEqual(['BOTH'])
})

test('planLayout: a chain A <- B <- C of waiting lines nests in Waiting; a line with two blockers is a root; a cycle of a hand-made snapshot is still drawn once', () => {
  const api = {
    batchSize: 2,
    lines: treeQueue([
      { id: 'A', reason: KEPT, admit: 0 },
      { id: 'B', after: ['A'], admit: 1 },
      { id: 'C', after: ['B'], admit: 2 },
      { id: 'D', reason: KEPT, admit: 3 },
      { id: 'TWO', after: ['C', 'D'], admit: 4 },
    ]) as never,
  }
  const layout = planLayout(queueView('/q.yaml', api))
  const shape = layout.waiting.map(g => g.entries.map(e => ('line' in e ? `${e.depth}:${e.line.id}` : `${e.depth}:+${e.fold}`)))
  expect(shape).toEqual([['1:A', '2:B', '3:C'], ['1:D'], ['1:TWO']])
  expect(layout.waitingCount).toBe(5)
  const view = queueView('/q.yaml', { batchSize: 2, lines: treeQueue([{ id: 'X', after: ['Y'] }, { id: 'Y', after: ['X'] }]) as never })
  expect(planLayout(view).waiting.map(g => g.ids)).toEqual([['X', 'Y']])
})

test('Waiting draws a tree: a root with its reason, the lines hung under it with `└ ` and no reason of their own, the count holding every line', async ($, on) => {
  engine(on, true)
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(windowQueue().lines as never[]))
  try {
    const all = await paneTexts($, 100, ['tab-waiting'])
    expect(all).toContain('Waiting 4')
    // the section's own rows: a root with its reason (HIGH keeps its place above the ready R6), KID6 hung under R6 with `└ ` and no reason
    expect(all.filter(t => /^ {2}(└ )?▰/.test(t)).map(t => t.replace(/\s+$/, ''))).toEqual([
      '  ▰▰▱▱▱ ◆ HIGH ↑ overlaps RUN (exclusive RUN)',
      '  ▰▰▱▱▱ ◆ R6 ready',
      '  └ ▰▰▱▱▱ ◆ KID6',
      '  ▰▰▱▱▱ ◆ LOW ↓ overlaps RUN (exclusive RUN)',
    ])
    // the lines Next shows are not here: they are on the Plan tab
    expect(all.filter(t => /R[1-5]|KID1/.test(t))).toEqual([])
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
})

test('foldFlipped: a key joins the fold list when it was absent and leaves it when present', () => {
  expect(foldFlipped([], 'next-more')).toEqual(['next-more'])
  expect(foldFlipped(['failed', 'next-more'], 'next-more')).toEqual(['failed'])
})

// Next as a tree by `after:`: a line kept out only by one pending line hangs under it when that line is a Next row
const TREE_BASE = API_QUEUE.lines.find(l => l.id === 'NEXT-1')!
/** A queue of ready roots and pending lines the picker keeps out by `after:` (the picker's reason worded as it words it), in the picker's order. */
const treeQueue = (lines: { id: string; ready?: true; after?: string[]; reason?: string; status?: string; wait?: string; admit?: number }[]) =>
  lines.map((l, i) => ({
    ...TREE_BASE,
    id: l.id,
    status: l.status ?? 'pending',
    priority: undefined,
    pickOrder: l.ready ? i : undefined,
    admitOrder: l.admit ?? i,
    reason: l.ready ? 'ready' : (l.reason ?? `after: ${(l.after ?? []).map(a => `${a} (pending)`).join(', ')}`),
    ...(l.after ? { after: l.after.join(', '), afterIds: l.after } : {}),
    ...(l.wait ? { wait: l.wait } : {}),
  }))
/** The Next section's rows (its Text lines, the header first) of a pane drawn from `lines`. */
const nextSection = async ($: any, on: any, lines: object[], columns = 100) => {
  engine(on, true)
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(lines as never[]))
  try {
    const all = await paneTexts($, columns, [])
    const from = all.findIndex(t => /⏭ Next/.test(t))
    const rest = all.slice(from)
    const to = rest.findIndex((t, i) => i > 0 && /^[▾▸] /.test(t))
    // the header, then the section's own rows (their bar, kind and id pieces are Texts of their own, with no lead)
    return (to < 0 ? rest : rest.slice(0, to)).filter((t, i) => i === 0 || /^ {2}/.test(t))
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
}

test('ENG-PANE-NEXT-ADMISSIBLE-FIRST: Next lists the lines the picker admits, in its order, even behind blocked ones in the file; five in Next, the rest in Waiting', async ($, on) => {
  const lines = treeQueue([
    { id: 'RUN', status: 'running' },
    ...Array.from({ length: 3 }, (_, i) => ({ id: `BLK-${i + 1}`, after: ['RUN'], reason: 'after: RUN (running)', wait: 'after: RUN (running)' })),
    ...Array.from({ length: 7 }, (_, i) => ({ id: `FREE-${i + 1}`, ready: true as const })),
  ])
  const next = [
    ...lines.filter(l => l.id.startsWith('BLK')).map(l => ({ id: l.id, wait: 'after RUN (running)' })),
    ...lines.filter(l => l.id.startsWith('FREE')).map(l => ({ id: l.id })),
  ]
  const view = queueView('/q.yaml', { batchSize: 1, next, lines: lines as never })
  const layout = planLayout(view)
  expect(idsOf(layout.next)).toEqual(['FREE-1', 'FREE-2', 'FREE-3', 'FREE-4', 'FREE-5'])
  expect(idsOf(layout.waiting)).toEqual(['BLK-1', 'BLK-2', 'BLK-3', 'FREE-6', 'FREE-7'])
  expect(layout.nextCount + layout.waitingCount).toBe(view.pending)
  engine(on, true)
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(lines as never[]))
  Object.assign(API_QUEUE, { next })
  try {
    const all = await paneTexts($, 100, [])
    expect(all.some(t => /Next \(5\)/.test(t))).toBe(true)
    expect(all.filter(t => /FREE-\d/.test(t)).length).toBe(5)
    expect(all.some(t => /\+2 more/.test(t))).toBe(false)
    expect(all.some(t => /BLK-/.test(t))).toBe(false)
  } finally {
    delete (API_QUEUE as { next?: unknown }).next
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
})

test('179 admissible lines render five in Next without folding the other 174 there', async ($, on) => {
  const lines = treeQueue(Array.from({ length: 179 }, (_, i) => ({ id: `ITEM-${i + 1}`, ready: true as const })))
  const next = lines.map(l => ({ id: l.id }))
  Object.assign(API_QUEUE, { next })
  try {
    const rows = await nextSection($, on, lines)
    expect(rows[0]).toMatch(/Next \(5\)/)
    expect(rows.some(t => /\+174 more/.test(t))).toBe(false)
  } finally {
    delete (API_QUEUE as { next?: unknown }).next
  }
})

test('queueView.blocked: a pending line whose picker reason is exactly `after: <id> (pending)`; two blockers, a parked line, a running blocker and a ready line are not', () => {
  const view = queueView('/q.yaml', {
    batchSize: 2,
    lines: treeQueue([
      { id: 'A', ready: true },
      { id: 'B', after: ['A'] },
      { id: 'TWO', after: ['A', 'B'] },
      { id: 'IND', after: ['A', 'NOT-B'] },
      { id: 'NOT-B' },
      { id: 'RUN', status: 'running' },
      { id: 'ON-RUN', reason: 'after: RUN (running)' },
      { id: 'PARKED', after: ['A'] },
    ]).map(l => (l.id === 'PARKED' ? { ...l, paused: true } : l)) as never,
  })
  // TWO waits on A and B, but B already waits on A: its one real blocker is B (ENG-PANE-TREE-TRANSITIVE-AFTER); IND has two independent blockers
  expect(view.blocked?.map(l => [l.id, l.blocker])).toEqual([['B', 'A'], ['TWO', 'B']])
})

test('ENG-PANE-TREE-TRANSITIVE-AFTER: a blocker implied through a chain of `after:` is dropped, however long the chain; a root with an implied blocker shows the reduced set', () => {
  const api = {
    batchSize: 2,
    lines: treeQueue([
      { id: 'A', ready: true },
      { id: 'B', after: ['A'] },
      { id: 'C', after: ['B'] },
      // A is implied through B and C: the one real blocker is C
      { id: 'D', after: ['A', 'C'] },
      // two independent blockers (R2 is not behind R1): a root, its reason as the picker words it
      { id: 'R1', ready: true },
      { id: 'R2', ready: true },
      { id: 'IND', after: ['R1', 'R2'] },
      // one implied (A through B), one independent (R1): a root showing the reduced set
      { id: 'MIX', after: ['A', 'B', 'R1'] },
    ]) as never,
  }
  const view = queueView('/q.yaml', api)
  expect(view.blocked?.map(l => [l.id, l.blocker])).toEqual([['B', 'A'], ['C', 'B'], ['D', 'C']])
  expect(view.waiting.find(w => w.id === 'IND')?.why).toBe('after: R1 (pending), R2 (pending)')
  expect(view.waiting.find(w => w.id === 'MIX')?.why).toBe('after: B (pending), R1 (pending) (+1 implied)')
  const layout = planLayout(view)
  expect(layout.nextCount + layout.waitingCount).toBe(view.pending)
})

test('nextGroups: a single-blocker line hangs under its blocker, a chain nests to three levels and folds its tail to `… +N`, the picker\'s order kept among siblings', () => {
  const view = queueView('/q.yaml', {
    batchSize: 2,
    lines: treeQueue([
      { id: 'R1', ready: true },
      { id: 'R2', ready: true },
      // K2 is first in the file, K1 has the higher priority: the picker's order (`admitOrder`) puts K1 first
      { id: 'K2', after: ['R1'], admit: 9 },
      { id: 'K1', after: ['R1'], admit: 8 },
      { id: 'G', after: ['K2'] },
      { id: 'GG', after: ['G'] },
      { id: 'GGG', after: ['GG'] },
      { id: 'STRAY', after: ['NOT-IN-NEXT'] },
    ]) as never,
  })
  const groups = nextGroups(view.ready, view.blocked ?? [])
  const shape = (g: (typeof groups)[number]) => g.entries.map(e => ('fold' in e ? `${e.depth}:+${e.fold}` : `${e.depth}:${e.line.id}`))
  expect(groups.map(shape)).toEqual([['1:R1', '2:K1', '2:K2', '3:G', '4:+2'], ['1:R2']])
  // the count is every line: the four rows drawn, the two folded, the second root
  expect(groups.map(g => g.lines)).toEqual([6, 1])
})

test('Next draws a single-blocker pair as a tree: the dependent under its blocker with `└ `, the count holding both lines', async ($, on) => {
  const rows = await nextSection($, on, treeQueue([{ id: 'ROOT-1', ready: true }, { id: 'KID-1', after: ['ROOT-1'] }, { id: 'ROOT-2', ready: true }]))
  expect(rows[0]).toMatch(/⏭ Next \(3\)/)
  expect(rows.slice(1).map(t => t.replace(/\s+$/, ''))).toEqual(['  ▰▰▱▱▱ ◆ ROOT-1', '  └ ▰▰▱▱▱ ◆ KID-1', '  ▰▰▱▱▱ ◆ ROOT-2'])
})

test('Next: a 4-deep chain draws three levels and folds the rest to `… +1`', async ($, on) => {
  const rows = await nextSection($, on, treeQueue([
    { id: 'C-1', ready: true },
    { id: 'C-2', after: ['C-1'] },
    { id: 'C-3', after: ['C-2'] },
    { id: 'C-4', after: ['C-3'] },
  ]))
  expect(rows[0]).toMatch(/Next \(4\)/)
  expect(rows.slice(1).map(t => t.replace(/\s+$/, ''))).toEqual(['  ▰▰▱▱▱ ◆ C-1', '  └ ▰▰▱▱▱ ◆ C-2', '    └ ▰▰▱▱▱ ◆ C-3', '      └ … +1'])
})

test('ENG-PANE-NEXT-FIVE: the pane draws an answered wait as the first Next row with its tail, and counts it', async ($, on) => {
  const answered = { ...TREE_BASE, id: 'ANS-1', status: 'awaiting', pickOrder: undefined, admitOrder: undefined, reason: undefined, humanWait: { since: '2026-12-01T10:00:00Z', session: 's-ans', state: 'ask', question: 'q?', show: [], answered: 'a', route: 'ok' } }
  const rows = await nextSection($, on, [answered, ...treeQueue([{ id: 'R-1', ready: true }, { id: 'R-2', ready: true }])])
  expect(rows[0]).toMatch(/⏭ Next \(3\)/)
  expect(rows.slice(1).map(t => t.replace(/\s+$/, ''))).toEqual(['  ▰▰▱▱▱ ◆ ANS-1   answered ok, resumes first', '  ▰▰▱▱▱ ◆ R-1 ', '  ▰▰▱▱▱ ◆ R-2 '].map(t => t.replace(/\s+$/, '')))
})

test('Next: a line with two blockers is not hung: it stays out of Next, in Waiting', async ($, on) => {
  const two = await nextSection($, on, treeQueue([{ id: 'R-1', ready: true }, { id: 'R-2', ready: true }, { id: 'BOTH', after: ['R-1', 'R-2'] }]))
  expect(two[0]).toMatch(/Next \(2\)/)
  expect(two.join('\n')).not.toContain('BOTH')
})

test('Next: a line whose blocker runs stays a flat top row with its tail, and a line after a Next row hangs under it', async ($, on) => {
  // nothing admittable, one line running: the lines it unblocks are the top rows; one that `after:` the running line is flat with its tail, and a line after it stays top-level
  const rows = await nextSection($, on, [
    ...treeQueue([{ id: 'RUNNING', status: 'running' }]),
    ...treeQueue([{ id: 'U-1', reason: 'overlaps RUNNING (exclusive RUNNING)', wait: 'waits: RUNNING (overlap)' }, { id: 'U-2', reason: 'after: RUNNING (running)', wait: 'after: RUNNING (running)' }, { id: 'U-3', after: ['U-1'] }]).map((l, i) => ({ ...l, ...(i < 2 ? { unblockOrder: i } : {}) })),
  ])
  expect(rows.slice(1).map(t => t.replace(/\s+$/, ''))).toEqual(['  ▰▰▱▱▱ ◆ U-1   waits: RUNNING (overlap)', '  └ ▰▰▱▱▱ ◆ U-3', '  ▰▰▱▱▱ ◆ U-2   after: RUNNING (running)'])
  expect(rows[0]).toMatch(/Next \(3\)/)
})

test('Next: the `+N more` row says how many of the hidden lines can start: a line hung under a hidden row waits on it', async ($, on) => {
  engine(on, true)
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  // five top rows (Next's five); the last holds nine lines hung under it
  const roots = Array.from({ length: 5 }, (_, i) => ({ id: `R-0${i}`, ready: true as const }))
  API_QUEUE.lines.push(...(treeQueue([...roots, ...Array.from({ length: 9 }, (_, i) => ({ id: `H-0${i}`, after: ['R-04'] }))]) as never[]))
  try {
    const all = await paneTexts($, 100, [])
    // 14 lines, 4 rows drawn (R-00..R-03, the fifth group would pass the cap of ten rows): the hidden ten are R-04 and its nine, of which one can start
    expect(all.some(t => /^ {2}▸ \+10 more lines, 1 can start \(dependencies done\), in the picker's order$/.test(t))).toBe(true)
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
})

/** `n` more ready lines after the fixture's two, in the order the picker gives them (the fixture's own take 0 and 1), and nine lines hung under the last: with the fixture's two, Next's five picks, 5 + 9 lines. */
const readyExtra = (n: number, priority?: string) => [
  ...Array.from({ length: n }, (_, i) => ({
    ...API_QUEUE.lines.find(l => l.id === 'NEXT-1')!,
    id: `R-${String(i).padStart(2, '0')}`,
    pickOrder: 2 + i,
    ...(priority && i === n - 1 ? { priority } : {}),
  })),
  ...treeQueue(Array.from({ length: 9 }, (_, i) => ({ id: `H-${String(i).padStart(2, '0')}`, after: [`R-${String(n - 1).padStart(2, '0')}`] }))),
]

test('Next: the `+N more` row is a fold row, closed by default; pressed, it lists every folded line in the picker\'s order with the same row form, and pressed again it closes', async ($, on) => {
  engine(on, true)
  const extra = readyExtra(3, 'urgent')
  API_QUEUE.lines.push(...(extra as never[]))
  try {
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const rows = async () => (await ui.findAll({ type: 'Text', text: /[RH]-\d\d/ })).map((t: any) => /[RH]-\d\d/.exec(t.text)![0])
    // five picks and WAIT-1 hung under NEXT-1 make 15 lines, 5 shown: the last pick and its nine are folded, behind one closed row
    expect(await ui.find({ type: 'Text', text: /^ {2}▸ \+10 more lines, 1 can start \(dependencies done\), in the picker's order$/ })).toBeDefined()
    expect(await rows()).toEqual(['R-00', 'R-01'])
    await ui.press({ key: 'fold-next-more' })
    expect(await ui.find({ type: 'Text', text: /^ {2}▾ \+10 more lines, 1 can start/ })).toBeDefined()
    // the pick and its nine hung lines, in the picker's order, the pick with its glyph one space after the id
    expect(await rows()).toEqual(['R-00', 'R-01', 'R-02', ...Array.from({ length: 9 }, (_, i) => `H-0${i}`)])
    expect(await ui.find({ type: 'Text', text: /^ {2}▰▰▱▱▱ ◆ R-02 ⇈$/ })).toBeDefined()
    await ui.press({ key: 'fold-next-more' })
    expect(await rows()).toEqual(['R-00', 'R-01'])
    expect(await ui.find({ type: 'Text', text: /▸ \+10 more lines/ })).toBeDefined()
    await ui.unmount()
  } finally {
    API_QUEUE.lines.splice(-12)
  }
})

test('the `+N more` fold survives a refresh and a reopened pane', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  API_QUEUE.lines.push(...(readyExtra(3) as never[]))
  try {
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    await clock.settle()
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'fold-next-more' })
    expect(await ui.find({ type: 'Text', text: /H-08/ })).toBeDefined()
    await clock.advance(15000)
    expect(await ui.find({ type: 'Text', text: /H-08/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /▾ \+10 more lines/ })).toBeDefined()
    await ui.unmount()
    const again = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await again.find({ type: 'Text', text: /H-08/ })).toBeDefined()
    await again.unmount()
  } finally {
    API_QUEUE.lines.splice(-12)
  }
})

test('Waiting: the `+N more` row folds out the same way, every waiting line in the same row form, one mechanism with Next\'s', async ($, on) => {
  engine(on, true)
  const extra = Array.from({ length: 30 }, (_, i) => heldRow(`W-${String(i).padStart(2, '0')}`))
  API_QUEUE.lines.push(...(extra as never[]))
  try {
    const open = await paneTexts($, 100, ['tab-waiting', 'fold-waiting-more'])
    expect(open.filter(t => /^.*W-\d\d overlaps /.test(t))).toHaveLength(30)
    expect(open.some(t => /^▾ \+6 more$/.test(t))).toBe(true)
    // pressed again: capped, as before
    const closed = await paneTexts($, 100, ['fold-waiting-more'])
    expect(closed.filter(t => /^.*W-\d\d overlaps /.test(t))).toHaveLength(24)
    expect(closed.some(t => /^▸ \+6 more$/.test(t))).toBe(true)
  } finally {
    API_QUEUE.lines.splice(-30)
  }
})

// Parked pending lines are counted separately and drawn on the Waiting tab
/** windowQueue's PARK line with a park note, the way the picker's `⏸` mark writes one. */
const parkedQueue = () => {
  const api = windowQueue()
  return { ...api, lines: (api.lines as { id: string }[]).map(l => (l.id === 'PARK' ? { ...l, lastNote: '⏸ waits for the owner call' } : l)) as never }
}

test('ENG-PANE-PENDING-BREAKDOWN: queueView.parked holds the parked pending lines with their note; Next and Waiting add up to `pending`, in both Next modes', () => {
  const view = queueView('/q.yaml', parkedQueue())
  expect(view.parked).toEqual([{ id: 'PARK', why: 'waits for the owner call', difficulty: expect.any(String), priority: '' }])
  const layout = planLayout(view)
  expect(layout.nextPending + layout.waitingCount).toBe(view.pending)
  // nothing running, nothing ready: Next lists what a running line unblocks; the answered wait Next resumes is no pending line
  const wait = { ...TREE_BASE, id: 'ANS', status: 'awaiting', humanWait: { since: '2026-12-01T10:00:00Z', session: 's-ANS', state: 'ask', question: 'q', show: [], answered: 'a', route: 'ok' }, admitOrder: undefined, reason: undefined }
  const mixed = queueView('/q.yaml', { ...parkedQueue(), lines: [wait, ...(parkedQueue().lines as never[])] as never })
  const mixedLayout = planLayout(mixed)
  expect(mixedLayout.nextCount).toBe(mixedLayout.nextPending + 1)
  expect(mixedLayout.nextPending + mixedLayout.waitingCount).toBe(mixed.pending)
  // no parked lines
  const none = queueView('/q.yaml', { batchSize: 1, lines: treeQueue([{ id: 'P1', ready: true }]) as never })
  expect(none.parked).toEqual([])
})

test('ENG-PANE-PENDING-BREAKDOWN: the Plan header counts parked separately; the Waiting tab ends in a folded `Parked N` group whose rows carry the reason', async ($, on) => {
  engine(on, true)
  const saved = API_QUEUE.lines.splice(0, API_QUEUE.lines.length)
  API_QUEUE.lines.push(...(parkedQueue().lines as never[]))
  try {
    const plan = await paneTexts($, 100, [])
    expect(plan.some(t => /pending 10 · parked 1 · done/.test(t))).toBe(true)
    // folded: the group row only
    const closed = await paneTexts($, 100, ['tab-waiting'])
    expect(closed.some(t => /^▸ Parked 1$/.test(t))).toBe(true)
    expect(closed.some(t => /waits for the owner call/.test(t))).toBe(false)
    // opened: the parked line and its reason are drawn
    const open = await paneTexts($, 100, ['tab-waiting', 'fold-parked'])
    expect(open.some(t => /^▾ Parked 1$/.test(t))).toBe(true)
    expect(open.some(t => /◆ PARK waits for the owner call$/.test(t))).toBe(true)
  } finally {
    API_QUEUE.lines.splice(0, API_QUEUE.lines.length, ...saved)
  }
})

test('Sessions: a tree row too long for the pane puts EVERY row on two lines, the state indented under the workflow', async ($, on) => {
  engine(on, true)
  const wide = await paneTexts($, 100, ['tab-sessions'])
  expect(wide.some(t => t === 'dispatch')).toBe(true) // one line: bare strings in the button, the state its own Text
  expect(wide.some(t => t.includes('@ dispatch'))).toBe(false)
  const narrow = await paneTexts($, 12, ['tab-sessions'])
  const row = narrow.find(t => t.includes('\n')) ?? ''
  // `⚙ batch` on the first line, `    @ di… 5m` indented under it, the state cut, each line within the pane
  expect(row.split('\n')).toHaveLength(2)
  expect(row.split('\n')[0]).toMatch(/^.*⚙ batch$/)
  expect(row.split('\n')[1]).toMatch(/^ {4,}@ di…/)
  for (const line of row.split('\n')) expect(cells(line)).toBeLessThanOrEqual(12)
})

const poolFetches = () => fetched.filter(u => u.endsWith('/api/pool')).length

test('the Pool tab reads /api/pool only while the pane is open on it: never on the other tabs, never while the pane is closed', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  // the pane is closed: a refresh, and several, call the queue but never the pool
  await clock.advance(15000)
  expect(fetched.some(u => u.includes('/api/queue?file='))).toBe(true)
  expect(poolFetches()).toBe(0)
  // open on the Plan tab: still none, on every refresh
  await $.command.run({ command: 'wf-plan', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await clock.advance(45000)
  expect(poolFetches()).toBe(0)
  await ui.press({ key: 'tab-sessions' })
  await ui.press({ key: 'tab-waiting' })
  await clock.advance(30000)
  expect(poolFetches()).toBe(0)
  // the Pool tab reads at once, then once per refresh
  await ui.press({ key: 'tab-pool' })
  expect(poolFetches()).toBe(1)
  await clock.advance(15000)
  expect(poolFetches()).toBe(2)
  // back to another tab: the reads stop
  await ui.press({ key: 'tab-plan' })
  await clock.advance(45000)
  expect(poolFetches()).toBe(2)
  // on the Pool tab with the pane closed: none
  await ui.press({ key: 'tab-pool' })
  expect(poolFetches()).toBe(3)
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.advance(60000)
  expect(poolFetches()).toBe(3)
  // a pane opened on the Pool tab reads the pool with its first refresh
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(poolFetches()).toBe(4)
  await ui.unmount()
})

const countsFetches = () => fetched.filter(u => u.endsWith('/api/pool?counts=1')).length

test('the Pool tab label reads `Pool <held>/<budget>` from the cheap counts read of every refresh with the pane open, on any tab, and the full read stays for the open tab', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // the pane is closed: the label is not drawn, so nothing reads the counts
  await clock.advance(15000)
  expect(countsFetches()).toBe(0)
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(countsFetches()).toBeGreaterThan(0)
  expect((await ui.find({ key: 'tab-pool' }))?.text ?? '').toBe('Pool 6/12')
  const before = countsFetches()
  countsReply = { status: 200, text: JSON.stringify({ budget: 12, held: 9 }) }
  await clock.advance(15000)
  expect(countsFetches()).toBe(before + 1)
  expect(poolFetches()).toBe(0)
  expect((await ui.find({ key: 'tab-pool' }))?.text ?? '').toBe('Pool 9/12')
  // on the Pool tab the full read is the one that refreshes the label: no counts call beside it
  await ui.press({ key: 'tab-pool' })
  const open = countsFetches()
  await clock.advance(15000)
  expect(poolFetches()).toBeGreaterThan(0)
  expect(countsFetches()).toBe(open)
  expect((await ui.find({ key: 'tab-pool' }))?.text ?? '').toBe('Pool 6/12')
  // an engine that does not answer the counts leaves the label bare
  await ui.press({ key: 'tab-plan' })
  countsReply = undefined
  await clock.advance(15000)
  expect((await ui.find({ key: 'tab-pool' }))?.text ?? '').toBe('Pool')
  await ui.unmount()
})

test('the Pool tab: budget, load, locks, the STARVED note, leases and waiters in two lines each, flags beside the age', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 70 }, surface: 'terminal' })
  await ui.press({ key: 'tab-pool' })
  const texts = async (re: RegExp) => (await ui.findAll({ type: 'Text', text: re })).map(t => t.text)
  expect((await texts(/^budget 12/))[0]).toBe('budget 12 · held 6 · load 9.09')
  expect((await texts(/^external/))[0]).toBe('external 0.0 · threshold 2 · − / + set the budget machine-wide')
  expect(await texts(/^locks:/)).toEqual(['locks: land'])
  expect(await texts(/nothing was granted/)).toHaveLength(1)
  expect((await texts(/Leases/))[0]).toContain('Leases (2)')
  expect((await texts(/Waiting \(1\)/))[0]).toContain('in admission order')
  // a lease: what it holds, how long, the OVERRUN flag; then whose and for what
  expect((await texts(/4 threads \(asked 2-4\)/))[0]).toContain('prio 0 · 3m10s')
  expect((await texts(/^\s*OVERRUN ~9$/))).toHaveLength(1)
  // an idle reservation shows beside it: held 2, running well below
  expect((await texts(/^\s*UNDERUSE ~0$/))).toHaveLength(1)
  expect(await texts(/proj · 94fe30d6 · post-land 0002ab99/)).toHaveLength(1)
  // the step shows, the label's second line does not
  expect(await texts(/proj · af2cce95 · slice-worker\/sync_gate_run · tree=\$\(pwd -P\)$/)).toHaveLength(1)
  expect(await texts(/second line/)).toEqual([])
  // only the lease whose label key has history shows its time left, after its age
  // (cut to the width with an ellipsis before its flags)
  expect((await texts(/~44m/)).map(t => t.includes('prio 0 normal · 1m08s · ~44m'))).toEqual([true])
  // a waiter: its place, STARVED, a label cut to the pane width with an ellipsis
  expect((await texts(/1\. 4 threads/))[0]).toContain('prio 1 high · 16m40s')
  expect(await texts(/^\s*STARVED$/)).toHaveLength(1)
  const who = (await texts(/bf8d7d5f/))[0] ?? ''
  expect(who.endsWith('…')).toBe(true)
  expect(cells(who)).toBeLessThanOrEqual(70)
  await ui.unmount()
})

const WF_RUN = '/engine/scripts/wf-run'
const budgetRuns = () => ran.map(r => JSON.parse(r) as { argv: string[] }).filter(r => r.argv[0] === WF_RUN).map(r => r.argv.slice(1))

test('ENG-PANE-POOL-BUDGET-BUTTONS: the budget row of the Pool tab carries `−` / `+` by key, and the help line says the budget is machine-wide', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 70 }, surface: 'terminal' })
  await ui.press({ key: 'tab-pool' })
  expect(await ui.find({ key: 'budget-dec' })).toBeDefined()
  expect(await ui.find({ key: 'budget-inc' })).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^external/ }))?.text).toContain('machine-wide')
  // no budget button off the Pool tab
  await ui.press({ key: 'tab-plan' })
  expect(await ui.find({ key: 'budget-inc' })).toBeUndefined()
  await ui.unmount()
})

test('ENG-PANE-POOL-BUDGET-BUTTONS: a budget press runs wf-run --budget-by ±1, shows the new budget at once, and toasts one short line', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 70 }, surface: 'terminal' })
  await ui.press({ key: 'tab-pool' })
  wfRun = argv => ({ exitCode: 0, stdout: argv[2] === '1' ? 'budget 12 → 13\n' : 'budget 13 → 12\n', stderr: '' })
  await ui.press({ key: 'budget-inc' })
  expect((await ui.find({ type: 'Text', text: /^budget / }))?.text).toBe('budget 13 · held 6 · load 9.09')
  expect((await ui.find({ key: 'tab-pool' }))?.text ?? '').toBe('Pool 6/13')
  await ui.press({ key: 'budget-dec' })
  expect((await ui.find({ type: 'Text', text: /^budget / }))?.text).toBe('budget 12 · held 6 · load 9.09')
  expect(budgetRuns()).toEqual([['--budget-by', '1'], ['--budget-by', '-1']])
  expect(toasts).toEqual(['budget 12 → 13', 'budget 13 → 12'])
  await ui.unmount()
})

test('ENG-PANE-POOL-BUDGET-BUTTONS: a refused budget press toasts one line within the width and leaves the row as it was', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.advance(1)
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 70 }, surface: 'terminal' })
  await ui.press({ key: 'tab-pool' })
  wfRun = () => ({ exitCode: 1, stdout: '', stderr: `wf-run: ${'refused '.repeat(30)}\nsecond line\n` })
  await ui.press({ key: 'budget-dec' })
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).not.toContain('\n')
  expect(toasts[0]!.length).toBeLessThanOrEqual(32)
  expect(toasts[0]).toMatch(/^not changed: wf-run: refused/)
  expect((await ui.find({ type: 'Text', text: /^budget / }))?.text).toBe('budget 12 · held 6 · load 9.09')
  await ui.unmount()
})

test('at a narrow pane no line reaches past the width and both flags survive the cut', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.advance(1)
  // a lease holding more (locks beside its threads), as describeHeld prints it
  const pool = structuredClone(API_POOL)
  pool.leases[0]!.request = '4 threads (asked 2-4) + lock land + lock port:3000'
  poolReply = { status: 200, text: JSON.stringify(pool) }
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 40 }, surface: 'terminal' })
  await ui.press({ key: 'tab-pool' })
  const all = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  for (const t of all.filter(t => !/^(Plan|Sessions|Waiting|Pool|updated)\b/.test(t))) expect(cells(t)).toBeLessThanOrEqual(40)
  const lease = all.find(t => t.includes('(asked 2-4)')) ?? ''
  expect(lease.endsWith(' OVERRUN ~9')).toBe(true)
  expect(lease).toContain('…')
  expect(all.find(t => t.includes('(asked 1-2)'))?.endsWith(' UNDERUSE ~0')).toBe(true)
  expect(all.find(t => t.includes('1. 4 threads'))?.endsWith(' STARVED')).toBe(true)
  await ui.unmount()
})

test('a queue error replaces the last view and shows the server message', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  queueReply = { status: 500, text: JSON.stringify({ error: 'Cannot read session broken' }) }
  await clock.advance(15000)
  expect(await ui.find({ type: 'Text', text: /queue: Cannot read session broken/ })).toBeDefined()
  expect(await ui.find({ key: 'tab-pool' })).toBeUndefined()
  queueReply = { status: 502, text: '<html>gateway failed</html>' }
  await clock.advance(15000)
  expect(await ui.find({ type: 'Text', text: /queue: engine answered 502/ })).toBeDefined()
  await ui.unmount()
})

test('with the dashboard down the queue fails too: no tab row, the queue line, and no pool read even with the Pool tab chosen', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-pool' })
  expect(poolFetches()).toBe(1)
  queueDown = true
  await clock.advance(15000)
  expect(poolFetches()).toBe(1)
  expect(await ui.find({ key: 'tab-pool' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^queue: / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Pool: / })).toBeUndefined()
  await ui.unmount()
})

test('a pane that cannot be seated leaves the pool unread: paneOpen is reset, later refreshes make no pool call', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'tab-pool' })
  const before = poolFetches()
  openFails = true
  // the opening refresh reads the pool (the pane is meant to be open), then ui.open throws
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(poolFetches()).toBe(before + 1)
  await clock.advance(60000)
  expect(poolFetches()).toBe(before + 1)
  await ui.unmount()
})

test('an engine that does not answer shows one dim line on the Pool tab, as an answer that is not the pool does', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  poolReply = undefined
  await ui.press({ key: 'tab-pool' })
  expect((await ui.find({ type: 'Text', text: /^Pool: / }))?.text).toBe('Pool: the dashboard at http://127.0.0.1:3100 is not answering.')
  expect(await ui.find({ type: 'Text', text: /Leases/ })).toBeUndefined()
  poolReply = { status: 404, text: '{}' }
  await clock.advance(15000)
  expect((await ui.find({ type: 'Text', text: /^Pool: / }))?.text).toContain('answered 404')
  poolReply = { status: 200, text: 'not json' }
  await clock.advance(15000)
  expect((await ui.find({ type: 'Text', text: /^Pool: / }))?.text).toContain('something else than the pool')
  poolReply = { status: 200, text: JSON.stringify(API_POOL) }
  await clock.advance(15000)
  expect(await ui.find({ type: 'Text', text: /Leases \(2\)/ })).toBeDefined()
  await ui.unmount()
})

test('poolView keeps what the pane draws: the project\'s last name, an 8-character session, the label\'s first line, the overrun only on a lease that overruns, the underuse only on one that underuses', () => {
  const v = poolView(API_POOL)
  expect(v.leases.map(l => [l.pid, l.project, l.session, l.overrun, l.priority])).toEqual([
    [55908, 'proj', '94fe30d6', 9, '0'],
    [1548, 'proj', 'af2cce95', null, '0 normal'],
  ])
  expect(v.leases.map(l => l.underuse)).toEqual([null, 0])
  expect(v.leases[1]?.label).toBe('tree=$(pwd -P)')
  expect(v.leases.map(l => l.eta)).toEqual(['', '~44m left (typ. 45m, 5 runs)'])
  expect(v.waiting[0]).toMatchObject({ isStarved: true, priority: '1 high', step: '' })
  expect(poolView({}).leases).toEqual([])
})

test('poolView shows a lease\'s task offset beside its level: `high+10`, `low-10`, nothing for 0 or none', () => {
  const lease = (e: object) => ({ request: '2 threads', ageMs: 1000, entry: { pid: 1, ...e } })
  const v = poolView({
    leases: [
      lease({ priority: 110, level: 'high', task_offset: 10 }),
      lease({ priority: -110, level: 'low', task_offset: -10 }),
      lease({ priority: 0, level: 'normal', task_offset: 0 }),
      lease({ priority: 0, level: 'normal' }),
    ],
  })
  expect(v.leases.map(l => l.priority)).toEqual(['110 high+10', '-110 low-10', '0 normal', '0 normal'])
})

test('cells counts wide glyphs twice; fitCells cuts to the cells with an ellipsis; spanText', () => {
  expect(cells('ab')).toBe(2)
  expect(cells('日本')).toBe(4)
  expect(fitCells('short', 10)).toBe('short')
  expect(fitCells('日本語日本語', 7)).toBe('日本語…')
  expect(cells(fitCells('abcdefghij', 5))).toBe(5)
  expect([spanText(45000), spanText(189835), spanText(3900000)]).toEqual(['45s', '3m10s', '1h05m'])
})

const ranOf = (task: string, ended: string, usd: number, workflow = 'engine-task') =>
  JSON.stringify({ workflow, task, started_at: '2026-11-07T08:00:00Z', ended_at: ended, outcome: 'completed', visits: { land: 1 },
    spend: { agents: 1, usd, input: 1, output: 1, cache_read: 1, cache_write: 1 } })

/** A git whose `log` answers only for `branch` (the lands of that branch), and whose checked-out branch is `current`. */
const gitOn = (branch: string, current: string, rows: string) => (e: unknown) => {
  const req = JSON.stringify(e)
  if (req.includes('"branch"')) return current + '\n'
  return req.includes(`"${branch}"`) ? rows : ''
}

test('Landed reads the queue repo\'s checked-out branch, not a hard-coded main, and names it in the heading', async ($, on) => {
  engine(on, true, { git: gitOn('golf-int', 'golf-int', 'aaa111\t07.11 13:49\tL-ONE\nbbb222\t07.11 09:10\tL-TWO'), ledger: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /✓ Done · 14d \(2\) · golf-int/ })).toBeDefined()
  expect(ran.some(r => r.includes('"log"') && r.includes('"golf-int"') && !r.includes('"main"'))).toBe(true)
  await ui.unmount()
})

test('the queue header\'s land_branch wins over the checked-out branch', async ($, on) => {
  engine(on, true, { git: gitOn('release', 'golf-int', 'aaa111\t07.11 13:49\tL-ONE'), ledger: '' })
  ;(API_QUEUE as Record<string, unknown>).landBranch = 'release'
  try {
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /✓ Done · 14d \(1\) · release/ })).toBeDefined()
    expect(ran.some(r => r.includes('"golf-int"'))).toBe(false)
    await ui.unmount()
  } finally {
    delete (API_QUEUE as Record<string, unknown>).landBranch
  }
})

test('a git that names no usable branch reads main', async ($, on) => {
  engine(on, true, { git: gitOn('main', 'HEAD detached at abc', 'aaa111\t07.11 13:49\tL-ONE'), ledger: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /✓ Done · 14d \(1\)$/ })).toBeDefined()
  await ui.unmount()
})

test('a land with no Slice trailer is found through the ledger\'s landed rows of the queue\'s own lines, in any workflow, once', async ($, on) => {
  const ledger = [ranOf('DONE-1', '2026-11-07T09:50:00Z', 1.5, 'golf-task'), ranOf('L-BOTH', '2026-11-07T09:00:00Z', 2), ranOf('L-OTHER', '2026-11-07T09:30:00Z', 3)].join('\n')
  engine(on, true, { git: 'ccc333\t07.11 08:00\t\nddd444\t07.11 09:00\tL-BOTH', ledger })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /✓ Done · 14d \(2\)/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /DONE-1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /ddd444 L-BOTH/ })).toBeDefined()
  // a landed task of another queue (the ledger holds every project's runs) is not this pane's land
  expect(await ui.find({ type: 'Text', text: /L-OTHER/ })).toBeUndefined()
  await ui.unmount()
})

test('the ledger fallback also finds a land of a line the queue has archived', async ($, on) => {
  engine(on, true, { git: '', ledger: ranOf('ARCH-1', '2026-11-07T09:50:00Z', 1.5) })
  ;(API_QUEUE as Record<string, unknown>).archivedIds = ['ARCH-1']
  try {
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /✓ Done · 14d \(1\)/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /ARCH-1/ })).toBeDefined()
    await ui.unmount()
  } finally {
    delete (API_QUEUE as Record<string, unknown>).archivedIds
  }
})

/** A finished run of a research workflow as the ledger holds it: completed through `visits`, no land state. */
const researched = (task: string, ended: string, usd: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ workflow: 'research-task', task, started_at: new Date(Date.parse(ended) - 30 * 60_000).toISOString(), ended_at: ended, outcome: 'completed', visits: { research: 1, report: 1 }, difficulty: 3,
    spend: { agents: 1, usd, input: 1, output: 1, cache_read: 1, cache_write: 1 }, ...extra })

test('ledgerClosedOf: the line\'s LATEST run of any workflow, when it completed with no land; a failed or landed latest run, a recon child of the same task and a torn row give nothing', () => {
  const text = [
    researched('R-1', '2026-11-07T09:00:00Z', 2),
    ran1('R-FAIL', '2026-11-07T09:00:00Z', 1, 'failed'),
    researched('R-RETRY', '2026-11-07T08:50:00Z', 1),
    ran1('R-RETRY', '2026-11-07T09:10:00Z', 1, 'failed'),
    ran1('R-LANDED', '2026-11-07T09:00:00Z', 1),
    researched('R-LANDED', '2026-11-07T08:00:00Z', 1),
    JSON.stringify({ workflow: 'engine-task', task: 'R-CHILD', session_id: 'p', started_at: '2026-11-07T08:00:00Z', ended_at: '2026-11-07T09:00:00Z', outcome: 'abandoned', visits: { work: 1 } }),
    JSON.stringify({ workflow: 'recon', task: 'R-CHILD', session_id: 'c', parent_session_id: 'p', started_at: '2026-11-07T08:00:00Z', ended_at: '2026-11-07T09:30:00Z', outcome: 'completed', visits: { read: 1 } }),
    'torn{"task"',
  ].join('\n')
  const m = ledgerClosedOf(text)
  expect([...m.keys()]).toEqual(['R-1'])
  expect(m.get('R-1')).toEqual({ start: Date.parse('2026-11-07T08:30:00Z'), endedAt: Date.parse('2026-11-07T09:00:00Z'), difficulty: '3', usd: 2 })
  expect(ledgerClosedOf(partial(researched('R-P', '2026-11-07T09:00:00Z', 4))).get('R-P')).toMatchObject({ usdFloor: 4 })
})

test('Done: a line that closed with a report (a research line) has a row beside the lands, in time order, marked `✎ report` where a land has its sha; the heading and the day count and sum cover both', async ($, on) => {
  // ARCH-R: a research line of the archive, closed; ARCH-E: closed in the engine-task workflow (the pipeline's own spend row); DONE-1: landed.
  // A running, a pending and a failed line, and a failed run of an archived line, have no report row.
  const at = (h: number, m: number) => new Date(2026, 10, 7, h, m).toISOString()
  const ledger = [
    ranOf('DONE-1', at(9, 50), 1.5),
    researched('ARCH-R', at(9, 20), 2),
    ran1('ARCH-E', at(9, 30), 0.25, 'closed'),
    ran1('ARCH-F', at(9, 35), 9, 'failed'),
    researched('RUN-1', at(9, 40), 8),
    researched('NEXT-2', at(9, 41), 8),
    researched('FAIL-LONG', at(9, 42), 8),
  ].join('\n')
  engine(on, true, { git: '', ledger })
  ;(API_QUEUE as Record<string, unknown>).archivedIds = ['ARCH-R', 'ARCH-E', 'ARCH-F']
  try {
    const all = await paneTexts($, 200)
    expect(all.some(t => t.includes('✓ Done · 14d (3) · $3.75'))).toBe(true)
    // the day: its three rows are counted once, the closed lines have rows (so no `incl. closed`); the failed archived run is added
    expect(all.find(t => /▦ 07\.11/.test(t))).toBe('  ▾ ▦ 07.11 (3 done) $12.75 incl. 1 failed')
    const rows = all.filter(t => /DONE-1|ARCH-R|ARCH-E|ARCH-F|RUN-1|NEXT-2|FAIL-LONG/.test(t) && /\d\d:\d\d-\d\d:\d\d/.test(t))
    expect(rows.map(t => /(DONE-1|ARCH-R|ARCH-E)/.exec(t)?.[1])).toEqual(['DONE-1', 'ARCH-E', 'ARCH-R'])
    expect(rows.find(t => t.includes('ARCH-R'))).toMatch(/▰▰▱▱▱ .* \$2\.00 .*-\d\d:\d\d ✎ report ARCH-R$/)
    expect(rows.find(t => t.includes('ARCH-E'))).toMatch(/\$0\.25 .*✎ report ARCH-E$/)
    expect(rows.find(t => t.includes('DONE-1'))).not.toContain('report')
    expect(rows.some(t => /ARCH-F|RUN-1|NEXT-2|FAIL-LONG/.test(t))).toBe(false)
  } finally {
    delete (API_QUEUE as Record<string, unknown>).archivedIds
  }
})

test('the band\'s ✓ counts the report rows of the last 24 hours with the lands (the Done tree\'s rows), a report older than that no more than a land', async ($, on) => {
  const at = (day: number, h: number) => new Date(2026, 10, day, h).toISOString()
  engine(on, true, { git: 'aaa111\t07.11 09:00\tL-ONE', ledger: [researched('ARCH-R', at(7, 9), 2), researched('ARCH-OLD', at(4, 9), 2)].join('\n') })
  ;(API_QUEUE as Record<string, unknown>).archivedIds = ['ARCH-R', 'ARCH-OLD']
  try {
    on('ui.render', ($: any, e: any) => {
      const { Text } = $.ui.resolve(e)
      return <Text>engine</Text>
    })
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await band.find({ type: 'Text', text: /· ✓ 2$/ })).toBeDefined()
    await band.unmount()
  } finally {
    delete (API_QUEUE as Record<string, unknown>).archivedIds
  }
})

test('recentLand: a report row is no landing, whatever its slice says', () => {
  const now = Date.parse('2026-11-07T10:05:00Z')
  const row = { sha: '', at: '07.11 09:20', slice: 'ARCH-R', start: '08:30', difficulty: '3', isReport: true as const }
  expect(recentLand([row], 'ARCH-R', now, now)).toBeUndefined()
  expect(recentLand([{ ...row, sha: 'abc1234', isReport: undefined } as never], 'ARCH-R', now, now)?.sha).toBe('abc1234')
})

// --- the single-task view: a session with no work queue, one screen with no tabs ---

/** The text of every line of a tree: a column lays its children one per line, a row, a text and a button are one line. */
function paneLines(n: PaneNode): string[] {
  if (n === null) return []
  if (typeof n === 'string') return [n]
  if (Array.isArray(n)) return n.flatMap(paneLines)
  const el = n as PaneEl
  if (el.el === 'box' && el.props.flexDirection === 'column') return el.children.flatMap(paneLines)
  return [nodeText(el)]
}

const T0 = 1_800_000_000_000
const MIN = 60_000
const sessionRow = (over: Partial<SessionRow> = {}): SessionRow => ({
  id: '94fe30d6-aaaa-bbbb', parent: '', workflow: 'slice-pipeline', state: 'review', tag: 'ENG-X', since: T0 - 5 * MIN, isWorking: false, agent: '', visit: 1,
  recent: [], next: [], ...over,
})
const MOVES = [
  { from: 'plan', to: 'work', at: T0 - 40 * MIN },
  { from: 'work', to: 'gate', at: T0 - 20 * MIN },
  { from: 'gate', to: 'review', at: T0 - 5 * MIN },
]
const poolState = (): PoolState => ({ at: T0, pool: poolView(API_POOL), error: '' })

/** The single-task view's lines for sessions, at a pane size. */
function singleLines(sessions: SessionRow[], opt: { rows?: number; columns?: number; pool?: PoolState | null; error?: string } = {}): string[] {
  const snapshot = { at: T0, sessions, queue: null, lands: [], recent: 0, days: {}, error: opt.error ?? '' } as unknown as Snapshot
  const tree = paneTree({ snapshot, tab: 'sessions', expanded: '', folded: [], now: T0, columns: opt.columns ?? 100, rows: opt.rows ?? 40, poolCounts: null, pool: opt.pool === undefined ? poolState() : opt.pool })
  return paneLines(tree)
}

/** A full single-task view: a pipeline with an agent, a child running an exec, a last exec, history, and the pool. */
const FULL = (): SessionRow[] => [
  sessionRow({ agent: 'agent-0123456789', agentAt: T0 - 30 * MIN, role: 'driver', model: 'opus', visit: 2, recent: MOVES, next: ['approve→land', 'rework→work'], lastExec: { state: 'gate', code: 1, ms: 93_000, at: T0 - 6 * MIN } }),
  sessionRow({ id: 'c1', parent: '94fe30d6-aaaa-bbbb', workflow: 'slice-worker', state: 'sync_gate_run', tag: '', since: T0 - 2 * MIN, isWorking: true, agent: 'worker-9876543', model: 'sonnet',
    exec: { state: 'sync_gate_run', since: T0 - 75_000, command: 'node bin/dev.js   slice-gate\nsecond line', timeoutMs: 600_000 } }),
]

test('single-task view: each section reads off the session, top to bottom, with no tab row and no spend', () => {
  const lines = singleLines(FULL())
  const at = (re: RegExp) => lines.findIndex(l => re.test(l))
  expect(lines.some(l => /Plan|Waiting/.test(l))).toBe(false)
  // (1) the current session: workflow[task] @ state, time in it, the visit; the states passed, the transitions it offers
  expect(lines[at(/slice-pipeline/)]).toMatch(/^◆ slice-pipeline\[ENG-X\] @ review 5m · visit 2$/)
  expect(lines[at(/ done /)]).toBe('  done plan → work → gate → review')
  expect(lines[at(/ next /)]).toBe('  next approve→land  rework→work')
  // (2) what runs under it: the linked agent (role, model, id, age), the child session, its exec with elapsed / timeout, the last exec's exit
  expect(lines[at(/Running under it/)]).toBe('▶ Running under it (2)')
  expect(lines[at(/◇ agent/)]).toBe('  ◇ agent · driver · opus · agent agent-0 30m')
  expect(lines[at(/slice-worker/)]).toBe('  ⚙ slice-worker @ sync_gate_run 2m · worker · sonnet · agent worker-')
  expect(lines[at(/❯/)]).toBe('      ❯ node bin/dev.js slice-gate 1m15s/10m00s')
  expect(lines[at(/last exec/)]).toBe('    last exec gate exit 1 in 1m33s 6m ago')
  // (3) the pool: the cheap strip, this session's own lease marked, the other holders by label
  expect(lines[at(/▤ pool/)]).toBe('▤ pool held 6/12 · load 9.1 · waiting 1 STARVED')
  expect(lines[at(/▸/)]).toBe('  ▸ 4 threads (asked 2-4) · 3m10s OVERRUN ~9')
  expect(lines[at(/tree=\$\(pwd -P\)/)]).toBe('  · tree=$(pwd -P) 2 threads (asked 1-2) · 1m08s')
  // (4) the last transitions, newest first, with their age
  expect(lines.slice(at(/Last transitions/))).toEqual(['↳ Last transitions', '  gate → review 5m ago', '  work → gate 20m ago', '  plan → work 40m ago', 'updated just now'])
  // (5) spend: the engine measures none for a running session, so no section and no figure
  expect(lines.some(l => /\$|spend/i.test(l.replace('tree=$(pwd -P)', '')))).toBe(false)
  // the sections come in order
  const order = [/slice-pipeline/, /Running under it/, /▤ pool/, /Last transitions/].map(at)
  expect(order).toEqual([...order].sort((a, b) => a - b))
  expect(order.every(i => i >= 0)).toBe(true)
})

test('single-task view: a section with nothing to show is left out', () => {
  const bare = singleLines([sessionRow()], { pool: null })
  expect(bare.some(l => /Running|Nothing running/.test(l))).toBe(false)
  expect(bare.some(l => /pool/.test(l))).toBe(false)
  expect(bare.some(l => /Last transitions/.test(l))).toBe(false)
  expect(bare.some(l => / done /.test(l))).toBe(true)
  // no history: `(start)`; a state the dashboard has no exits for says so
  expect(bare.find(l => / done /.test(l))).toBe('  done (start) → review')
  expect(bare.find(l => / next /.test(l))).toContain('the dashboard is not answering')
  // the pool alone, from a read with no leases of this session and no waiters: the strip and the others
  const others = singleLines([sessionRow({ id: 'zzzzzzzz-1' })])
  expect(others.filter(l => /▸|◷/.test(l))).toEqual([])
  expect(others.filter(l => /^ {2}· /.test(l))).toHaveLength(2)
  // a pool read that failed is one dim line; with no session there is nothing to draw
  expect(singleLines([sessionRow()], { pool: { at: T0, pool: null, error: 'the dashboard is not answering' } }).some(l => /▤ pool: the dashboard is not answering/.test(l))).toBe(true)
  expect(singleLines([])).toContain('No active workflow in this session.')
})

test('single-task view: an exec past its timeout is red; a last exec shows only while none runs, its exit green at 0 and red otherwise', () => {
  const over = paneTree({ snapshot: { at: T0, sessions: [sessionRow({ exec: { state: 'x', since: T0 - 90_000, command: 'sleep 99', timeoutMs: 30_000 } })], queue: null, lands: [], recent: 0, days: {}, error: '' } as unknown as Snapshot, tab: 'sessions', expanded: '', folded: [], now: T0, columns: 100, rows: 40, poolCounts: null, pool: null })
  const execEl = elements(over).find(e => e.el === 'text' && nodeText(e) === ' 1m30s/30s')
  expect(execEl && execEl.el === 'text' ? execEl.props.color : undefined).toBe('error')
  const ok = singleLines([sessionRow({ lastExec: { state: 'gate', code: 0, ms: 2000, at: T0 - 3 * MIN } })], { pool: null })
  expect(ok).toContain('▶ Nothing running')
  expect(ok).toContain('    last exec gate exit 0 in 2s 3m ago')
  // a running exec replaces the last one in the session's rows
  const both = singleLines([sessionRow({ lastExec: { state: 'gate', code: 0, ms: 2000, at: T0 - 3 * MIN }, exec: { state: 'x', since: T0 - 5000, command: 'make', timeoutMs: 0 } })], { pool: null })
  expect(both.some(l => /last exec/.test(l))).toBe(false)
  expect(both).toContain('    ❯ make 5s')
})

test('single-task view: the fold order is spend-less transitions, the other holders, the pool, what runs, and the current session keeps its head line', () => {
  expect([...SINGLE_FOLD_ORDER]).toEqual(['transitions', 'holders', 'pool', 'running', 'current'])
  expect(SINGLE_FOLD_LEVELS).toEqual({ transitions: 2, holders: 1, pool: 2, running: 2, current: 1 })
  /** the smallest pane height at which a line of the view still shows */
  const lowest = (re: RegExp): number => {
    for (let rows = 4; rows <= 60; rows++) if (singleLines(FULL(), { rows }).some(l => re.test(l))) return rows
    return Infinity
  }
  const keep = {
    transitionsAll: lowest(/plan → work 40m ago/),
    transitionsHead: lowest(/Last transitions/),
    holders: lowest(/^ {2}· tree=/),
    poolOwn: lowest(/▸ 4 threads/),
    pool: lowest(/▤ pool/),
    runningAll: lowest(/last exec/),
    running: lowest(/Running under it/),
    breadcrumb: lowest(/ done /),
    head: lowest(/^◆ slice-pipeline/),
  }
  // the less important a section, the taller the pane it needs
  expect(keep.transitionsAll).toBeGreaterThan(keep.transitionsHead)
  expect(keep.transitionsHead).toBeGreaterThan(keep.holders)
  expect(keep.holders).toBeGreaterThan(keep.poolOwn)
  expect(keep.poolOwn).toBeGreaterThan(keep.pool)
  expect(keep.pool).toBeGreaterThan(keep.runningAll)
  expect(keep.runningAll).toBeGreaterThan(keep.running)
  expect(keep.running).toBeGreaterThan(keep.breadcrumb)
  expect(keep.breadcrumb).toBeGreaterThan(keep.head)
  expect(keep.head).toBe(4)
  // never taller than the pane: the sum of the unfolded lines fits `rows` minus the header links and footer
  for (let rows = 5; rows <= 40; rows++) expect(singleLines(FULL(), { rows }).length).toBeLessThanOrEqual(Math.max(rows, 4))
})

test('single-task view: every line is cut to the pane width, at any width', () => {
  for (const columns of [20, 33, 60, 100])
    for (const l of singleLines(FULL(), { columns })) expect(cells(l)).toBeLessThanOrEqual(columns)
})

test('the single-task view is the pane of a session with no queue; a queue keeps its tabs and its Sessions tree', () => {
  const noQueue = singleLines([sessionRow()])
  expect(noQueue.some(l => /^Plan|^Sessions|^Waiting/.test(l))).toBe(false)
  const queued = paneLines(paneTree({ snapshot: { at: T0, sessions: [sessionRow()], queue: EMPTY_QUEUE, lands: [], recent: 0, days: {}, error: '' } as unknown as Snapshot, tab: 'sessions', expanded: '', folded: [], now: T0, columns: 100, rows: 40, poolCounts: null, pool: null }))
  expect(queued.some(l => /Sessions 1/.test(l))).toBe(true)
  expect(queued.some(l => /Last transitions|Running under it/.test(l))).toBe(false)
})

const WORKFLOWS = JSON.stringify({
  'slice-pipeline': { name: 'slice-pipeline', driver: { model: 'opus', effort: 'high' }, states: { review: { transitions: { approve: 'land', rework: 'work' } }, gate: { type: 'exec', command: 'node bin/dev.js slice-gate', timeout: 600000, on_success: 'review', on_error: 'work' } } },
})
const EXEC_SESSION = JSON.stringify({
  session_id: '94fe30d6-aaaa-bbbb',
  claude_session_id: SID,
  started_at: '2026-11-07T09:00:00Z',
  agent_id: 'agent-0123456789',
  agent_links: [{ agent_id: 'agent-0123456789', at: '2026-11-07T09:30:00Z' }],
  running_exec: { state: 'gate', frame: 0, started_at: '2026-11-07T10:03:45Z', pgid: 1, out: '/run/o', err: '/run/e', rc: '/run/r', boot_ms: 1 },
  stack: [{ workflow: 'slice-pipeline', current_state: 'gate', state_visits: { gate: 2 } }],
  history: [
    { frame: 0, from: 'plan', to: 'gate', at: '2026-11-07T10:00:00Z', event: 'transition' },
    { frame: 0, from: 'gate', to: 'work', at: '2026-11-07T10:01:00Z', event: 'action', exit_code: 3, duration_ms: 4000 },
    { frame: 0, from: 'work', to: 'gate', at: '2026-11-07T10:02:00Z', event: 'transition' },
  ],
})

test('an unanswered /api/workflows is asked again on the next refresh, and once it answers, not again', async ($, on) => {
  const clock = engine(on, false, undefined, true)!
  const asked = () => fetched.filter(u => u.endsWith('/api/workflows')).length
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(asked()).toBe(1)
  await clock.advance(15000)
  expect(asked()).toBe(2)
  workflowsReply = WORKFLOWS
  await clock.advance(15000)
  expect(asked()).toBe(3)
  await clock.advance(15000)
  expect(asked()).toBe(3)
})

test('the pane of a session with no queue draws the exec in flight, the last exit and the agent from the session file and the dashboard\'s workflows', async ($, on) => {
  engine(on, false)
  workflowsReply = WORKFLOWS
  sessionText = EXEC_SESSION
  sessionTouch = 1000
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
  expect(texts).toContain('⚙ slice-pipeline @ gate 3m · visit 2')
  expect(texts).toContain('    ❯ node bin/dev.js slice-gate 1m15s/10m00s')
  expect(texts).toContain('  ◇ agent · driver · opus · agent agent-0 35m')
  expect(texts.some(t => /^ {2}next /.test(t) && t.includes('ok→review') && t.includes('err→work'))).toBe(true)
  await ui.unmount()
})

test('a stage on a second Claude account names it under its exec, and a later exec of the task does not', async ($, on) => {
  engine(on, false)
  const state = (command: string) => ({ type: 'exec', command, on_success: 'end', on_error: 'end' })
  workflowsReply = JSON.stringify({ 'batch-task': { name: 'batch-task', states: { stage: state('wf-codex --model "$M"'), gate: state('npm test') } } })
  const at = (name: string) => JSON.stringify({
    ...JSON.parse(EXEC_SESSION),
    context: { codex_stage: 'execute', codex_model: 'claude:opus', codex_account: 'second' },
    running_exec: { ...JSON.parse(EXEC_SESSION).running_exec, state: name },
    stack: [{ workflow: 'batch-task', current_state: name, state_visits: { [name]: 1 } }],
  })
  const draw = async () => {
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
    await ui.unmount()
    return texts.join('\n')
  }
  sessionText = at('stage')
  sessionTouch = 1000
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(await draw()).toContain('execute on Claude account second')
  sessionText = at('gate')
  sessionTouch = 2000
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(await draw()).not.toContain('on Claude account')
})

test('a stage agent of a workflow with no `driver:` block is named by the stage its parent\'s step read, never `driver`', async ($, on) => {
  engine(on, false)
  workflowsReply = JSON.stringify({
    ...JSON.parse(WORKFLOWS),
    'slice-plan': { name: 'slice-plan', states: { draft: { type: 'prompt' } } },
    'slice-pipeline': { name: 'slice-pipeline', driver: { model: 'haiku', effort: 'medium' }, states: { plan_spawn: { type: 'prompt', prompt: 'spawn with model {{context.model_plan}}' } } },
  })
  sessionText = EXEC_SESSION
  childText = JSON.stringify({
    session_id: 'wf-child',
    parent_session_id: '94fe30d6-aaaa-bbbb',
    claude_session_id: SID,
    started_at: '2026-11-07T10:00:00Z',
    agent_id: 'plan-9876543',
    agent_step: { workflow: 'slice-pipeline', state: 'plan_spawn', visit: 1 },
    stack: [{ workflow: 'slice-plan', current_state: 'draft', state_visits: { draft: 1 } }],
    history: [],
  })
  sessionTouch = 1000
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
  expect(texts).toContain('  ◇ agent · driver · haiku · agent agent-0 35m')
  const planRow = texts.find(t => /slice-plan/.test(t))
  expect(planRow).toMatch(/· plan · agent plan-98/)
  expect(planRow).not.toMatch(/driver/)
  await ui.unmount()
})

test('single-task view: the pool is read once per refresh with the pane open, never per render and never while it is closed', async ($, on) => {
  const clock = engine(on, false, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(30000)
  expect(poolFetches()).toBe(0)
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(poolFetches()).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // drawing again and again reads nothing
  for (let i = 0; i < 3; i++) await ui.findAll({ type: 'Text' })
  expect(poolFetches()).toBe(1)
  await clock.advance(15000)
  expect(poolFetches()).toBe(2)
  expect(countsFetches()).toBe(0)
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
  expect(texts.some(t => /^▤ pool held 6\/12 · load 9\.1 · waiting 1/.test(t))).toBe(true)
  // closed again: no reads
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.advance(60000)
  expect(poolFetches()).toBe(2)
  await ui.unmount()
})

test('single-task view: a pane exactly as tall as the unfolded view keeps every section, with other holders or none', () => {
  // the header links row and the footer are the two lines around the body
  for (const [sessions, pool] of [[FULL(), poolState()], [[sessionRow({ id: '94fe30d6-aaaa-bbbb', recent: MOVES })], poolState()]] as const) {
    const full = singleLines(sessions, { rows: 60, pool })
    expect(singleLines(sessions, { rows: full.length + 1, pool })).toEqual(full)
    expect(singleLines(sessions, { rows: full.length, pool })).not.toEqual(full)
  }
  // only this session's own leases in the pool: no holders, no blank row counted for them
  const mineOnly: PoolState = { at: T0, pool: { ...poolView(API_POOL), leases: poolView(API_POOL).leases.slice(0, 1), waiting: [] }, error: '' }
  const alone = [sessionRow({ id: '94fe30d6-aaaa-bbbb', recent: MOVES })]
  const full = singleLines(alone, { rows: 60, pool: mineOnly })
  expect(singleLines(alone, { rows: full.length + 1, pool: mineOnly })).toEqual(full)
})

test('single-task view: a second root session brings its child sessions and their execs', () => {
  const lines = singleLines([
    ...FULL(),
    sessionRow({ id: 'r2-0000', workflow: 'recon-pipe', state: 'scan', tag: 'ENG-Y', since: T0 - 3 * MIN }),
    sessionRow({ id: 'r2-child', parent: 'r2-0000', workflow: 'recon-worker', state: 'build', tag: '', since: T0 - MIN, exec: { state: 'build', since: T0 - 20_000, command: 'make all', timeoutMs: 60_000 } }),
  ])
  expect(lines).toContain('  ⚙ recon-pipe[ENG-Y] @ scan 3m')
  expect(lines).toContain('    ⚙ recon-worker @ build 1m')
  expect(lines).toContain('        ❯ make all 20s/1m00s')
  expect(lines).toContain('▶ Running under it (4)')
})

test('single-task view: an exec is late only past its timeout stretched by the pool wait the engine counted, up to four timeouts', () => {
  const colorOf = (exec: NonNullable<SessionRow['exec']>) => {
    const tree = paneTree({ snapshot: { at: T0, sessions: [sessionRow({ exec })], queue: null, lands: [], recent: 0, days: {}, error: '' } as unknown as Snapshot, tab: 'sessions', expanded: '', folded: [], now: T0, columns: 100, rows: 40, poolCounts: null, pool: null })
    const el = elements(tree).find(e => e.el === 'text' && /^ \d\S*\/\S+/.test(nodeText(e)))
    return { color: el && el.el === 'text' ? el.props.color : undefined, text: el ? nodeText(el) : '' }
  }
  const base = { state: 'x', since: T0 - 90_000, command: 'gate', timeoutMs: 30_000 }
  expect(colorOf(base).color).toBe('error')
  expect(colorOf({ ...base, waitMs: 5000 }).color).toBe('error')
  // 90 s run, 30 s timeout, 70 s of pool wait counted: deadline 100 s, not late
  const waiting = colorOf({ ...base, waitMs: 70_000 })
  expect(waiting.color).toBeUndefined()
  expect(waiting.text).toBe(' 1m30s/30s +1m10s pool wait')
  // the stretch is capped at four timeouts (120 s): a 130 s run is late whatever the wait
  expect(colorOf({ ...base, since: T0 - 130_000, waitMs: 500_000 }).color).toBe('error')
  expect(execDeadlineMs(30_000, 500_000)).toBe(120_000)
  expect(execDeadlineMs(30_000, 0)).toBe(30_000)
})

test('the pool wait of an exec is read from the .wait file beside its exit-code file', async ($, on) => {
  engine(on, false)
  workflowsReply = WORKFLOWS
  waitFileText = '70000'
  sessionText = EXEC_SESSION.replace('"timeout":600000', '"timeout":600000')
  sessionTouch = 2000
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
  expect(texts).toContain('    ❯ node bin/dev.js slice-gate 1m15s/10m00s +1m10s pool wait')
  await ui.unmount()
})

// ENG-PARENT-HOLD-UNTIL-CONDITION: a blocked task the parent holds carries its condition on the session row
test('a session row carries the condition of the parent\'s hold while the task stands at blocked', () => {
  const file = (state: string, hold?: object) => JSON.stringify({
    session_id: 's1', stack: [{ workflow: 'engine-task', current_state: state, state_visits: { [state]: 1 } }], active_frame: 0,
    context: { task: 'T-HELD', ...(hold ? { parent_hold: hold } : {}) }, history: [], started_at: '2026-11-27T10:00:00.000Z',
  })
  const hold = { kind: 'until_done', value: 'DEP', text: 'DEP is done', since: '2026-11-27T10:00:00.000Z', deadline_s: 3600 }
  expect(parseSession(file('blocked', hold))?.row?.held).toBe('DEP is done')
  expect(parseSession(file('work', hold))?.row?.held).toBeUndefined()
  expect(parseSession(file('blocked'))?.row?.held).toBeUndefined()
})

// ENG-PANE-WINDOW-COMMANDS: the window and the reserve from the prompt and from the Plan tab, through the engine's own wf-queue, no model turn
const WF_QUEUE = '/engine/scripts/wf-queue'

test('countOf takes a whole number ≥ 0 and nothing else; a step below 0 is no step', () => {
  expect(['0', ' 4 ', '12'].map(countOf)).toEqual([0, 4, 12])
  expect(['', '-1', '1.5', 'x', '3 4', '1e3'].map(countOf)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined])
  expect(stepped(2, 1)).toBe(3)
  expect(stepped(1, -1)).toBe(0)
  expect(stepped(0, -1)).toBeUndefined()
})

test('wakesOf reads the SendMessage a grown window names; a call for later and a transition are left out', () => {
  const now = 'note: batch_size 2 → 3; dispatcher session S1 (a @ collect) holds this queue and picks only on a land; a pick would admit 1 line(s) now: SendMessage({ to: "agent-9", message: "lines added" }) (`refill` at collect).'
  expect(wakesOf(now)).toEqual([{ agent: 'agent-9', message: 'lines added' }])
  const later = 'note: x, once it stands at collect (it is at pick now): SendMessage({ to: "agent-9", message: "lines added" })'
  expect(wakesOf(later)).toEqual([])
  expect(wakesOf('note: y: transition({ session_id: "S1", transition: "refill" })')).toEqual([])
  expect(wakesOf('batch_size 2 → 3  # why')).toEqual([])
})

test('/wf-window N and /wf-reserve N set the header through wf-queue on the queue the pane shows, display-only', async ($, on) => {
  engine(on, true)
  wfQueue = argv => ({ exitCode: 0, stdout: argv.includes('--batch-size') ? 'batch_size 2 → 4  # owner, /wf-window\n' : 'reserve_slots (none) → 1\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const win = await $.command.run({ command: 'wf-window', args: '4' })
  expect(win.isTextDisplayOnly).toBe(true)
  expect(win.text).toContain('batch_size 2 → 4')
  const rsv = await $.command.run({ command: 'wf-reserve', args: '1' })
  expect(rsv.isTextDisplayOnly).toBe(true)
  expect(rsv.text).toContain('reserve_slots (none) → 1')
  const runs = ran.map(r => JSON.parse(r) as { argv: string[] }).filter(r => r.argv[0] === WF_QUEUE).map(r => r.argv)
  expect(runs).toEqual([
    [WF_QUEUE, QUEUE_FILE, '--batch-size', '4', '--reason', 'owner, /wf-window', '--defer-wake', '--conversation', SID],
    [WF_QUEUE, QUEUE_FILE, '--header-set', 'reserve_slots=1', '--defer-wake', '--conversation', SID],
  ])
})

const QUEUE_FILE = API_QUEUE.file

test('/wf-window and /wf-reserve with no N print the header numbers; a bad N is refused and runs nothing', async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  for (const command of ['wf-window', 'wf-reserve']) {
    const out = await $.command.run({ command, args: '' })
    expect(out.isTextDisplayOnly).toBe(true)
    expect(out.text).toBe('batch_size 2, reserve_slots 0 (running 1)')
    for (const args of ['-1', 'x', '1.5', '2 3']) {
      const bad = await $.command.run({ command, args })
      expect(bad.isTextDisplayOnly).toBe(true)
      expect(bad.text).toContain('whole number ≥ 0')
    }
  }
  expect(ran.some(r => r.includes('scripts/wf-queue'))).toBe(false)
})

test('a window that grows wakes the dispatcher agent wf-queue names; one that shrinks, and a reserve, say it takes effect at the next land', async ($, on) => {
  engine(on, true)
  const nudge = 'note: batch_size 2 → 3; dispatcher session S1 (a @ collect) holds this queue and picks only on a land; a pick would admit 1 line(s) now: SendMessage({ to: "agent-9", message: "lines added" }) (`refill` at collect).'
  wfQueue = argv => ({ exitCode: 0, stdout: argv.includes('--batch-size') && argv.includes('3') ? `batch_size 2 → 3  # r\n${nudge}\n` : 'ok\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const grown = await $.command.run({ command: 'wf-window', args: '3' })
  expect(sent).toMatchObject([{ to: 'agent-9', text: 'lines added' }])
  expect(grown.text).toContain('the dispatcher is woken')
  sent.splice(0)
  missingRecipient = undefined
  const shrunk = await $.command.run({ command: 'wf-window', args: '1' })
  expect(sent).toEqual([])
  expect(shrunk.text).not.toContain('takes effect')
  const reserve = await $.command.run({ command: 'wf-reserve', args: '2' })
  expect(sent).toEqual([])
  expect(reserve.text).toContain('takes effect at the next land')
})

test('a grown window with no dispatcher agent to wake says it takes effect at the next land', async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 0, stdout: 'batch_size 2 → 5  # r\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const out = await $.command.run({ command: 'wf-window', args: '5' })
  expect(sent).toEqual([])
  expect(out.text).toContain('takes effect at the next land')
})

test("a wf-queue that fails is shown as not changed, and the window's own refusal reaches the owner", async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 1, stdout: '', stderr: 'wf-queue: batch_size is a whole number ≥ 0, not -1\n' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const out = await $.command.run({ command: 'wf-window', args: '3' })
  expect(out.isTextDisplayOnly).toBe(true)
  expect(out.text).toContain('batch_size not changed: wf-queue: batch_size is a whole number')
})

test('a failed refill still displays the committed window and retrying the same size finishes its wake', async ($, on) => {
  engine(on, true)
  let wakeCalls = 0
  wfQueue = argv => {
    if (argv.includes('--batch-size')) {
      return { exitCode: 0, stdout: 'batch_size committed\nnote: dispatcher wake pending.\n', stderr: '' }
    }
    expect(argv.slice(1)).toEqual([QUEUE_FILE, '--window-wake'])
    wakeCalls++
    return { exitCode: wakeCalls === 1 ? 1 : 0, stdout: '', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const first = await $.command.run({ command: 'wf-window', args: '3' })
  expect(first.text).toContain('batch_size committed\nDispatcher wake pending')
  expect((await $.command.run({ command: 'wf-window', args: '' })).text).toContain('batch_size 3')
  await $.command.run({ command: 'wf-window', args: '3' })
  expect(wakeCalls).toBe(2)
})

test('a linked report refill has its own timeout and sends only the dispatcher wake', async ($, on) => {
  engine(on, true)
  const session = JSON.parse(SESSION)
  session.agent_id = 'agent-report'
  session.stack[0].current_state = 'report'
  sessionText = JSON.stringify(session)
  wfQueue = argv => {
    if (argv.includes('--batch-size')) {
      expect(argv).toContain('--defer-wake')
      return { exitCode: 0, stdout: 'batch_size 2 → 3\nnote: dispatcher wake pending.\n', stderr: '' }
    }
    expect(argv.slice(1)).toEqual([QUEUE_FILE, '--window-wake'])
    session.stack[0].current_state = 'dispatch'
    session.context.wake_owed = 'linked-report'
    sessionText = JSON.stringify(session)
    sessionTouch++
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'wf-window', args: '3' })).text).toContain('Dispatcher wake pending')
  expect(sent).toMatchObject([{ to: 'agent-report', text: 'dispatch' }])
  const wakeRun = ran.map(r => JSON.parse(r)).find(r => r.argv.includes('--window-wake'))
  expect(wakeRun.init.timeoutMs).toBeGreaterThan(60000)
})

test('the Running row buttons step the window through wf-queue; the pane has no reserve button', async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const wfRuns = () => ran.map(r => JSON.parse(r) as { argv: string[] }).filter(r => r.argv[0] === WF_QUEUE).map(r => r.argv.slice(1))
  await ui.press({ key: 'window-inc' })
  await ui.press({ key: 'window-dec' })
  expect(wfRuns()).toEqual([
    [QUEUE_FILE, '--batch-size', '3', '--reason', 'owner, plan pane', '--defer-wake', '--conversation', SID],
    [QUEUE_FILE, '--batch-size', '1', '--reason', 'owner, plan pane', '--defer-wake', '--conversation', SID],
  ])
  expect(toasts).toHaveLength(2)
  // the pane draws no reserve button: its old key is no button
  expect(treeOn('plan').flatMap(r => elements(r)).some(e => e.el === 'button' && /^reserve-/.test(e.key))).toBe(false)
  await expect(ui.press({ key: 'reserve-inc' })).rejects.toThrow(/no Button/)
  expect(wfRuns()).toHaveLength(2)
  await ui.unmount()
})

test('ENG-PANE-WINDOW-BUTTONS-ON-RUNNING: the window buttons sit on the Running row after its count, none in the tab row', () => {
  const rows = treeOn('plan')
  const keysOf = (r: PaneEl) => elements(r).filter(e => e.el === 'button').map(e => (e as PaneEl & { el: 'button' }).key)
  const running = rows.flatMap(r => elements(r)).find(e => e.el === 'box' && e.children.some(c => c !== null && (c as PaneEl).el === 'button' && (c as PaneEl & { el: 'button' }).key === 'fold-running'))!
  expect(keysOf(running)).toEqual(['fold-running', 'window-dec', 'window-inc'])
  expect(keysOf(rows[0]!).filter(k => /^(window|reserve)-/.test(k))).toEqual([])
  expect(rows.flatMap(keysOf).filter(k => k.startsWith('reserve-'))).toEqual([])
})

test('without a queue the commands say so and run nothing; the Plan buttons are not drawn', async ($, on) => {
  engine(on, false)
  wfQueue = () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'wf-window', args: '' })).text).toBe('No work queue in this session.')
  expect((await $.command.run({ command: 'wf-reserve', args: '2' })).text).toBe('No work queue in this session.')
  expect(ran.some(r => r.includes('scripts/wf-queue'))).toBe(false)
  const rows = treeOn('sessions', false)
  expect(elements(rows[0]!).filter(e => e.el === 'button' && /^(window|reserve)-/.test(e.key))).toEqual([])
})

test('a built-in that holds a command name keeps that command off and the others on', async ($, on) => {
  engine(on, true)
  takenNames.add('wf-window')
  wfQueue = () => ({ exitCode: 0, stdout: 'reserve_slots (none) → 1\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(logs.some(l => l.includes('wf-window is not registered'))).toBe(true)
  expect((await $.command.run({ command: 'wf-reserve', args: '1' })).text).toContain('reserve_slots')
  expect((await $.command.run({ command: 'wf-map', args: '' })).text).toContain('/map')
})

test('ENG-PANE-KNOB-TOAST-ONE-LINE: the window button toast is one short line with no newline: woken, next land, shrunk, and the error', async ($, on) => {
  engine(on, true)
  const nudge = 'note: batch_size 2 → 3; dispatcher session S1 (a @ collect) holds this queue and picks only on a land; a pick would admit 1 line(s) now: SendMessage({ to: "agent-9", message: "lines added" }) (`refill` at collect).'
  const toastsOf = async (key: string, run: NonNullable<typeof wfQueue>): Promise<string[]> => {
    wfQueue = run
    toasts.splice(0)
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key })
    await ui.unmount()
    return [...toasts]
  }
  const woken = await toastsOf('window-inc', () => ({ exitCode: 0, stdout: `batch_size 2 → 3  # owner, plan pane\n${nudge}\n`, stderr: '' }))
  const land = await toastsOf('window-inc', () => ({ exitCode: 0, stdout: 'batch_size 2 → 3  # owner, plan pane\n', stderr: '' }))
  const shrunk = await toastsOf('window-dec', () => ({ exitCode: 0, stdout: 'batch_size 2 → 1  # owner, plan pane\n', stderr: '' }))
  const failed = await toastsOf('window-inc', () => ({ exitCode: 1, stdout: '', stderr: `wf-queue: ${'refused '.repeat(30)}\nsecond line\n` }))
  expect(woken).toEqual(['window 2 → 3 · woken'])
  expect(land).toEqual(['window 2 → 3 · next land'])
  expect(shrunk).toEqual(['window 2 → 1'])
  expect(failed).toHaveLength(1)
  expect(failed[0]).toBe('not changed: wf-queue: refused …')
  for (const t of [...woken, ...land, ...shrunk, ...failed]) {
    expect(t).not.toContain('\n')
    expect(t.length).toBeLessThanOrEqual(32)
  }
})

test('two quick presses of `+` step from the press before them: --batch-size 3, then 4', async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  let release = () => {}
  wfQueueGate = new Promise<void>(r => {
    release = r
  })
  const presses = Promise.all([ui.press({ key: 'window-inc' }), ui.press({ key: 'window-inc' })])
  // the first run is held at the gate; give the second press every chance to start its own
  for (let i = 0; i < 40; i++) await $.command.run({ command: 'wf-map', args: '' })
  release()
  await presses
  for (let i = 0; i < 200 && toasts.length < 2; i++) await ui.find({ key: 'window-inc' })
  const sizes = ran.map(r => JSON.parse(r) as { argv: string[] }).filter(r => r.argv[0] === WF_QUEUE).map(r => r.argv[3])
  expect(sizes).toEqual(['3', '4'])
  await ui.unmount()
})

const OWED_ROW = { id: 'D1', agent: 'agent-9', wake: '2026-11-07T10:04:30Z' } as SessionRow

test('wakesOwed names the dispatcher agents the engine owes a dispatch; one already sent, one with no agent, and one with no wake are left out', () => {
  const idle = { id: 'D2', agent: '' } as SessionRow
  const none = { id: 'D3', agent: 'agent-3' } as SessionRow
  expect(wakesOwed([OWED_ROW, idle, { ...idle, wake: 'x' }, none], new Set())).toEqual([{ key: 'D1:2026-11-07T10:04:30Z', agent: 'agent-9' }])
  expect(wakesOwed([OWED_ROW], new Set(['D1:2026-11-07T10:04:30Z']))).toEqual([])
})

test('parseSession reads the wake the engine owes a dispatcher; an empty value is none', () => {
  const owed = JSON.parse(SESSION) as Record<string, unknown>
  const row = (wake: string) => parseSession(JSON.stringify({ ...owed, context: { queue_file: QUEUE, wake_owed: wake } }))!.row!
  expect(row('2026-11-07T10:04:30Z').wake).toBe('2026-11-07T10:04:30Z')
  expect(row('').wake).toBeUndefined()
})

test('a refresh sends `dispatch` to the dispatcher agent whose session carries wake_owed, once per value', async ($, on) => {
  engine(on, true)
  sessionText = JSON.stringify({ ...(JSON.parse(SESSION) as Record<string, unknown>), agent_id: 'agent-owed', context: { queue_file: QUEUE, wake_owed: '2026-11-07T10:04:30Z' } })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(sent).toMatchObject([{ to: 'agent-owed', text: 'dispatch' }])
})

test('the owning conversation delivers dispatcher wakes with the pane closed and its toggle unavailable', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  takenNames.add('wf-plan')
  const session = JSON.parse(SESSION)
  session.agent_id = 'agent-owed'
  session.claude_session_id = 'another-conversation'
  session.context.wake_owed = '2026-11-07T10:04:30Z'
  sessionText = JSON.stringify(session)

  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(sent).toEqual([])

  session.claude_session_id = SID
  sessionText = JSON.stringify(session)
  sessionTouch++
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(sent).toMatchObject([{ to: 'agent-owed', text: 'dispatch' }])
})

test('a cold pane refresh honors a persisted delivered owner wake', async ($, on) => {
  engine(on, true)
  const session = JSON.parse(SESSION)
  session.context.main_wake_owed = { id: 'previous-pane', message: 'spawn the dispatcher' }
  session.context.owner_wake_claimed = 'main:previous-pane'
  sessionText = JSON.stringify(session)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(sent).toEqual([])
  expect(ran.some(request => request.includes('claim-owner-wake'))).toBe(false)
})

test('a restart pickup submits one continuation turn, including after a refused prompt and refresh', async ($, on) => {
  const clock = engine(on, false, undefined, true)!
  const text = 'WORKFLOW SESSIONS PICKED UP\nSendMessage({ to: "child", message: "continue" })\nCall status of wf-root.'
  const actions: string[] = []
  let claimed = false
  let submissions = 0
  submitWake = async () => ++submissions === 1 ? { drop: 'prompt refused' } : {}
  sessionCli = argv => {
    const action = argv[2]!
    expect(argv.slice(3, 5)).toEqual([STATE_DIR, SID])
    if (action === 'claim-pickup-wake' && (claimed || !pickupMarker)) return { exitCode: 0, stdout: '', stderr: '' }
    actions.push(action)
    if (action !== 'claim-pickup-wake') expect(argv[5]).toBe('token')
    if (action === 'claim-pickup-wake') claimed = true
    if (action === 'release-pickup-wake') claimed = false
    if (action === 'confirm-pickup-wake') pickupMarker = undefined
    return { exitCode: 0, stdout: action === 'claim-pickup-wake' ? 'token' : action === 'prepare-pickup-wake' ? text : 'ok', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  pickupMarker = `pickup-wake-${SID}-42`
  await clock.advance(15_000)
  expect(actions).toEqual(['claim-pickup-wake', 'prepare-pickup-wake', 'release-pickup-wake'])
  expect(sent).toEqual([])
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(actions.slice(3)).toEqual(['claim-pickup-wake', 'prepare-pickup-wake', 'confirm-pickup-wake'])
  expect(sent).toEqual([{ to: SID, text }])
})

test('a pane ignores another conversation’s pickup and a claimed pickup with no live sessions', async ($, on) => {
  const clock = engine(on, false, undefined, true)!
  pickupMarker = 'pickup-wake-other-42'
  const actions: string[] = []
  sessionCli = argv => {
    const action = argv[2]!
    actions.push(action)
    return { exitCode: 0, stdout: action === 'claim-pickup-wake' ? 'token' : '', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(actions).toEqual([])
  pickupMarker = `pickup-wake-${SID}-42`
  await clock.advance(15_000)
  expect(actions).toEqual(['claim-pickup-wake', 'prepare-pickup-wake', 'release-pickup-wake'])
  expect(sent).toEqual([])
})

test('a failed release is logged and retried before the next owner send', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  const session = JSON.parse(SESSION)
  session.context.main_wake_owed = { id: 'retry', message: 'spawn the dispatcher' }
  sessionText = JSON.stringify(session)
  let submissions = 0
  submitWake = async () => ++submissions === 1 ? { drop: 'prompt removed before it ran' } : {}
  const actions: string[] = []
  let claimed = false
  let releases = 0
  sessionCli = argv => {
    const action = argv[2]!
    if (action === 'claim-owner-wake') {
      if (claimed || session.context.owner_wake_claimed) return { exitCode: 0, stdout: '', stderr: '' }
      claimed = true
    } else {
      expect(argv.at(-1)).toBe('token')
    }
    actions.push(action)
    if (action === 'release-owner-wake') {
      if (++releases === 1) {
        return { exitCode: 1, stdout: '', stderr: 'session lock unavailable' }
      }
      claimed = false
    }
    if (action === 'confirm-owner-wake') {
      session.context.owner_wake_claimed = 'main:retry'
      sessionText = JSON.stringify(session)
      sessionTouch++
    }
    return { exitCode: 0, stdout: action === 'claim-owner-wake' ? 'token' : 'ok', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.settle()
  expect(actions).toEqual(['claim-owner-wake', 'prepare-owner-wake', 'prepare-owner-wake', 'release-owner-wake'])
  expect(sent).toEqual([])
  await $.command.run({ command: 'wf-plan', args: '' })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.settle()
  expect(logs.join('\n')).toContain('release-owner-wake: Error: session lock unavailable')
  expect(actions, logs.join('\n')).toEqual(['claim-owner-wake', 'prepare-owner-wake', 'prepare-owner-wake', 'release-owner-wake',
    'release-owner-wake', 'claim-owner-wake', 'prepare-owner-wake', 'prepare-owner-wake', 'confirm-owner-wake'])
  expect(sent).toMatchObject([{ to: SID, text: 'spawn the dispatcher\n\nWake ID: retry' }])
})

test('refresh shows an unowned start wake and /wf-window recover sends it once', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  mockWakeTurns($, on)
  const originalQueue = { ...API_QUEUE }
  API_QUEUE.windowWakePending = true
  const actions: string[] = []
  wfQueue = argv => {
    expect(argv.slice(1, 3)).toEqual([QUEUE_FILE, '--window-wake'])
    const action = argv[3]
    if (!action) return { exitCode: 0, stdout: API_QUEUE.windowWakePending
      ? 'note: The queue can admit work. Start a dispatcher session\nwindow_wake_start_unowned legacy-start\n' : '', stderr: '' }
    expect(argv.slice(4)).toEqual(['legacy-start', action === 'recover' ? SID : 'token', ...(action === 'authorize' ? [SID] : [])])
    actions.push(action)
    if (action === 'confirm') API_QUEUE.windowWakePending = false
    return { exitCode: 0, stdout: action === 'recover' ? 'token' : action === 'authorize' ? 'The queue can admit work. Start a dispatcher session' : 'ok', stderr: '' }
  }
  try {
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    await $.command.run({ command: 'wf-plan', args: '' })
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => t.text as string)
    expect(texts).toContain('Dispatcher start pending · /wf-window recover')
    expect(actions).toEqual([])
    expect(sent).toEqual([])

    const reply = await $.command.run({ command: 'wf-window', args: 'recover' })
    expect(reply.text).toBe('Dispatcher start request pending for this conversation.')
    await clock.settle()
    await $.command.run({ command: 'wf-plan', args: '' })
    await $.command.run({ command: 'wf-plan', args: '' })
    expect(actions, logs.join('\n')).toEqual(['recover', 'prepare', 'authorize', 'confirm'])
    expect(sent).toMatchObject([{ to: SID, text: 'The queue can admit work. Start a dispatcher session\n\nWake ID: legacy-start' }])
    await ui.unmount()
  } finally {
    Object.assign(API_QUEUE, originalQueue)
    delete API_QUEUE.windowWakePending
  }
})

test('the sending pane retries a failed start acknowledgment on refresh', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  mockWakeTurns($, on)
  const actions: string[] = []
  let confirmations = 0
  wfQueue = argv => {
    if (argv[2] === '--batch-size') return { exitCode: 0, stdout: 'batch_size 2 → 3\nnote: dispatcher wake pending.\n', stderr: '' }
    expect(argv.slice(1, 3)).toEqual([QUEUE_FILE, '--window-wake'])
    const action = argv[3]
    if (!action) return { exitCode: 0, stdout: 'note: The queue can admit work. Start a dispatcher session\nwindow_wake_start start-id\n', stderr: '' }
    expect(argv.slice(4)).toEqual(['start-id', action === 'claim' ? SID : 'token', ...(action === 'authorize' ? [SID] : [])])
    actions.push(action)
    if (action === 'confirm' && ++confirmations === 1)
      return { exitCode: 1, stdout: '', stderr: 'queue lock unavailable' }
    return { exitCode: 0, stdout: action === 'claim' ? 'token' : action === 'authorize' ? 'The queue can admit work. Start a dispatcher session' : 'ok', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  const window = await $.command.run({ command: 'wf-window', args: '3' })
  expect(window.text).toContain('Dispatcher wake pending')
  await clock.settle()
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(logs.join('\n')).toContain('confirm: Error: queue lock unavailable')
  expect(actions).toEqual(['claim', 'prepare', 'authorize', 'confirm', 'confirm'])
  expect(sent).toMatchObject([{ to: SID, text: 'The queue can admit work. Start a dispatcher session\n\nWake ID: start-id' }])
})

for (const source of ['window raise', 'queue_add', 'parent_answer']) {
  test(`an ended dispatcher's queued ${source} wake falls back to main if its session never moves`, async ($, on) => {
    const clock = engine(on, true, undefined, true)!
    const session = JSON.parse(SESSION)
    session.agent_id = 'agent-ended'
    session.stack[0].current_state = 'collect'
    sessionText = JSON.stringify(session)
    const wake = source === 'window raise' ? 'window-refill:raised' : source === 'parent_answer' ? 'answer:reply' : 'queue-added'
    const publishWake = () => {
      session.context.wake_owed = wake
      sessionText = JSON.stringify(session)
      sessionTouch++
    }
    if (source === 'window raise') {
      wfQueue = argv => {
        if (argv.includes('--batch-size'))
          return { exitCode: 0, stdout: 'batch_size 2 → 3\nnote: dispatcher wake pending.\n', stderr: '' }
        publishWake()
        return { exitCode: 0, stdout: '', stderr: '' }
      }
    }
    // The host queues the message and reports success, but the ended agent never runs.
    endedAgent = session.agent_id
    let prepared = false
    let expired = false
    const confirmed: string[] = []
    sessionCli = argv => {
      const [, , action, , , , key] = argv
      let stdout = 'ok'
      if (action === 'claim-owner-wake') {
        stdout = confirmed.includes(key!) || (prepared && !expired) ? '' :
          prepared && key === `agent:${wake}` ? 'fallback' : 'token'
      }
      if (action === 'prepare-owner-wake' && key === `agent:${wake}`) prepared = true
      if (action === 'release-owner-wake') prepared = false
      if (action === 'confirm-owner-wake') confirmed.push(key!)
      return { exitCode: 0, stdout, stderr: '' }
    }
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    await clock.settle()
    if (source === 'window raise') {
      const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
      await ui.press({ key: 'window-inc' })
    } else {
      publishWake()
      await clock.advance(15_000)
    }
    const message = source === 'window raise' ? 'lines added' : 'dispatch'
    expect(sent).toMatchObject([{ to: 'agent-ended', text: message }])

    expired = true
    await clock.advance(45_000)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ to: SID })
    expect((sent[1] as { text: string }).text).toContain(`SendMessage({ to: "agent-ended", message: "${message}" })`)
    expect(confirmed).toEqual([`agent-main:${wake}`])
  })
}

test('a gone nested dispatcher’s owed wake asks main to link and wake its replacement once', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  missingRecipient = 'agent-gone'
  const session = JSON.parse(SESSION)
  session.stack = [
    { workflow: 'entry', current_state: 'run_project_sub' },
    { ...session.stack[0], dispatcher: { call: 'DRIVER handoff', agent_id: missingRecipient } },
  ]
  session.active_frame = 1
  delete session.agent_id
  session.context = { queue_file: QUEUE, wake_owed: '2026-11-07T10:04:31Z' }
  sessionText = JSON.stringify(session)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'wf-plan', args: '' })
  await clock.settle()
  await $.command.run({ command: 'wf-plan', args: '' })
  expect(sent).toHaveLength(2)
  expect(sent[0]).toMatchObject({ to: 'agent-gone', text: 'dispatch' })
  expect(sent[1]).toMatchObject({ to: SID })
  expect((sent[1] as { text: string }).text).toContain('status({ session_id: "wf-root", key: "dispatcher_call" })')
  expect((sent[1] as { text: string }).text).toContain('Once link_agent succeeds, send it `continue`.')
  expect((sent[1] as { text: string }).text).toContain('Wake ID: wf-root:2026-11-07T10:04:31Z')
})


test('refresh recovers an owner wake after reload cancels its scheduled delivery', async ($, on) => {
  let cancelTimer = true
  const clock = engine(on, true, undefined, true, undefined, () => cancelTimer)!
  const session = JSON.parse(SESSION)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()

  session.context.main_wake_owed = { id: 'reloaded-owner', message: 'refill the dispatcher' }
  sessionText = JSON.stringify(session)
  sessionTouch++
  let claimed = false
  const actions: string[] = []
  sessionCli = argv => {
    const action = argv[2]!
    if (action === 'claim-owner-wake' && claimed) return { exitCode: 0, stdout: '', stderr: '' }
    actions.push(action)
    claimed = true
    return { exitCode: 0, stdout: action === 'claim-owner-wake' ? 'token' : 'ok', stderr: '' }
  }

  await clock.advance(15_000)
  expect(actions).toEqual([])
  expect(sent).toEqual([])
  cancelTimer = false

  const active = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  let submissions = 0
  submitWake = async () => {
    submissions++
    started.resolve()
    await active.promise
    return {}
  }
  await clock.advance(15_000)
  await started.promise
  await clock.advance(15_000)
  expect(submissions).toBe(1)
  expect(actions).toEqual(['claim-owner-wake', 'prepare-owner-wake', 'prepare-owner-wake'])
  active.resolve()
  await clock.settle()
  expect(actions).toEqual(['claim-owner-wake', 'prepare-owner-wake', 'prepare-owner-wake', 'confirm-owner-wake'])
  expect(sent).toMatchObject([{ to: SID, text: 'refill the dispatcher\n\nWake ID: reloaded-owner' }])
})

/** The engine's record of a hand-back on the dispatching session, as `context.handbacks` holds it. */
const handbackRecord = (id: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ id, kind: 'OWED', at: '2026-11-07T10:04:00Z', text, ...extra })

/** What `prepare-handback` answers for `argv`: the one line the engine makes of that record. */
const handbackLineReply = (argv: string[]) => `ok\nline of ${argv[6]}`

test('ENG-PANE-DRAWS-PLUGIN-HANDBACK-COMPACT: the hand-backs pending together go as one prompt of one line each, each claimed and confirmed by its own id', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const session = JSON.parse(SESSION)
  session.context.handbacks = [
    handbackRecord('NEEDS-PARENT:t:ask:1', 'NEEDS-PARENT task=T session=t question=look'),
    handbackRecord('OWED:HELD', 'OWED task=HELD'),
    handbackRecord('OWED:A', 'OWED task=A status=done sha=abc1234: tell sibling'),
  ]
  sessionText = JSON.stringify(session)
  sessionTouch++
  const calls: string[] = []
  sessionCli = argv => {
    const action = argv[2]!
    if (!action.endsWith('-handback')) return { exitCode: 0, stdout: 'ok', stderr: '' }
    calls.push(`${action}:${argv[6]}`)
    if (action === 'confirm-handback') {
      const at = session.context.handbacks.findIndex((h: any) => h.id === argv[6])
      session.context.handbacks[at].acked = '2026-11-07T10:06:00Z'
      sessionText = JSON.stringify(session)
      sessionTouch++
    }
    // the middle one is held by another pane: it stays out of the prompt
    const stdout = action === 'claim-handback' ? (argv[6] === 'OWED:HELD' ? '' : `token-${argv[6]}`)
      : action === 'prepare-handback' ? handbackLineReply(argv) : 'ok'
    return { exitCode: 0, stdout, stderr: '' }
  }
  await clock.advance(15_000)
  await clock.settle()
  expect(sent).toHaveLength(1)
  expect(sent[0]).toMatchObject({ to: SID, text: 'line of NEEDS-PARENT:t:ask:1\nline of OWED:A' })
  expect(calls).toEqual([
    'claim-handback:NEEDS-PARENT:t:ask:1', 'claim-handback:OWED:HELD', 'claim-handback:OWED:A',
    'prepare-handback:NEEDS-PARENT:t:ask:1', 'prepare-handback:OWED:A',
    'confirm-handback:NEEDS-PARENT:t:ask:1', 'confirm-handback:OWED:A',
  ])
})

test('ENG-HANDBACK-ENGINE-RECORD: a recorded hand-back reaches main once through claim, prepare and confirm, and is not sent again', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const session = JSON.parse(SESSION)
  session.context.handbacks = [
    handbackRecord('OWED:A', 'OWED task=A status=done sha=abc1234: tell sibling'),
    handbackRecord('OWED:B', 'OWED task=B status=done sha=def5678: tell other', { acked: '2026-11-07T10:05:00Z' }),
  ]
  sessionText = JSON.stringify(session)
  sessionTouch++
  const calls: string[][] = []
  let acked = false
  sessionCli = argv => {
    if (!argv[2]!.endsWith('-handback')) return { exitCode: 0, stdout: 'ok', stderr: '' }
    calls.push(argv.slice(2))
    if (argv[2] === 'confirm-handback') acked = true
    const claimedAgain = argv[2] === 'claim-handback' && acked
    const stdout = claimedAgain ? '' : argv[2] === 'claim-handback' ? 'token' : argv[2] === 'prepare-handback' ? handbackLineReply(argv) : 'ok'
    return { exitCode: 0, stdout, stderr: '' }
  }
  await clock.advance(15_000)
  await clock.settle()
  expect(calls.map(c => c[0])).toEqual(['claim-handback', 'prepare-handback', 'confirm-handback'])
  for (const c of calls) expect(c.slice(1, 5)).toEqual([STATE_DIR, SID, 'wf-root', 'OWED:A'])
  expect(calls[2]![5]).toBe('token')
  expect(sent).toMatchObject([{ to: SID, text: 'line of OWED:A' }])
  // the acknowledged record B is never listed, and A, now acknowledged by the engine, is not sent again
  session.context.handbacks[0].acked = '2026-11-07T10:06:00Z'
  sessionText = JSON.stringify(session)
  sessionTouch++
  await clock.advance(15_000)
  await clock.advance(15_000)
  expect(sent).toHaveLength(1)
  expect(calls).toHaveLength(3)
})

test('ENG-HANDBACK-ENGINE-RECORD: a hand-back the host refused stays recorded and is delivered again; a claim held elsewhere sends nothing', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const session = JSON.parse(SESSION)
  session.context.handbacks = [handbackRecord('LESSONS:1', 'LESSONS lands=2')]
  sessionText = JSON.stringify(session)
  sessionTouch++
  const actions: string[] = []
  let held = true
  sessionCli = argv => {
    const action = argv[2]!
    if (!action.endsWith('-handback')) return { exitCode: 0, stdout: 'ok', stderr: '' }
    actions.push(action)
    if (action === 'claim-handback') return { exitCode: 0, stdout: held ? '' : 'token', stderr: '' }
    return { exitCode: 0, stdout: action === 'prepare-handback' ? handbackLineReply(argv) : 'ok', stderr: '' }
  }
  await clock.advance(15_000)
  expect(actions).toEqual(['claim-handback'])
  expect(sent).toEqual([])
  held = false
  let submissions = 0
  submitWake = async () => ++submissions === 1 ? { drop: 'prompt refused' } : {}
  await clock.advance(15_000)
  await clock.settle()
  expect(actions.slice(1)).toEqual(['claim-handback', 'prepare-handback', 'release-handback'])
  expect(sent).toEqual([])
  await clock.advance(15_000)
  await clock.settle()
  expect(actions.slice(4)).toEqual(['claim-handback', 'prepare-handback', 'confirm-handback'])
  expect(sent).toMatchObject([{ to: SID, text: 'line of LESSONS:1' }])
})

test('ENG-HANDBACK-ENGINE-RECORD: a pane reloaded over one unacknowledged record (a dead holder\'s claim) and one acknowledged record delivers only the first, once', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  // the records are on disk before this module instance starts: a cold pane over what an earlier one left
  const session = JSON.parse(SESSION)
  const deadClaim = { token: 'old', pid: 1, at: 1, sent: true }
  session.context.handbacks = [
    handbackRecord('AWAITING:t:1', 'AWAITING task=T session=t question=look', { claim: deadClaim }),
    handbackRecord('OWED:Z', 'OWED task=Z', { acked: '2026-11-07T10:05:00Z' }),
  ]
  sessionText = JSON.stringify(session)
  const asked: string[] = []
  sessionCli = argv => {
    const action = argv[2]!
    if (!action.endsWith('-handback')) return { exitCode: 0, stdout: 'ok', stderr: '' }
    asked.push(`${action}:${argv[6]}`)
    if (action === 'confirm-handback') {
      session.context.handbacks[0] = { ...session.context.handbacks[0], acked: '2026-11-07T10:06:00Z', claim: undefined }
      sessionText = JSON.stringify(session)
      sessionTouch++
    }
    return { exitCode: 0, stdout: action === 'claim-handback' ? 'token' : action === 'prepare-handback' ? handbackLineReply(argv) : 'ok', stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  // the first refresh of the cold pane takes the record the dead holder left; later refreshes find it acknowledged
  for (let i = 0; i < 4; i++) await clock.advance(15_000)
  expect(asked).toEqual(['claim-handback:AWAITING:t:1', 'prepare-handback:AWAITING:t:1', 'confirm-handback:AWAITING:t:1'])
  expect(sent).toMatchObject([{ to: SID, text: 'line of AWAITING:t:1' }])
})

test('ENG-HANDBACK-ENGINE-RECORD: a hand-back of a suspended session is not delivered', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const session = JSON.parse(SESSION)
  session.context.handbacks = [handbackRecord('OWED:A', 'OWED task=A')]
  session.suspended_at = '2026-11-07T10:00:00Z'
  sessionText = JSON.stringify(session)
  sessionTouch++
  const actions: string[] = []
  sessionCli = argv => {
    actions.push(argv[2]!)
    return { exitCode: 0, stdout: 'ok', stderr: '' }
  }
  await clock.advance(15_000)
  await clock.settle()
  expect(actions.filter(a => a.endsWith('-handback'))).toEqual([])
  expect(sent).toEqual([])
})

test('lowering the window to zero while a start prompt waits prevents dispatcher-start instructions', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  mockWakeTurns($, on)
  const originalQueue = { ...API_QUEUE }
  API_QUEUE.batchSize = 0
  const actions: string[] = []
  const idle = Promise.withResolvers<void>()
  const queued = Promise.withResolvers<string>()
  submitWake = async text => {
    queued.resolve(text)
    await idle.promise
    return {}
  }
  wfQueue = argv => {
    if (argv[2] === '--batch-size') {
      API_QUEUE.batchSize = Number(argv[3])
      return { exitCode: 0, stderr: '', stdout: API_QUEUE.batchSize
        ? 'batch_size 0 → 1\nnote: dispatcher wake pending.\n' : 'batch_size 1 → 0\n' }
    }
    const action = argv[3]
    if (action) actions.push(action)
    const stdout = {
      claim: 'token',
      prepare: 'ok',
      authorize: API_QUEUE.batchSize ? 'The queue can admit work. Start a dispatcher session' : '',
      release: '',
    }[action as string] ?? 'note: The queue can admit work. Start a dispatcher session\nwindow_wake_start busy-start\n'
    return { exitCode: 0, stderr: '', stdout }
  }

  try {
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
    await $.command.run({ command: 'wf-window', args: '1' })
    await clock.settle()
    const prompt = await queued.promise
    expect(actions).toEqual(['claim', 'prepare'])
    await $.command.run({ command: 'wf-window', args: '0' })
    expect(API_QUEUE.batchSize).toBe(0)
    idle.resolve()
    await clock.settle()
    expect(prompt).not.toContain('Start a dispatcher session')
    expect(actions).toEqual(['claim', 'prepare', 'authorize', 'release'])
    expect(sent).toEqual([])
  } finally {
    idle.resolve()
    Object.assign(API_QUEUE, originalQueue)
  }
})


test('exposes an explicit question wake even with a linked agent', () => {
  const base = { session_id: 'p', claude_session_id: 'owner', agent_id: 'driver', stack: [{ workflow: 'batch', current_state: 'collect' }], context: { main_wake_owed: { id: 'wake', message: 'question' } } }
  expect(parseSession(JSON.stringify(base))?.row?.mainWake).toBeUndefined()
  base.context.main_wake_owed = { ...base.context.main_wake_owed, allowAgent: true } as typeof base.context.main_wake_owed
  expect(parseSession(JSON.stringify(base))?.row?.mainWake).toEqual({ id: 'wake', message: 'question' })
})

/** An `awaiting` line of the engine's /api/queue answer; `answered` marks the owner's answer as recorded. */
const owedWait = (id: string, since: string, question = 'Which route?\nsecond line', answered = false) => ({
  ...TREE_BASE, id, status: 'awaiting', admitOrder: undefined, reason: undefined,
  humanWait: { since, session: `s-${id}`, state: 'ask', question, show: [], ...(answered ? { answered: 'a', route: 'ok' } : {}) },
})
const answerWith = (...lines: object[]) => {
  queueReply = { status: 200, text: JSON.stringify({ ...API_QUEUE, lines: [...API_QUEUE.lines, ...lines] }) }
}
const noticeRuns = (action: string) => ran.filter(r => r.includes(`"${action}-owner-notice"`)).length
const SINCE = '2026-11-07T10:03:00Z'

test('ENG-PANE-OWNER-NOTIFY: one new owner wait raises one notification with the task id and the question\'s first line; refreshes raise none and ask no record', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  answerWith(owedWait('ASK-1', SINCE))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(notices).toEqual([{ text: 'ASK-1: Which route?', title: 'Awaiting you' }])
  // the pane log pairs the awaiting mark with the notification: the wait was marked 2 minutes before the pane's clock
  expect(logs.filter(l => l.includes('owner notify ASK-1'))).toEqual(['plan pane owner notify ASK-1: awaiting marked 2026-11-07T10:03:00.000Z, notified 2026-11-07T10:05:00.000Z (120 s after the mark)'])
  await clock.advance(15000)
  await clock.advance(15000)
  expect(notices).toHaveLength(1)
  expect(noticeRuns('claim')).toBe(1)
  await clock.settle()
})

test('ENG-PANE-OWNER-NOTIFY: a wait already announced (by a restarted module or a second window) raises nothing; a later wait of the same line is new', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  // another pane took the record of this wait before this one read the queue
  noticeRecords.add(`ASK-2|s-ASK-2|${Date.parse(SINCE)}`)
  answerWith(owedWait('ASK-2', SINCE))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(15000)
  expect(notices).toEqual([])
  expect(noticeRuns('claim')).toBe(1)
  // the same line waits again later: a new wait start, a new notification
  answerWith(owedWait('ASK-2', '2026-11-07T10:06:00Z', 'Again?'))
  await clock.advance(15000)
  expect(notices).toEqual([{ text: 'ASK-2: Again?', title: 'Awaiting you' }])
  await clock.settle()
})

test('ENG-PANE-OWNER-NOTIFY: an answered wait and a wait that was left never notify', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  answerWith(owedWait('ASK-3', SINCE, 'Answered?', true), { ...TREE_BASE, id: 'ASK-4', status: 'pending' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(15000)
  expect(notices).toEqual([])
  expect(noticeRuns('claim')).toBe(0)
  // a wait answered before the next refresh: announced once while open, silent once answered
  answerWith(owedWait('ASK-5', SINCE))
  await clock.advance(15000)
  answerWith(owedWait('ASK-5', SINCE, 'Which route?\nsecond line', true))
  await clock.advance(15000)
  answerWith()
  await clock.advance(15000)
  expect(notices.map(n => n.text)).toEqual(['ASK-5: Which route?'])
  await clock.settle()
})

test('ENG-PANE-OWNER-NOTIFY: a notification the host could not raise is asked again only when it may succeed', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  answerWith(owedWait('ASK-6', SINCE))
  noticeAnswer = { isSent: false, reason: 'no-surface' }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  // no surface yet: the record is released and the next refresh tries again
  expect(noticeRecords.size).toBe(0)
  noticeAnswer = { isSent: true, channel: 'client' }
  await clock.advance(15000)
  expect(notices).toHaveLength(2)
  expect(noticeRecords.size).toBe(1)
  // a person who turned notifications off: the wait stays recorded, no retry every refresh
  answerWith(owedWait('ASK-7', SINCE))
  noticeAnswer = { isSent: false, reason: 'disabled' }
  await clock.advance(15000)
  await clock.advance(15000)
  expect(notices.filter(n => n.text.startsWith('ASK-7'))).toHaveLength(1)
  expect(logs.some(l => l.includes('ASK-7: not sent (disabled)'))).toBe(true)
  await clock.settle()
})

test('ENG-PANE-OWNER-NOTIFY: a long first line reaches the host whole, the routes it ends with included; only the first line is sent', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  const first = `owner_look: compare the preview at /Users/axg/dev/claude/.wt/mcp-workflow-engine/ENG-SOME-LONG-SLICE-NAME-FOR-A-WORKTREE/preview and answer ${'because the details matter, '.repeat(6)}go to land, fix to send it back with your words, close to block it`
  expect(first.length).toBeGreaterThan(248)
  answerWith(owedWait('ASK-8', SINCE, `${first}\nsecond line`))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(notices).toEqual([{ text: `ASK-8: ${first}`, title: 'Awaiting you' }])
  await clock.settle()
})

test('ENG-PANE-NOTIFY-KEY-OVER-64: a 44-character queue id raises one notification whose key fits the host rule, the same for the same wait', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  const id = `ENG-${'A'.repeat(40)}`
  answerWith(owedWait(id, SINCE))
  // no surface yet: the next refresh asks again, under the key of the same wait
  noticeAnswer = { isSent: false, reason: 'no-surface' }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  noticeAnswer = { isSent: true, channel: 'client' }
  await clock.advance(15000)
  await clock.advance(15000)
  expect(noticeKeys).toHaveLength(2)
  expect(noticeKeys[1]).toBe(noticeKeys[0])
  expect(noticeKeys[0]).toMatch(/^awaiting:ENG-A[!-~]*$/)
  expect(noticeKeys[0]!.length).toBeLessThanOrEqual(64)
  expect(logs.filter(l => l.includes(`owner notify ${id}`) && l.includes('Error'))).toEqual([])
  // a later wait of the same line, and another line that shares the readable part, get keys of their own
  answerWith(owedWait(id, '2026-11-07T10:06:00Z'), owedWait(`${id.slice(0, -1)}B`, SINCE))
  await clock.advance(15000)
  expect(noticeKeys).toHaveLength(4)
  expect(new Set(noticeKeys.slice(1)).size).toBe(3)
  await clock.settle()
})

test('ENG-PANE-NOTIFY-KEY-OVER-64: a notify that throws is tried and logged once over several refreshes', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  noticeAnswer = new Error('notify refused')
  answerWith(owedWait('ASK-9', SINCE))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await clock.advance(15000)
  await clock.advance(15000)
  expect(noticeKeys).toHaveLength(1)
  expect(logs.filter(l => l.includes('owner notify ASK-9'))).toHaveLength(1)
  // the durable record stays: a restarted module or a second window does not repeat the failure
  expect(noticeRecords.size).toBe(1)
  expect(noticeRuns('release')).toBe(0)
  await clock.settle()
})

test('module mode: a driver of a session the workflow module drives reports to the module, any other agent to main', async ($, on) => {
  const clock = engine(on, true, undefined, true)!
  on('agent.report', (_: unknown, e: { text: string }) => ({ text: e.text }))
  const root = JSON.parse(SESSION)
  root.agent_id = 'workflow-module'
  root.stack[0].current_state = 'collect'
  sessionText = JSON.stringify(root)
  childText = JSON.stringify({
    session_id: 'wf-child',
    parent_session_id: 'wf-root',
    claude_session_id: SID,
    started_at: '2026-11-07T10:01:00Z',
    agent_id: 'a1b2c3d4e5f60718',
    context: { task: 'T1' },
    stack: [{ workflow: 'batch-task', current_state: 'work', state_visits: { work: 1 } }],
    history: [],
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const provider = { plugin: 'workflow', tier: 'plugin' } as const
  const mine = await $.agent.report({ agentId: 'a1b2c3d4e5f60718', subagentType: 'workflow:driver', provider, status: 'completed', text: 'LANDED T1 abc1234' })
  expect(mine).toEqual({ consumed: 'the workflow module drives this task' })
  expect(logs.some(l => l.includes('driver a1b2c3d4e5f60718 completed: LANDED T1 abc1234'))).toBe(true)
  const other = await $.agent.report({ agentId: 'a9999999999999999', subagentType: 'general-purpose', provider, status: 'completed', text: 'done' })
  expect(other).toMatchObject({ text: 'done' })
  await clock.settle()
})

// the dashboard's port may be held by an older server than the one this conversation's sessions are written by
const oldEngineNotices = async ($: any) => (await paneTexts($, 140)).filter(t => /old engine process/.test(t))

test('an answer of an older build than this conversation\'s engine is said to be one, with that process\'s pid and start', async ($, on) => {
  engine(on, true)
  sessionText = JSON.stringify({ ...JSON.parse(SESSION), engine_build: { version: '1.0.0', built: 2000, pid: 1, started: '2026-11-07T09:30:00Z' } })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(await oldEngineNotices($)).toEqual([expect.stringMatching(/^Queue from an old engine process \(pid 4242, since 07\.11 \d\d:00\)/)])
})

test('an answer of the same or a newer build draws no old engine line', async ($, on) => {
  engine(on, true)
  sessionText = JSON.stringify({ ...JSON.parse(SESSION), engine_build: { version: '1.0.0', built: 1000, pid: 1, started: '2026-11-07T09:30:00Z' } })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(await oldEngineNotices($)).toEqual([])
})

test('an answer naming no build is said to come from an old engine, the port\'s listener named by lsof and ps', async ($, on) => {
  engine(on, true)
  queueReply = { status: 200, text: JSON.stringify({ ...API_QUEUE, engine: undefined }) }
  portListener = true
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect(await oldEngineNotices($)).toEqual([expect.stringMatching(/pid 58844, since 05\.11 20:12\)/)])
})

// ENG-CLOUD-WINDOW-PANE: the cloud window of `cloud_slots:` is a group of its own, and no trace of it exists without the key
const runningRow = API_QUEUE.lines.find(l => l.id === 'RUN-1')!
const inCloud = (id: string) => ({ ...runningRow, id, afterIds: [], window: 'cloud' })
const cloudQueue = (cloudSlots: number | undefined, ids: string[]) => ({
  ...API_QUEUE,
  ...(cloudSlots === undefined ? {} : { cloudSlots }),
  lines: [...API_QUEUE.lines, ...ids.map(inCloud)],
})
const snapshotOf = (api: Parameters<typeof queueView>[1]) =>
  ({ at: 0, sessions: [{ id: 'S', parent: '', workflow: 'batch', state: 'dispatch', tag: '', since: 0 }], queue: queueView(API_QUEUE.file, api), lands: [], recent: 0, days: {}, error: '' }) as unknown as Snapshot
const planOf = (snapshot: Snapshot) => paneTree({ snapshot, tab: 'plan', expanded: '', folded: [], now: 0, columns: 100, rows: 40, poolCounts: null, pool: null })
const buttonKeys = (n: PaneNode) => elements(n).flatMap(e => (e.el === 'button' ? [e.key] : []))
const wfRunsNow = () => ran.map(r => JSON.parse(r) as { argv: string[] }).filter(r => r.argv[0] === WF_QUEUE).map(r => r.argv.slice(1))

test('a queue with no cloud_slots draws no cloud group, button or word in the pane and the band', () => {
  const snapshot = snapshotOf(API_QUEUE)
  expect(snapshot.queue!.cloud).toBeUndefined()
  for (const tree of [planOf(snapshot), statusBandTree(snapshot)!]) {
    expect(nodeText(tree)).not.toMatch(/cloud/i)
    expect(buttonKeys(tree).filter(k => k.includes('cloud'))).toEqual([])
  }
})

test('the Cloud group counts its own lines beside Running, which leaves them out; the band does the same', () => {
  const snapshot = snapshotOf(cloudQueue(3, ['CLOUD-1', 'CLOUD-2']))
  expect(snapshot.queue!.running.map(l => l.id)).toEqual(['RUN-1'])
  expect(snapshot.queue!.cloud!.running.map(l => l.id)).toEqual(['CLOUD-1', 'CLOUD-2'])
  const tree = planOf(snapshot)
  const text = nodeText(tree)
  expect(text).toContain('▶ Running 1 / 2')
  expect(text).toContain('Cloud 2 / 3')
  expect(text.indexOf('CLOUD-1')).toBeGreaterThan(text.indexOf('Cloud 2 / 3'))
  expect(text).toMatch(/CLOUD-1 {2}in the cloud/)
  expect(buttonKeys(tree)).toEqual(expect.arrayContaining(['fold-cloud', 'cloud-dec', 'cloud-inc']))
  expect(nodeText(statusBandTree(snapshot)!)).toContain('▶ 1 / 2 · Cloud 2 / 3 · ')
})

test('a cloud line has the link of its session, or why none is started yet', () => {
  const session = 'https://claude.ai/code/session_01AbCdEfGh'
  const api = cloudQueue(3, ['CLOUD-1', 'CLOUD-2'])
  const more: Record<string, object> = { 'CLOUD-1': { cloudSession: session }, 'CLOUD-2': { cloudWait: 'push main first' } }
  const tree = planOf(snapshotOf({ ...api, lines: api.lines.map(l => ({ ...l, ...more[l.id] })) }))
  expect(nodeText(tree)).toMatch(/CLOUD-1 {2}in the cloud {2}session ↗/)
  expect(nodeText(tree)).toMatch(/CLOUD-2 {2}waits: push main first/)
  expect(elements(tree).flatMap(e => (e.el === 'link' && e.label === 'session ↗' ? [e.href] : []))).toEqual([session])
})

// ENG-CLOUD-STEP-STATUS: a cloud row reads like a local one
test('a cloud line shows the step its session told, its age, round and gate row, and a silence past the state\'s limit', () => {
  const api = cloudQueue(3, ['CLOUD-1', 'CLOUD-2', 'CLOUD-3'])
  const MIN = 60000
  const now = 100 * MIN
  const step = { step: 'gate › suite', since: new Date(now - 12 * MIN).toISOString() }
  const more: Record<string, object> = {
    'CLOUD-1': { cloudStep: { ...step, round: 2, gate: 'gate corpus' }, cloudSession: 'https://claude.ai/code/session_01AbCdEfGh' },
    'CLOUD-2': { cloudStep: { ...step, silentSince: new Date(now - 95 * MIN).toISOString() } },
    'CLOUD-3': { cloudStep: step, cloudWait: 'past its limit' },
  }
  const snapshot = snapshotOf({ ...api, lines: api.lines.map(l => ({ ...l, ...more[l.id] })) })
  const draw = (columns: number) => paneTree({ snapshot, tab: 'plan', expanded: '', folded: [], now, columns, rows: 60, poolCounts: null, pool: null })
  const wide = nodeText(draw(140))
  expect(wide).toMatch(/CLOUD-1 {2}gate › suite 12m · round 2 · gate corpus {2}session ↗/)
  const toldAt = new Date(now - 95 * MIN)
  const silent = `⚠ silent since ${[toldAt.getHours(), toldAt.getMinutes()].map(n => String(n).padStart(2, '0')).join(':')}`
  expect(wide).toContain(`CLOUD-2  gate › suite 12m · ${silent}`)
  expect(wide).toMatch(/CLOUD-3 {2}waits: past its limit/)
  expect(elements(draw(140)).filter(e => e.el === 'text' && e.props.color === 'warning').map(nodeText).filter(t => t.includes('silent'))).toEqual([` · ${silent}`])
  // too narrow for one line: the round and the gate row are cut first, the age and the silence never
  const narrow = nodeText(draw(44))
  expect(narrow).toContain('gate › suite 12m · rou')
  expect(narrow).not.toContain('gate corpus')
  expect(narrow).toContain(silent)
  // another day than now's: its date goes before the time
  expect(momentOf(new Date(2026, 0, 2, 3, 4).getTime(), new Date(2026, 0, 3, 3, 4).getTime())).toBe('02.01 03:04')
})

// ENG-CLOUD-QUESTIONS-BOTH-WAYS
test('a cloud line whose session waits for an answer says whose, at any width', () => {
  const api = cloudQueue(3, ['CLOUD-1'])
  const cloudStep = { step: 'look', since: new Date(0).toISOString(), round: 2, gate: 'gate corpus', asks: 'asks you' }
  const snapshot = snapshotOf({ ...api, lines: api.lines.map(l => (l.id === 'CLOUD-1' ? { ...l, cloudStep } : l)) })
  const draw = (columns: number) => paneTree({ snapshot, tab: 'plan', expanded: '', folded: [], now: 12 * 60000, columns, rows: 60, poolCounts: null, pool: null })
  expect(nodeText(draw(140))).toMatch(/CLOUD-1 {2}look 12m · round 2 · gate corpus · ⏸ asks you/)
  expect(nodeText(draw(30))).toContain('⏸ asks you')
})

test('a paused cloud window draws its zero; a line still held once the key is gone is counted with no limit and no button', () => {
  expect(nodeText(planOf(snapshotOf(cloudQueue(0, []))))).toContain('Cloud 0 / 0')
  const held = planOf(snapshotOf(cloudQueue(undefined, ['CLOUD-1'])))
  expect(nodeText(held)).toContain('▶ Running 1 / 2')
  expect(nodeText(held)).toContain('▾ Cloud 1')
  expect(nodeText(held)).not.toContain('Cloud 1 /')
  expect(buttonKeys(held)).not.toContain('cloud-inc')
})

test('with cloud_slots the Cloud buttons and /wf-window cloud set the key through wf-queue', async ($, on) => {
  engine(on, true)
  const answer = (slots: number) => ({ status: 200, text: JSON.stringify(cloudQueue(slots, ['CLOUD-1'])) })
  queueReply = answer(3)
  // the queue the pane re-reads holds what the write before it left
  wfQueue = argv => {
    const to = Number(argv.at(-1)!.split('=')[1])
    queueReply = answer(to)
    return { exitCode: 0, stdout: `cloud_slots → ${to}\n`, stderr: '' }
  }
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'wf-window', args: '' })).text).toBe('batch_size 2, reserve_slots 0 (running 1), cloud_slots 3, in the cloud 1')
  expect((await $.command.run({ command: 'wf-window', args: 'cloud' })).text).toBe('cloud_slots 3 (in the cloud 1)')
  expect((await $.command.run({ command: 'wf-window', args: 'cloud x' })).text).toContain('cloud N: N is a whole number ≥ 0')
  expect(wfRunsNow()).toEqual([])
  const set = await $.command.run({ command: 'wf-window', args: 'cloud 5' })
  expect(set.text).toBe('cloud_slots → 5')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'cloud-inc' })
  await ui.press({ key: 'cloud-dec' })
  await ui.unmount()
  expect(wfRunsNow().map(a => a.slice(1))).toEqual([['--header-set', 'cloud_slots=5'], ['--header-set', 'cloud_slots=6'], ['--header-set', 'cloud_slots=5']])
  expect(toasts).toEqual(['cloud 5 → 6', 'cloud 6 → 5'])
  expect(sent).toEqual([])
})

test('a cloud_slots write whose fill failed says so', async ($, on) => {
  engine(on, true)
  queueReply = { status: 200, text: JSON.stringify(cloudQueue(1, [])) }
  wfQueue = () => ({ exitCode: 0, stdout: 'cloud_slots 1 → 2\nnote: the cloud window was not filled: locked; the next pick fills it\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'wf-window', args: 'cloud 2' })).text).toContain('the cloud window was not filled: locked')
})

test('without cloud_slots `/wf-window cloud N` is the ordinary bad N, runs nothing, and no hint or description names the cloud', async ($, on) => {
  engine(on, true)
  wfQueue = () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ command: 'wf-window', args: 'cloud 3' })).text).toBe('/wf-window N: N is a whole number ≥ 0, not "cloud 3".')
  expect((await $.command.run({ command: 'wf-window', args: '' })).text).toBe('batch_size 2, reserve_slots 0 (running 1)')
  expect(wfRunsNow()).toEqual([])
  expect(registered.join(' ')).not.toMatch(/cloud/i)
})
