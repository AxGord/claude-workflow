import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { AgentSeen, AwaitingLine, BlockedLine, DaySpend, FailedLine, FailedSpend, Land, PoolCounts, PoolLine, PoolState, PoolView, QueueLine, QueueView, SessionRow, Snapshot, View } from '../types'
import { age, awaitedOf, awaitRowToggled, dayOf, DASHBOARD, endLine, FAILED_DAYS, foldFlipped, handBackLine, LAND_DAYS, landDayToggled, movesLine, PANE_TITLE, paneTree, roleOfRow, spawnLine, stagesOfState, statusBandTree, stepped, TONE, two } from './pane-view'
import type { Move, PaneAction, PaneEl, PaneNode } from './pane-view'
import { MODULE_DISPATCHER_ID, continueText, driverEnded, moduleMemory, modulePass, stoppedByUser, wakeDrivers } from './module-dispatch'
import type { DriverSpawn, ModuleIO } from './module-dispatch'

const PANE = 'workflow-plan'
const PERIOD_MS = 15000
/** A state file untouched this long is a finished or abandoned session: not read. */
const STALE_MS = 3 * 24 * 3600 * 1000
/** A weekly limit can outlast the normal session read window. */
const LIMIT_WAKE_READ_MS = 8 * 24 * 3600 * 1000
/** How long a restart's pickup wake may go unanswered, nothing moving, before the pane says so. */
const PICKUP_STALL_MS = 5 * 60 * 1000

// Bump the tag when Snapshot changes shape: a reload then declines the old value.
const snap = atom({ plugin: 'workflow', key: 'snapshot' } as const, null, { shape: 'snap-21' })
const view = atom({ plugin: 'workflow', key: 'view' } as const, 'plan', { shape: 'view-1' })
/** Whether the pane is open: the band above the prompt hides while it is (the pane holds the same and more). */
const paneOpen = atom({ plugin: 'workflow', key: 'paneOpen' } as const, false, { shape: 'pane-open-1' })
/** Agents seen linked to a workflow session, kept after the session ends (its file is removed): the end
 * notification of a driver, worker or reviewer is drawn from this. */
const agentsSeen = atom({ plugin: 'workflow', key: 'agentsSeen' } as const, {}, { shape: 'agents-seen-1' })
/** The last read of the engine's /api/pool, kept only while the pane is open on the Pool tab ('null' otherwise). */
const poolAtom = atom({ plugin: 'workflow', key: 'pool' } as const, null, { shape: 'pool-1' })
/** The pool's `held`/`budget` as of the last refresh with the pane open on any tab: the `Pool <held>/<budget>` tab label (null: not read, or the dashboard did not answer). */
const poolCountsAtom = atom({ plugin: 'workflow', key: 'poolCounts' } as const, null, { shape: 'pool-counts-1' })
/** The Plan tab sections whose fold the person flipped (running, next, lands, failed) and the `+N more` rows whose list the person opened (`next-more`, `waiting-more`, `sessions-more`) and the Waiting tab's `Parked` group (`parked`): none by default, so all sections show but FOLDED_BY_DEFAULT ones, and every capped list stops at its cap. A Done day holds `+lands-DD.MM` (opened) or `-lands-DD.MM` (folded) instead, since its default moves with the date; an Awaiting row holds `+await-<id>` / `-await-<id>` for the same reason (open unless folded). */
const folded = atom({ plugin: 'workflow', key: 'folded' } as const, [], { shape: 'folded-2' })
/** The session whose card is open in the Sessions tab ('' none). */
const expanded = atom({ plugin: 'workflow', key: 'expanded' } as const, '', { shape: 'expanded-1' })

const GRAPH_TTL_MS = 5 * 60 * 1000
const RECENT = 6

/** A server's build, as its session files and its /api/queue answers name it; `pid` and `started` say which process. */
type EngineStamp = { version: string; built: number; pid?: number; started?: string }
type Parsed = { limitDueAt?: number; mtime: number; row: SessionRow | null; claude: string; queueFile: string; execRc: string; step: { workflow: string; state: string } | null; engine?: EngineStamp }

function stampOfEngine(v: unknown): EngineStamp | undefined {
  const s = v as Partial<EngineStamp> | null | undefined
  return typeof s?.version === 'string' && typeof s.built === 'number' ? (s as EngineStamp) : undefined
}

/** Whether `a` runs older code than `b`: by version, then by build time (`isOlderBuild` of the engine). */
export function isOlderEngine(a: EngineStamp, b: EngineStamp): boolean {
  const byVersion = a.version.localeCompare(b.version, 'en', { numeric: true })
  return byVersion !== 0 ? byVersion < 0 : a.built < b.built
}

/** The pane's line for a queue an old engine process judged. `started` is an ISO time or `ps -o lstart=` text. */
export function oldEngineLine(pid: number | undefined, started: string | undefined): string {
  const d = new Date(started ?? '')
  const since = Number.isNaN(d.getTime()) ? started : `${two(d.getDate())}.${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`
  const who = pid === undefined ? 'pid unknown' : `pid ${pid}${since ? `, since ${since}` : ''}`
  return `Queue from an old engine process (${who}) · restart its session`
}

/** The process listening on the dashboard's port, for a server too old to name itself; nothing where `lsof` is not. */
async function holderOfPort($: any): Promise<{ pid?: number; started?: string }> {
  const out = async (argv: string[]): Promise<string> => {
    const res = await $.process.run(argv, { timeoutMs: 5000 }).catch(() => undefined)
    return res?.exitCode === 0 ? String(res.stdout).trim() : ''
  }
  const port = DASHBOARD.slice(DASHBOARD.lastIndexOf(':') + 1)
  const pid = Number((await out(['lsof', '-t', '-nP', `-iTCP:${port}`, '-sTCP:LISTEN'])).split('\n')[0])
  if (!Number.isInteger(pid) || pid <= 0) return {}
  const started = await out(['env', 'LC_ALL=C', 'ps', '-o', 'lstart=', '-p', String(pid)])
  return { pid, ...(started !== '' ? { started } : {}) }
}

/** The notice for an /api/queue answer built by `served`: one that names no build, or an older one than `own`. */
async function oldEngineNotice($: any, served: EngineStamp | undefined, own: EngineStamp | undefined): Promise<string | undefined> {
  if (served && !(own && isOlderEngine(served, own))) return undefined
  const who = served ?? (await holderOfPort($))
  return oldEngineLine(who.pid, who.started)
}
/** Parsed state files by name, re-read only when the file's mtime moved. */
const cache = new Map<string, Parsed>()
/** What the dashboard's workflow definitions give one state: where it goes, and for an exec the command and the timeout in ms (the engine's default when the definition names none), and the stages whose model its text reads. */
type StateInfo = { next: string[]; command: string; timeoutMs: number; stages: string[] }
/** What one workflow gives: its driver block's model ('' none), whether it declares a `driver:` (its agent IS the driver), and state → what it gives. */
type WorkflowInfo = { model: string; isDriver: boolean; states: Map<string, StateInfo> }
/** workflow → what it gives; empty until the dashboard answers. */
let graph = new Map<string, WorkflowInfo>()
let graphAt = 0
/** An exec whose definition names no `timeout` runs under the engine's default (`DEFAULT_EXEC_TIMEOUT`). */
const DEFAULT_EXEC_TIMEOUT_MS = 30_000

function moves(history: unknown): { from: string; to: string; at: number }[] {
  if (!Array.isArray(history)) return []
  const out: { from: string; to: string; at: number }[] = []
  for (const raw of history) {
    const h = raw as { from?: string; to?: string; at?: string }
    if (h && typeof h.to === 'string' && typeof h.at === 'string') {
      out.push({ from: typeof h.from === 'string' ? h.from : '', to: h.to, at: Date.parse(h.at) })
    }
  }
  return out
}

/** Where a state goes, read off its definition: transitions, exec cases and outcomes, a sub-workflow's ends. */
function exits(st: Record<string, any>): string[] {
  const out: string[] = []
  const to = (label: string, target: unknown) => {
    if (typeof target === 'string') out.push(label === target ? target : `${label}→${target}`)
  }
  for (const [k, v] of Object.entries(st.transitions ?? {})) to(k, v)
  for (const [k, v] of Object.entries(st.cases ?? {})) to(k, v)
  to('*', st.default)
  to('ok', st.on_success)
  to('err', st.on_error)
  to('timeout', st.on_timeout)
  to('exhausted', st.on_exhausted)
  if (typeof st.sub_workflow === 'string') out.push(`⤵ ${st.sub_workflow}`)
  to('done', st.on_complete)
  to('fail', st.on_fail)
  if (st.terminal) out.push(`■ ${typeof st.outcome === 'string' ? st.outcome : 'end'}`)
  return out
}

async function loadGraph($: any, now: number): Promise<void> {
  if (now - graphAt < GRAPH_TTL_MS) return
  const res = await $.http.fetch(`${DASHBOARD}/api/workflows`).catch(() => undefined)
  // an unanswered read is not kept: the next refresh asks again, so a dashboard that comes up later fills the graph at once
  if (!res || !res.ok) return
  const next = new Map<string, WorkflowInfo>()
  try {
    for (const [name, wf] of Object.entries(JSON.parse(res.text) as Record<string, any>)) {
      const states = new Map<string, StateInfo>()
      for (const [s, def] of Object.entries((wf?.states ?? {}) as Record<string, any>)) {
        const d = (def ?? {}) as Record<string, any>
        states.set(s, {
          next: exits(d),
          command: typeof d.command === 'string' ? d.command : '',
          timeoutMs: typeof d.timeout === 'number' && d.timeout > 0 ? d.timeout : DEFAULT_EXEC_TIMEOUT_MS,
          stages: stagesOfState(d),
        })
      }
      next.set(name, { model: typeof wf?.driver?.model === 'string' ? wf.driver.model : '', isDriver: wf?.driver !== undefined && wf.driver !== null, states })
    }
  } catch {
    return
  }
  graphAt = now
  graph = next
}

export function parseSession(text: string): Parsed | null {
  const j = JSON.parse(text) as Record<string, any>
  const stack = Array.isArray(j.stack) ? j.stack : []
  const claude = typeof j.claude_session_id === 'string' ? j.claude_session_id : ''
  const ctx = (j.context ?? {}) as Record<string, unknown>
  const mainWake = ctx.main_wake_owed as Partial<NonNullable<SessionRow['mainWake']>> | undefined
  const wake = ctx.wake_owed
  const frame = stack[j.active_frame ?? 0] ?? stack[stack.length - 1]
  const receipt = ctx.owner_wake_claimed
  const limit = ctx.claude_limit_wake as { dispatcher?: string; dueAt?: number; claim?: unknown; coveredWake?: string } | undefined
  const due = limit?.dueAt
  // Same saved handoff as dispatcherHandoffOf in the session CLI.
  const dispatcher = (j.active_frame ?? 0) > 0 ? frame?.dispatcher?.agent_id
    : typeof ctx.dispatcher_call === 'string' && ctx.dispatcher_call !== '' ? j.agent_id : undefined
  const limitDueAt = !j.suspended_at && typeof due === 'number' && typeof dispatcher === 'string' && dispatcher === limit?.dispatcher &&
    limit?.claim !== `limit:${due}` ? due : undefined
  const queueFile = !j.parent_session_id && typeof ctx.queue_file === 'string' ? ctx.queue_file : ''
  const engine = stampOfEngine(j.engine_build)
  if (stack.length === 0) return { mtime: 0, row: null, claude, queueFile: '', execRc: '', step: null }
  const agent = dispatcher ?? (frame?.dispatcher ? frame.dispatcher.agent_id : j.agent_id)
  // the queue line a task session runs: slice-pipeline names it `slice`, engine-task and the generic task workflows `task`
  const tag = typeof ctx.slice === 'string' ? ctx.slice : typeof ctx.task === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(ctx.task) ? ctx.task : ''
  const state = String(frame?.current_state ?? '?')
  const wait = j.human_wait
  const answerRoute = !j.suspended_at && !agent && wait?.frame === (j.active_frame ?? 0) && wait?.state === state && typeof wait?.answer?.route === 'string' ? wait.answer.route : ''
  const owed = !j.suspended_at && wait?.frame === (j.active_frame ?? 0) && wait?.state === state ? wait?.answer?.driver : undefined
  const driverWake = owed && owed.agent === agent && !owed.delivered_at && !owed.refused ? { agent: String(owed.agent), key: `driver:${wait.answer.at}` } : undefined
  const codexWait = state === 'codex_wait' && typeof ctx.codex_limit_wait === 'string' ? ctx.codex_limit_wait : ''
  // the stage handed to `wf-codex` last; `gather` keeps it only while the exec in flight is such a run
  const claudeRun = !codexWait && typeof ctx.codex_model === 'string' && ctx.codex_model.startsWith('claude:') &&
    typeof ctx.codex_stage === 'string' && typeof ctx.codex_account === 'string' ? `${ctx.codex_stage} on Claude account ${ctx.codex_account}` : ''
  const done = moves(j.history)
  const run = j.running_exec as { state?: unknown; started_at?: unknown; rc?: unknown } | undefined
  const execSince = Date.parse(String(run?.started_at ?? ''))
  const ended = Array.isArray(j.history) ? [...j.history].reverse().find((h: any) => typeof h?.exit_code === 'number') : undefined
  const links = Array.isArray(j.agent_links) ? j.agent_links : []
  const agentAt = Date.parse(String(links.at(-1)?.at ?? ''))
  // the parent's step the agent was linked at: recorded only under a session of a `driver:` workflow, so its presence says a stage agent
  const at = j.agent_step as { workflow?: unknown; state?: unknown } | undefined
  // the parent's hold on a blocked task (`context.parent_hold`): its condition, until the task leaves `blocked`
  const hold = ctx.parent_hold as { text?: unknown } | undefined
  const held = state === 'blocked' && typeof hold?.text === 'string' && hold.text !== '' ? hold.text : ''
  // the hand-backs the engine recorded on this session that the owner was not told yet; an acknowledged one is never listed again
  // the engine's next send of a delivered wake whose cause still stands (`owner_wake_retry`): the row carries the wake
  // again once it is due, and never without a due time, whatever `owner_wake_claimed` holds by then
  const retry = ctx.owner_wake_retry as { wake?: unknown; due?: unknown; delivered?: unknown } | undefined
  const sent = retry?.wake === wake ? retry : undefined
  const redue = typeof sent?.due === 'number' && Date.now() >= sent.due
  const handbacks = !j.suspended_at && Array.isArray(ctx.handbacks)
    ? (ctx.handbacks as { id?: unknown; text?: unknown; acked?: unknown }[])
        .filter(h => typeof h?.id === 'string' && typeof h?.text === 'string' && h.acked === undefined)
        .map(h => ({ id: h.id as string }))
    : []
  return {
    ...(limitDueAt !== undefined ? { limitDueAt } : {}),
    mtime: 0,
    claude,
    queueFile,
    execRc: typeof run?.rc === 'string' ? run.rc : '',
    ...(engine ? { engine } : {}),
    step: typeof at?.workflow === 'string' && typeof at.state === 'string' ? { workflow: at.workflow, state: at.state } : null,
    row: {
      id: String(j.session_id ?? ''),
      parent: String(j.parent_session_id ?? ''),
      workflow: String(frame?.workflow ?? '?'),
      state,
      tag,
      since: done.at(-1)?.at || Date.parse(String(j.started_at ?? '')) || 0,
      isWorking: Boolean(j.running_exec) || typeof agent === 'string',
      agent: typeof agent === 'string' ? agent : '',
      visit: Number(frame?.state_visits?.[state] ?? 0),
      ...(answerRoute ? { answerRoute } : {}),
      ...(driverWake ? { driverWake } : {}),
      ...(codexWait ? { codexWait } : {}),
      ...(claudeRun && run ? { claudeRun } : {}),
      ...(held !== '' ? { held } : {}),
      ...(handbacks.length > 0 ? { handbacks } : {}),
      ...(!j.suspended_at && (!agent || (mainWake as { allowAgent?: boolean })?.allowAgent === true) && typeof mainWake?.id === 'string' && typeof mainWake?.message === 'string' && (mainWake as { delivered?: unknown }).delivered !== mainWake.id && ctx.owner_wake_claimed !== `main:${mainWake.id}` ? { mainWake: { id: mainWake.id, message: mainWake.message } } : {}),
      ...(!j.suspended_at && typeof wake === 'string' && wake !== '' &&
        (redue || (sent?.delivered !== true && receipt !== `agent-moved:${wake}` && receipt !== `agent-main:${wake}`)) &&
        !(limit?.dispatcher === agent && limit?.coveredWake === wake) ? { wake } : {}),
      recent: done.slice(-RECENT),
      next: [],
      ...(typeof agent === 'string' && Number.isFinite(agentAt) ? { agentAt } : {}),
      ...(run && Number.isFinite(execSince) ? { exec: { state: String(run.state ?? state), since: execSince, command: '', timeoutMs: 0 } } : {}),
      ...(ended
        ? { lastExec: { state: String(ended.from ?? ended.to ?? ''), code: ended.exit_code as number, ms: Number(ended.duration_ms ?? 0), at: Date.parse(String(ended.at ?? '')) || 0 } }
        : {}),
    },
  }
}

/** The land sha each line's notes name (`landedSha` of the engine's /api/queue answer), by line id. */
export function landShasOf(api: { lines?: { id: string; landedSha?: string }[] } | null | undefined): Map<string, string> {
  const out = new Map<string, string>()
  for (const l of Array.isArray(api?.lines) ? api.lines : []) if (typeof l?.landedSha === 'string' && l.landedSha !== '') out.set(String(l.id), l.landedSha)
  return out
}

/** One task of the engine's /api/queue answer (describeQueue). */
type ApiLine = { id: string; status: QueueLine['status']; window?: string; cloudSession?: string; cloudWait?: string; cloudStep?: QueueLine['cloudStep']; difficulty?: string; mark?: string; model?: string; after?: string; exclusive: boolean; paused: boolean; reason?: string; wait?: string; pickOrder?: number; unblockOrder?: number; admitOrder?: number; sign?: { silentMs: number; past: boolean }; priority?: string; lastNote?: string; lastNoteDate?: string; landedSha?: string; ended?: string; humanWait?: { since: string; session: string; question?: string; show?: string[]; route?: string; answered?: string } }

/** The Plan tab's queue, from the engine's /api/queue answer: the picker's own reasons, no parsing of the file here. */
export function queueView(file: string, api: { batchSize: number; windowWakePending?: true; reserveSlots?: number; cloudSlots?: number; next?: readonly { id: string; wait?: string }[]; lines: ApiLine[] }, now: number = Date.now()): QueueView {
  const lines: (QueueLine & { reason: string })[] = api.lines.map(l => ({
    id: l.id,
    status: l.status,
    difficulty: l.difficulty ?? '',
    isParked: l.paused || /^(—|-)$/.test(l.model ?? ''),
    isExclusive: l.exclusive,
    isParentRun: /^(—|-)/.test(l.model ?? ''),
    after: (l.after ?? '').split(',').map(a => a.trim()).filter(a => a !== ''),
    priority: l.priority ?? '',
    reason: l.reason ?? '',
    ...(l.wait ? { wait: l.wait } : {}),
    ...(l.cloudSession ? { cloudSession: l.cloudSession } : {}),
    ...(l.cloudWait ? { cloudWait: l.cloudWait } : {}),
    ...(l.cloudStep ? { cloudStep: l.cloudStep } : {}),
  }))
  const order = new Map(api.lines.map(l => [l.id, l.pickOrder ?? 0]))
  const admitOrder = new Map(api.lines.flatMap(l => (l.admitOrder === undefined ? [] : [[l.id, l.admitOrder] as const])))
  const unblockOrder = new Map(api.lines.flatMap(l => (l.unblockOrder === undefined ? [] : [[l.id, l.unblockOrder] as const])))
  // newest first by the day the line ended (else the date of its last note); an undated line after the dated; ties: the later in the file first
  const endOf = (l: ApiLine) => l.ended ?? l.lastNoteDate ?? ''
  // recent = ended within the last FAILED_DAYS days; a line with no `ended` (written before the key) is older
  const since = new Date(now)
  since.setDate(since.getDate() - FAILED_DAYS)
  const cutoff = `${since.getFullYear()}-${two(since.getMonth() + 1)}-${two(since.getDate())}`
  const failedLines: FailedLine[] = api.lines
    .map((l, i) => ({ l, i }))
    .filter(x => x.l.status === 'failed')
    .sort((a, b) => endOf(b.l).localeCompare(endOf(a.l)) || b.i - a.i)
    .map(({ l }) => ({ id: l.id, difficulty: l.difficulty ?? '', date: l.lastNoteDate ?? '', reason: l.lastNote ?? '', recent: l.ended !== undefined && l.ended >= cutoff }))
  const droppedLines: FailedLine[] = api.lines
    .map((l, i) => ({ l, i }))
    .filter(x => x.l.status === 'dropped')
    .sort((a, b) => endOf(b.l).localeCompare(endOf(a.l)) || b.i - a.i)
    .map(({ l }) => ({ id: l.id, difficulty: l.difficulty ?? '', date: l.lastNoteDate ?? '', reason: l.lastNote ?? '', recent: l.ended !== undefined && l.ended >= cutoff }))
  const notesOf = new Map(api.lines.map(l => [l.id, l.lastNote ?? '']))
  const strip = ({ reason: _r, ...l }: QueueLine & { reason: string }): QueueLine => l
  const pending = lines.filter(l => l.status === 'pending')
  // the running lines the cloud window holds are a group of their own; a queue without the window has neither the group nor any trace of it
  const cloudIds = new Set(api.lines.flatMap(l => (l.status === 'running' && l.window === 'cloud' ? [l.id] : [])))
  const hasCloud = typeof api.cloudSlots === 'number' || cloudIds.size > 0
  // the pending blockers the picker names for a line (`after: A (pending), B (pending)`), reduced transitively: a blocker another of them already waits on, directly or through a chain of `after:`, is implied and dropped. Any other reason (prose, an unknown id, a running line) is not a plain list of pending blockers and stays as the picker words it.
  const afterOf = new Map(lines.map(l => [l.id, l.after]))
  const waitsOn = (from: string, target: string): boolean => {
    const seen = new Set<string>()
    const stack = [...(afterOf.get(from) ?? [])]
    while (stack.length > 0) {
      const id = stack.pop()!
      if (id === target) return true
      if (seen.has(id)) continue
      seen.add(id)
      stack.push(...(afterOf.get(id) ?? []))
    }
    return false
  }
  const reduced = new Map<string, { blockers: string[]; implied: number }>()
  for (const l of pending) {
    if (!/^after: \S+ \(pending\)(, \S+ \(pending\))*$/.test(l.reason)) continue
    const all = l.reason.slice('after: '.length).split(', ').map(p => p.replace(/ \(pending\)$/, ''))
    // a cycle makes each blocker wait on the other: keep both, so a hand-made cycle never hides a line
    const blockers = all.filter(b => !all.some(o => o !== b && waitsOn(o, b) && !waitsOn(b, o)))
    reduced.set(l.id, { blockers, implied: all.length - blockers.length })
  }
  // a pending line the picker keeps out ONLY by one pending line (after the reduction): Next hangs it under that line
  const blocked: BlockedLine[] = pending
    .filter(l => !l.isParked)
    .flatMap(l => {
      const r = reduced.get(l.id)
      return r?.blockers.length === 1 ? [{ ...l, blocker: r.blockers[0]! }] : []
    })
    .sort((a, b) => (admitOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (admitOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER))
    .map(({ reason: _r, ...l }) => l)
  // the reason a Waiting root shows: the reduced blockers, with how many were implied
  const whyOf = (l: { id: string; reason: string }): string => {
    const r = reduced.get(l.id)
    return r === undefined || r.implied === 0 ? l.reason : `after: ${r.blockers.map(b => `${b} (pending)`).join(', ')} (+${r.implied} implied)`
  }
  const pendingById = new Map(pending.map(l => [l.id, l]))
  return {
    file,
    window: api.batchSize,
    ...(api.next === undefined ? {} : {
      next: api.next.flatMap(({ id, wait }) => {
        const line = pendingById.get(id)
        return line === undefined ? [] : [{ ...strip(line), wait }]
      }),
    }),
    ...(api.windowWakePending === true ? { windowWakePending: true as const } : {}),
    ...(typeof api.reserveSlots === 'number' && api.reserveSlots > 0 ? { reserve: api.reserveSlots } : {}),
    done: lines.filter(l => l.status === 'done').length,
    failed: failedLines.filter(l => l.recent).length,
    pending: pending.filter(l => !l.isParked).length,
    running: lines.filter(l => l.status === 'running' && !cloudIds.has(l.id)).map(strip),
    ...(hasCloud ? { cloud: { ...(typeof api.cloudSlots === 'number' ? { slots: api.cloudSlots } : {}), running: lines.filter(l => cloudIds.has(l.id)).map(strip) } } : {}),
    ...(api.lines.some(l => l.sign) ? { signs: Object.fromEntries(api.lines.flatMap(l => (l.sign ? [[l.id, l.sign]] : []))) } : {}),
    awaiting: awaitingOf(api.lines),
    ready: pending.filter(l => l.reason === 'ready').sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)).map(strip),
    unblocked: pending.filter(l => unblockOrder.has(l.id)).sort((a, b) => (unblockOrder.get(a.id) ?? 0) - (unblockOrder.get(b.id) ?? 0)).map(strip),
    blocked,
    // Blocked pending lines in picker order; planLayout adds ready lines beyond the five Next picks.
    waiting: pending
      .filter(l => l.reason !== 'ready' && !l.isParked)
      .sort((a, b) => (admitOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (admitOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER))
      .map(l => ({ id: l.id, why: whyOf(l), difficulty: l.difficulty, priority: l.priority ?? '' })),
    // the parked pending lines, the ones Next and Waiting never hold: the Waiting tab's `Parked` group, the reason being the last note's first line (a park writes `⏸ why` there)
    parked: pending
      .filter(l => l.isParked)
      .sort((a, b) => (admitOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (admitOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER))
      .map(l => ({ id: l.id, why: (notesOf.get(l.id) ?? '').replace(/^⏸\s*/, ''), difficulty: l.difficulty, priority: l.priority ?? '' })),
    // Every pending, unparked line in picker order, including ready lines that may remain in Waiting.
    admitIds: pending
      .filter(l => !l.isParked)
      .sort((a, b) => (admitOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (admitOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER))
      .map(l => l.id),
    failedLines,
    ...(droppedLines.length > 0 ? { droppedLines } : {}),
    marks: Object.fromEntries(api.lines.map(l => [l.id, l.mark ?? ' '])),
  }
}

/** The `awaiting` lines of an /api/queue answer, the oldest wait first. */
export function awaitingOf(lines: ApiLine[]): AwaitingLine[] {
  return lines
    .filter(l => l.status === 'awaiting' && l.humanWait !== undefined)
    .map(l => {
      const w = l.humanWait!
      return {
        id: l.id,
        difficulty: l.difficulty ?? '',
        priority: l.priority ?? '',
        session: w.session,
        question: w.question ?? '',
        show: Array.isArray(w.show) ? w.show : [],
        since: Date.parse(w.since) || 0,
        ...(w.answered !== undefined ? { answered: w.route ?? '?' } : {}),
      }
    })
    .sort((a, b) => a.since - b.since)
}

async function loadQueue($: any, file: string, now: number): Promise<{ queue: QueueView | null; error: string; engine?: EngineStamp; landBranch?: string; taskIds?: string[]; openIds?: string[]; shas?: Map<string, string> }> {
  const res = await $.http.fetch(`${DASHBOARD}/api/queue?file=${encodeURIComponent(file)}`).catch((e: unknown) => String(e))
  if (typeof res === 'string') return { queue: null, error: 'queue: ' + res }
  try {
    let body: any
    try { body = JSON.parse(res.text) } catch { return { queue: null, error: 'queue: engine answered ' + res.status + ': ' + res.text } }
    if (!res.ok) return { queue: null, error: 'queue: ' + String(body?.error ?? res.status) }
    return { queue: queueView(file, body, now), error: '', engine: stampOfEngine(body?.engine),...(typeof body?.landBranch === 'string' ? { landBranch: body.landBranch } : {}), taskIds: [...(Array.isArray(body?.lines) ? body.lines.map((l: any) => String(l?.id)) : []), ...(Array.isArray(body?.archivedIds) ? body.archivedIds.map(String) : [])], openIds: Array.isArray(body?.lines) ? body.lines.filter((l: any) => l?.status !== 'done').map((l: any) => String(l?.id)) : [], shas: landShasOf(body) }
  } catch (e) {
    return { queue: null, error: 'queue: ' + String(e) }
  }
}

/** A finished task's run, from the ledger: when its pipeline began and the difficulty it ended at. */
type Run = { start: number; difficulty: string }
let ledgerSeen = ''
const TASK_WORKFLOWS = new Set(['slice-pipeline', 'engine-task'])

/** The task runs of the ledger by queue line id (the latest run of a line wins); rows without `task` are skipped. */
export function ledgerRunsOf(text: string): Map<string, Run> {
  const out = new Map<string, Run>()
  for (const line of text.split('\n')) {
    if (!line.includes('"task"')) continue
    try {
      const j = JSON.parse(line) as Record<string, unknown>
      const start = Date.parse(String(j.started_at ?? ''))
      if (typeof j.task !== 'string' || j.task === '' || !TASK_WORKFLOWS.has(String(j.workflow)) || !Number.isFinite(start)) continue
      const old = out.get(j.task)
      if (!old || old.start < start) out.set(j.task, { start, difficulty: typeof j.difficulty === 'number' ? String(j.difficulty) : '' })
    } catch {
      // a torn or foreign line is not a run
    }
  }
  return out
}

/** What the ledger says of a queue line over every run of it: `usd` is the sum of the runs' real spend, absent when ANY run recorded none or only a partial sum (a line is measured whole or not at all, never $0); `usdFloor` is that sum when every run recorded one and some is partial (`spend.usd_partial`): a lower bound, drawn `≥$x`, never added to a total; the latest run's end and how it ended. */
export type TaskSpend = { usd?: number; usdFloor?: number; endedAt: number; outcome: 'landed' | 'closed' | 'failed' | 'unknown' }

/** How a task run ended, as the Cost tab reads it (`costOutcome`): not completed = failed; completed through a `land` state = landed; completed without = closed; no visits recorded = unknown. */
function outcomeOf(j: Record<string, unknown>): TaskSpend['outcome'] {
  if (j.outcome !== 'completed') return 'failed'
  if (!j.visits || typeof j.visits !== 'object') return 'unknown'
  return Object.entries(j.visits).some(([n, v]) => typeof v === 'number' && v > 0 && /(^|_)land$/.test(n)) ? 'landed' : 'closed'
}

/** The spend of the ledger's task runs by queue line id; rows without `task`, of other workflows or with no end are skipped. */
export function ledgerSpendOf(text: string): Map<string, TaskSpend> {
  const acc = new Map<string, { usd: number; isMeasured: boolean; isPartial: boolean; endedAt: number; outcome: TaskSpend['outcome'] }>()
  for (const line of text.split('\n')) {
    if (!line.includes('"task"')) continue
    try {
      const j = JSON.parse(line) as Record<string, unknown>
      const ended = Date.parse(String(j.ended_at ?? ''))
      if (typeof j.task !== 'string' || j.task === '' || !TASK_WORKFLOWS.has(String(j.workflow)) || !Number.isFinite(ended)) continue
      const spend = j.spend as { usd?: unknown; usd_partial?: unknown } | undefined
      const usd = spend?.usd
      const cur = acc.get(j.task) ?? { usd: 0, isMeasured: true, isPartial: false, endedAt: -Infinity, outcome: 'unknown' as const }
      if (typeof usd === 'number' && Number.isFinite(usd)) {
        cur.usd += usd
        if (spend?.usd_partial === true) cur.isPartial = true
      } else cur.isMeasured = false
      if (ended >= cur.endedAt) {
        cur.endedAt = ended
        cur.outcome = outcomeOf(j)
      }
      acc.set(j.task, cur)
    } catch {
      // a torn or foreign line is not a run
    }
  }
  return new Map([...acc].map(([task, a]) => [task, { ...(a.isMeasured ? (a.isPartial ? { usdFloor: a.usd } : { usd: a.usd }) : {}), endedAt: a.endedAt, outcome: a.outcome }]))
}

/** One stretch of the parent's own spend, as a task's ledger line records it (`parent_spend`): the end of the stretch, the project directory of the conversation's transcript and its real cost. */
export type ParentSpend = { to: number; project: string; usd: number }

/** The parent's recorded stretches (`parent_spend` of any ledger line; the engine tiles a conversation's time, so a turn is in one). A row with no readable end, project or cost is skipped. */
export function ledgerParentOf(text: string): ParentSpend[] {
  const out: ParentSpend[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"parent_spend"')) continue
    try {
      const p = (JSON.parse(line) as { parent_spend?: { to?: unknown; project?: unknown; usd?: unknown } }).parent_spend
      const to = Date.parse(String(p?.to ?? ''))
      if (Number.isFinite(to) && typeof p?.project === 'string' && p.project !== '' && typeof p.usd === 'number' && Number.isFinite(p.usd)) out.push({ to, project: p.project, usd: p.usd })
    } catch {
      // a torn or foreign line is not a stretch
    }
  }
  return out
}

/** The name Claude Code gives a repo's project directory under `projects/` (every character but a letter or digit becomes `-`): how a stretch of the parent is matched to the pane's queue repo. */
export function projectDirOf(repo: string): string {
  return repo.replace(/[^A-Za-z0-9]/g, '-')
}

/** A task's latest run that went through a `land` state, of any workflow (a queue's own task workflow is not one of `TASK_WORKFLOWS`): when it began and ended, its difficulty and its own spend. */
export type LedgerLand = { start: number; endedAt: number; difficulty: string; usd?: number; usdFloor?: number }

/** The landed task runs of the ledger by queue line id, whatever the workflow; the latest landed run of a line wins. */
export function ledgerLandedOf(text: string): Map<string, LedgerLand> {
  const out = new Map<string, LedgerLand>()
  for (const line of text.split('\n')) {
    if (!line.includes('"task"')) continue
    try {
      const j = JSON.parse(line) as Record<string, unknown>
      const ended = Date.parse(String(j.ended_at ?? ''))
      if (typeof j.task !== 'string' || j.task === '' || !Number.isFinite(ended) || outcomeOf(j) !== 'landed') continue
      if ((out.get(j.task)?.endedAt ?? -Infinity) > ended) continue
      const spend = j.spend as { usd?: unknown; usd_partial?: unknown } | undefined
      const usd = spend?.usd
      const figure = typeof usd === 'number' && Number.isFinite(usd) ? (spend?.usd_partial === true ? { usdFloor: usd } : { usd }) : {}
      const start = Date.parse(String(j.started_at ?? ''))
      out.set(j.task, { start: Number.isFinite(start) ? start : NaN, endedAt: ended, difficulty: typeof j.difficulty === 'number' ? String(j.difficulty) : '', ...figure })
    } catch {
      // a torn or foreign line is not a run
    }
  }
  return out
}

/** The task runs of the ledger whose line ENDED closed: its latest run, of any workflow, completed with no `land` state (a research line, a design line, a line a human answered). A run that is a child session of a run of the same task (a recon of the pipeline) is no run of the line. The latest run's start, end, difficulty and own spend; a line whose latest run failed, or that landed in that run, is absent. */
export function ledgerClosedOf(text: string): Map<string, LedgerLand> {
  type Row = { task: string; session: string; parentSession: string; ended: number; j: Record<string, unknown> }
  const rows: Row[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"task"')) continue
    try {
      const j = JSON.parse(line) as Record<string, unknown>
      const ended = Date.parse(String(j.ended_at ?? ''))
      if (typeof j.task !== 'string' || j.task === '' || !Number.isFinite(ended)) continue
      rows.push({ task: j.task, session: typeof j.session_id === 'string' ? j.session_id : '', parentSession: typeof j.parent_session_id === 'string' ? j.parent_session_id : '', ended, j })
    } catch {
      // a torn or foreign line is not a run
    }
  }
  const sessions = new Set(rows.filter(r => r.session !== '').map(r => `${r.task}\n${r.session}`))
  const latest = new Map<string, Row>()
  for (const r of rows) {
    if (r.parentSession !== '' && sessions.has(`${r.task}\n${r.parentSession}`)) continue
    if ((latest.get(r.task)?.ended ?? -Infinity) <= r.ended) latest.set(r.task, r)
  }
  const out = new Map<string, LedgerLand>()
  for (const [task, r] of latest) {
    if (outcomeOf(r.j) !== 'closed') continue
    const spend = r.j.spend as { usd?: unknown; usd_partial?: unknown } | undefined
    const usd = spend?.usd
    const figure = typeof usd === 'number' && Number.isFinite(usd) ? (spend?.usd_partial === true ? { usdFloor: usd } : { usd }) : {}
    const start = Date.parse(String(r.j.started_at ?? ''))
    out.set(task, { start: Number.isFinite(start) ? start : NaN, endedAt: r.ended, difficulty: typeof r.j.difficulty === 'number' ? String(r.j.difficulty) : '', ...figure })
  }
  return out
}

/** What the ledger rows of a queue line add up to: the agents' `spend.usd` and the parent's `parent_spend.usd` (a row records either as absent: it adds 0). `isUnmeasured` is set when a row that counts toward `usd` recorded no spend or only a partial sum (`spend.usd_partial`): the line is measured whole or not at all, so its sum is not a cost; `isPartial` is set besides when every such row recorded a figure and some is partial: `usd` is then a lower bound (`≥$x`), never added to a total. */
export type TaskTotals = { usd: number; parentUsd: number; isUnmeasured?: true; isPartial?: true }

/** The totals of the ledger's rows by queue line id, over every run of a line and whatever workflow ran it; a row with no `task` is skipped. A row's `spend` already covers its descendant sessions, so a row whose `parent_session_id` is a row of the same task (a recon child of the pipeline) adds only its `parent_spend`. */
export function ledgerTotalsOf(text: string): Map<string, TaskTotals> {
  type Row = { task: string; session: string; parentSession: string; usd: number; parentUsd: number; isUsdMeasured: boolean; isPartial: boolean }
  const rows: Row[] = []
  const usdOf = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  for (const line of text.split('\n')) {
    if (!line.includes('"task"')) continue
    try {
      const j = JSON.parse(line) as { task?: unknown; session_id?: unknown; parent_session_id?: unknown; spend?: { usd?: unknown; usd_partial?: unknown }; parent_spend?: { usd?: unknown } }
      if (typeof j.task !== 'string' || j.task === '') continue
      rows.push({
        task: j.task,
        session: typeof j.session_id === 'string' ? j.session_id : '',
        parentSession: typeof j.parent_session_id === 'string' ? j.parent_session_id : '',
        usd: usdOf(j.spend?.usd),
        isUsdMeasured: typeof j.spend?.usd === 'number' && Number.isFinite(j.spend.usd),
        isPartial: j.spend?.usd_partial === true,
        parentUsd: usdOf(j.parent_spend?.usd),
      })
    } catch {
      // a torn or foreign line is not a run
    }
  }
  const sessions = new Set(rows.filter(r => r.session !== '').map(r => `${r.task}\n${r.session}`))
  const out = new Map<string, TaskTotals>()
  const blank = new Set<string>()
  for (const r of rows) {
    const cur = out.get(r.task) ?? { usd: 0, parentUsd: 0 }
    if (r.parentSession === '' || !sessions.has(`${r.task}\n${r.parentSession}`)) {
      cur.usd += r.usd
      if (!r.isUsdMeasured) {
        cur.isUnmeasured = true
        blank.add(r.task)
      } else if (r.isPartial) {
        cur.isUnmeasured = true
        cur.isPartial = true
      }
    }
    cur.parentUsd += r.parentUsd
    out.set(r.task, cur)
  }
  for (const task of blank) delete out.get(task)?.isPartial
  return out
}

/** The Failed header's spend over the lines it counts: the sum of their ledger totals, how many have no ledger row, and how many have a run with no recorded spend (those are left out of the sums, as their rows show `—`). */
export function failedSpend(lines: FailedLine[], totals: Map<string, TaskTotals>): FailedSpend {
  let usd = 0
  let parentUsd = 0
  let missing = 0
  let unmeasured = 0
  for (const l of lines) {
    const t = totals.get(l.id)
    if (!t) missing++
    else if (t.isUnmeasured) unmeasured++
    else {
      usd += t.usd
      parentUsd += t.parentUsd
    }
  }
  return { usd, parentUsd, missing, ...(unmeasured > 0 ? { unmeasured } : {}) }
}

type Ledger = { runs: Map<string, Run>; spends: Map<string, TaskSpend>; parent: ParentSpend[]; landed: Map<string, LedgerLand>; closed: Map<string, LedgerLand>; totals: Map<string, TaskTotals> }
const NO_LEDGER: Ledger = { runs: new Map(), spends: new Map(), parent: [], landed: new Map(), closed: new Map(), totals: new Map() }
let ledgerRead: Ledger = NO_LEDGER

/** The ledger's runs and spend, re-read only when the file's size or mtime moved (the pane refreshes often). */
async function ledgerAt($: any, dir: string): Promise<Ledger> {
  const entries = await $.fs.list(dir).catch(() => [])
  // the full ledger outgrows the 4 MiB the plugin API reads; the engine keeps the recent lines in a small file beside it; a failed line's totals over the whole ledger come from the engine (fullTotalsAt)
  const f = entries.find((x: any) => x.name === 'ledger-recent.jsonl') ?? entries.find((x: any) => x.name === 'ledger.jsonl')
  if (!f) return NO_LEDGER
  const stamp = `${f.name}:${f.size}:${f.mtimeMs}`
  if (stamp !== ledgerSeen) {
    const text = String(await $.fs.read(`${dir}/${f.name}`).catch(() => ''))
    ledgerRead = { runs: ledgerRunsOf(text), spends: ledgerSpendOf(text), parent: ledgerParentOf(text), landed: ledgerLandedOf(text), closed: ledgerClosedOf(text), totals: ledgerTotalsOf(text) }
    ledgerSeen = stamp
  }
  return ledgerRead
}

let fullSeen: { key: string; totals: Map<string, TaskTotals> } | undefined

/** The totals of the queue lines `ids` over the WHOLE ledger, from the engine's /api/ledger-rows (the plugin API cannot read the ledger: it is over 4 MiB). Asked again only when `ledger.jsonl`'s size or mtime or the ids moved; an unanswered call is not kept and gives nothing, so the caller falls back on the recent window. */
async function fullTotalsAt($: any, dir: string, ids: string[]): Promise<Map<string, TaskTotals>> {
  if (ids.length === 0) return new Map()
  const entries = await $.fs.list(dir).catch(() => [])
  const f = entries.find((x: any) => x.name === 'ledger.jsonl')
  const key = `${f ? `${f.size}:${f.mtimeMs}` : ''}|${[...ids].sort().join(',')}`
  if (fullSeen?.key === key) return fullSeen.totals
  const res = await $.http.fetch(`${DASHBOARD}/api/ledger-rows?tasks=${encodeURIComponent(ids.join(','))}`).catch(() => undefined)
  if (!res?.ok) return new Map()
  const totals = ledgerTotalsOf(String(res.text))
  fullSeen = { key, totals }
  return totals
}

/** `HH:MM` of a start, with its `DD.MM ` when it fell on another day than the land (a run across midnight). */
export function startText(start: number, endAt: string): string {
  const d = new Date(start)
  const day = `${two(d.getDate())}.${two(d.getMonth() + 1)}`
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`
  return day === endAt.slice(0, 5) ? hm : `${day} ${hm}`
}

/** A land's `DD.MM HH:MM` as a moment: the latest year that does not put it past `now` by more than a day (the log is of the last 14 days, so the year only matters around New Year). */
export function landMs(at: string, now: number): number {
  const m = /^(\d\d)\.(\d\d) (\d\d):(\d\d)/.exec(at)
  if (!m) return 0
  const year = new Date(now).getFullYear()
  const t = new Date(year, Number(m[2]) - 1, Number(m[1]), Number(m[3]), Number(m[4])).getTime()
  return t > now + 24 * 3600 * 1000 ? new Date(year - 1, Number(m[2]) - 1, Number(m[1]), Number(m[3]), Number(m[4])).getTime() : t
}

/** The fold list without the signed keys (`+await-<id>` / `-await-<id>`) of lines that no longer wait: the folded atom does not grow, and a line that waits again starts from its default. */
export function pruneAwaitFolds(foldedKeys: string[], liveIds: Set<string>): string[] {
  const gone = (k: string) => /^[+-]await-/.test(k) && !liveIds.has(k.slice('+await-'.length))
  return foldedKeys.some(gone) ? foldedKeys.filter(k => !gone(k)) : foldedKeys
}

/** The fold list without the signed keys (`+lands-DD.MM` / `-lands-DD.MM`) of days outside `liveDays`: a key kept past its day would, a year on, fold or open the same DD.MM. An empty `liveDays` (a failed git read) drops nothing. */
export function pruneLandFolds(foldedKeys: string[], liveDays: Set<string>): string[] {
  if (liveDays.size === 0) return foldedKeys
  const gone = (k: string) => {
    const m = /^[+-]lands-(\d\d\.\d\d)$/.exec(k)
    return m !== null && !liveDays.has(m[1]!)
  }
  return foldedKeys.some(gone) ? foldedKeys.filter(k => !gone(k)) : foldedKeys
}

/** The land of a slice that a notification can be about: the lands are newest first, and an agent's land falls within two days of the refresh `at` that last saw it, so rows outside that window are skipped unread and the scan stops at its older edge. The window is anchored on the agent's own time, not the clock's: a notification drawn days later still finds its land. `now` only resolves a row's year. */
export function recentLand(lands: Land[], label: string, at: number, now: number): Land | undefined {
  const day = 24 * 3600 * 1000
  for (const l of lands) {
    const ms = landMs(l.at, now)
    if (ms > at + 2 * day) continue
    if (ms < at - 2 * day) break
    if (l.slice === label && l.isReport !== true) return l
  }
  return undefined
}

/** Each day of the Done tree: the sum of its rows' cost (lands and reports) plus the failed lines, and the closed lines that have no report row, whose latest run ended that day (a line counts once), how many lines that is and how many were measured. */
export function daySpends(lands: Land[], spends: Map<string, TaskSpend>, now: number = Date.now()): Record<string, DaySpend> {
  const days: Record<string, DaySpend> = {}
  // a day's full date: a label is DD.MM with no year, so a line that ended a year ago on the same DD.MM must not match it
  const dateOf = (ms: number) => {
    const d = new Date(ms)
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  }
  const fullDay = new Map<string, string>()
  for (const l of lands) if (!fullDay.has(l.at.slice(0, 5))) fullDay.set(l.at.slice(0, 5), dateOf(landMs(l.at, now)))
  const counted = new Set<string>()
  const add = (day: string, line: string, usd: number | undefined, kind?: 'failed' | 'closed') => {
    const d = (days[day] ??= { usd: 0, lines: 0, measured: 0, failed: 0, closed: 0 })
    counted.add(line)
    d.lines++
    if (usd !== undefined) {
      d.measured++
      d.usd += usd
    }
    if (kind) d[kind]++
  }
  for (const l of lands) if (!counted.has(l.slice)) add(l.at.slice(0, 5), l.slice, l.usd)
  const landed = new Set(lands.map(l => l.slice))
  for (const [task, sp] of spends) {
    const day = dayOf(sp.endedAt)
    if (landed.has(task) || !days[day] || fullDay.get(day) !== dateOf(sp.endedAt) || (sp.outcome !== 'failed' && sp.outcome !== 'closed')) continue
    add(day, task, sp.usd, sp.outcome)
  }
  return days
}

/** The $ sum of the rows of the Done tree (lands and reports): each line once (a line that landed twice has one cost), a line with no spend row adds nothing; undefined when no line is measured. */
export function landedUsd(lands: Land[]): number | undefined {
  const seen = new Set<string>()
  let sum = 0
  let measured = false
  for (const l of lands) {
    if (seen.has(l.slice)) continue
    seen.add(l.slice)
    if (l.usd === undefined) continue
    sum += l.usd
    measured = true
  }
  return measured ? sum : undefined
}

/** The parent's spend over the Done window: the stretches of the queue repo's own conversations (`project` is its directory under `projects/`, so another project's session adds nothing) that ended in the last `LAND_DAYS` days; undefined when none is recorded. */
export function parentUsd(parent: ParentSpend[], now: number, project: string): number | undefined {
  const since = now - LAND_DAYS * 24 * 3600 * 1000
  const mine = parent.filter(p => p.to >= since && p.project === project)
  return mine.length > 0 ? mine.reduce((a, p) => a + p.usd, 0) : undefined
}

/** The repo a queue file lives in (`<repo>/.claude/batch/<file>`); the file itself when it is not under one. */
function repoOf(queueFile: string): string {
  return queueFile.replace(/\/\.claude\/batch\/[^/]+$/, '')
}

/** The branch a branch name read from git or a queue header may be: no whitespace or control characters, so a stray answer is never taken for a name. */
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/

/** The branch the queue's lands target: the header's `land_branch:` when set, else the queue repo's checked-out branch, else `main`. */
async function landBranchOf($: any, repo: string, header: string | undefined): Promise<string> {
  const declared = (header ?? '').trim()
  if (BRANCH_RE.test(declared)) return declared
  const cur = await $.process.run(['git', '-C', repo, 'branch', '--show-current'], { timeoutMs: 10000 }).catch(() => undefined)
  const name = cur && cur.exitCode === 0 ? String(cur.stdout).trim() : ''
  return BRANCH_RE.test(name) ? name : 'main'
}

/** The start, difficulty and cost a Done row draws for a slice: the pipeline runs and spend of the ledger when it has them, else the slice's landed run of ANY workflow (a queue's own task workflow is not one of `TASK_WORKFLOWS`). Read from the ledger on disk, so they survive a restart of the host process. */
function landFigures(ledger: Ledger, slice: string): { start: number; difficulty: string; usd?: number; usdFloor?: number } {
  const lp = ledger.landed.get(slice)
  const start = ledger.runs.get(slice)?.start ?? lp?.start ?? NaN
  const difficulty = ledger.runs.get(slice)?.difficulty ?? lp?.difficulty ?? ''
  const figure = ledger.spends.get(slice) ?? lp
  const usd = figure?.usd
  const usdFloor = figure?.usdFloor
  return { start, difficulty, ...(usd !== undefined ? { usd } : {}), ...(usdFloor !== undefined ? { usdFloor } : {}) }
}

/** The landed task runs of the ledger inside the window that `seen` (the slices git shows) lacks, of the lines of THIS queue (`own`: its lines and its archive; the ledger holds every project's runs) in whatever workflow they ran: a land made before the repo wrote a `Slice:` trailer. Git has no commit of them, so the sha is the one the line's `landed <sha>` note names (the land of a line with `repo:` set is in that repo), else `—`. */
function ledgerLands(ledger: Ledger, seen: Set<string>, own: Set<string>, shas: Map<string, string>, now: number): Land[] {
  const since = now - LAND_DAYS * 24 * 3600 * 1000
  const out: Land[] = []
  for (const [slice, lp] of ledger.landed) {
    if (!own.has(slice) || seen.has(slice) || lp.endedAt < since || lp.endedAt > now + 24 * 3600 * 1000) continue
    const d = new Date(lp.endedAt)
    const at = `${dayOf(lp.endedAt)} ${two(d.getHours())}:${two(d.getMinutes())}`
    const { start, difficulty, usd, usdFloor } = landFigures(ledger, slice)
    out.push({ sha: shas.get(slice) ?? '—', at, slice, start: Number.isFinite(start) ? startText(start, at) : '?'.padEnd(5), difficulty, ...(usd !== undefined ? { usd } : {}), ...(usdFloor !== undefined ? { usdFloor } : {}) })
  }
  return out
}

/** The closed lines of the window that `seen` (the lands drawn) lacks, of the lines of THIS queue (`own`) whose queue line is done (`open` holds every line that is not: a running, pending, failed or awaiting line has no report): a research, design or human-answered line closes with no commit, so its row is a report, `isReport`, with no sha. Its figures are the line's whole ledger spend, as a land's. */
function reportRows(ledger: Ledger, seen: Set<string>, own: Set<string>, open: Set<string>, now: number): Land[] {
  const since = now - LAND_DAYS * 24 * 3600 * 1000
  const out: Land[] = []
  for (const [slice, c] of ledger.closed) {
    if (!own.has(slice) || open.has(slice) || seen.has(slice) || c.endedAt < since || c.endedAt > now + 24 * 3600 * 1000) continue
    const d = new Date(c.endedAt)
    const at = `${dayOf(c.endedAt)} ${two(d.getHours())}:${two(d.getMinutes())}`
    const t = ledger.totals.get(slice)
    const start = ledger.runs.get(slice)?.start ?? c.start
    const figure = t ? (!t.isUnmeasured ? { usd: t.usd } : t.isPartial ? { usdFloor: t.usd } : {}) : { ...(c.usd !== undefined ? { usd: c.usd } : {}), ...(c.usdFloor !== undefined ? { usdFloor: c.usdFloor } : {}) }
    out.push({ sha: '', isReport: true, at, slice, start: Number.isFinite(start) ? startText(start, at) : '?'.padEnd(5), difficulty: ledger.runs.get(slice)?.difficulty ?? c.difficulty, ...figure })
  }
  return out
}

/** The Done tree's rows, newest first, and the branch they were read from: the commits of the land branch carrying a `Slice:` trailer, then the ledger's landed task runs of the window that git does not show (each slice once), then the report rows of the lines that closed without a land. A slice whose queue line is still `running` has no row: its merge commit exists before the ledger and the mark, so the row would draw `?` figures and the task would leave the running group early. */
async function lands($: any, queueFile: string, ledger: Ledger, header: string | undefined, own: Set<string>, running: Set<string>, open: Set<string>, shas: Map<string, string>, now: number): Promise<{ lands: Land[]; branch: string }> {
  const repo = repoOf(queueFile)
  if (repo === queueFile) return { lands: [], branch: 'main' }
  const branch = await landBranchOf($, repo, header)
  const run = await $.process
    .run(['git', '-C', repo, 'log', `--since=${LAND_DAYS} days ago`, '--first-parent', '-n', '2000',
      '--format=%h%x09%cd%x09%(trailers:key=Slice,valueonly,separator=)', '--date=format:%d.%m %H:%M', branch],
      { timeoutMs: 10000 })
    .catch(() => undefined)
  if (!run || run.exitCode !== 0) return { lands: [], branch }
  const fromGit: Land[] = String(run.stdout)
    .split('\n')
    .map(l => l.split('\t'))
    .filter(p => p.length >= 3 && (p[2] ?? '').trim() !== '' && !running.has((p[2] ?? '').trim()))
    .map(p => {
      const slice = (p[2] ?? '').trim()
      const { start, difficulty, usd, usdFloor } = landFigures(ledger, slice)
      const at = p[1] ?? ''
      return { sha: p[0] ?? '', at, slice, start: Number.isFinite(start) ? startText(start, at) : '?'.padEnd(5), difficulty, ...(usd !== undefined ? { usd } : {}), ...(usdFloor !== undefined ? { usdFloor } : {}) }
    })
  const extra = ledgerLands(ledger, new Set(fromGit.map(l => l.slice)), own, shas, now).filter(l => !running.has(l.slice))
  const reports = reportRows(ledger, new Set([...fromGit, ...extra].map(l => l.slice)), own, open, now)
  return { lands: extra.length + reports.length === 0 ? fromGit : [...fromGit, ...extra, ...reports].sort((a, b) => landMs(b.at, now) - landMs(a.at, now)), branch }
}

/** The Pool tab's data, cut to what the pane draws, from the engine's /api/pool answer (`poolSnapshot`). */
export function poolView(api: any): PoolView {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const line = (r: any): PoolLine => {
    const e = r?.entry ?? {}
    const project = String(e.project ?? e.cwd ?? '')
    return {
      pid: num(e.pid),
      request: String(r?.request ?? ''),
      ageMs: num(r?.ageMs),
      priority: `${num(e.priority)}${e.level ? ` ${String(e.level)}${num(e.task_offset) ? `${num(e.task_offset) > 0 ? '+' : ''}${num(e.task_offset)}` : ''}` : ''}`,
      project: project.replace(/\/+$/, '').replace(/^.*\//, ''),
      session: String(e.session_id ?? '').slice(0, 8),
      step: String(e.step ?? ''),
      label: String(e.label ?? '').split('\n')[0] ?? '',
      overrun: r?.overrun ? Math.round(num(r.runs)) : null,
      underuse: r?.underuse ? Math.round(num(r.runs)) : null,
      isStarved: Boolean(r?.starved),
      eta: typeof r?.eta?.text === 'string' ? r.eta.text : '',
    }
  }
  return {
    budget: num(api?.budget),
    held: num(api?.held),
    load: num(api?.load),
    external: num(api?.external),
    threshold: num(api?.load_threshold),
    starvedNote: typeof api?.starvedNote === 'string' ? api.starvedNote : '',
    locks: Array.isArray(api?.locks) ? api.locks.map(String) : [],
    leases: Array.isArray(api?.leases) ? api.leases.map(line) : [],
    waiting: Array.isArray(api?.waiting) ? api.waiting.map(line) : [],
  }
}

let poolBusy = false

/** One GET /api/pool into the pool atom: the engine measures the pool over a short window, so a call takes about 0.6 s. Only a refresh or a tab press whose open tab is Pool calls it. */
async function loadPool($: any): Promise<void> {
  if (poolBusy) return
  poolBusy = true
  try {
    const res = await $.http.fetch(`${DASHBOARD}/api/pool`).catch(() => undefined)
    const at = await $.clock.now()
    let state: PoolState
    if (!res) state = { at, pool: null, error: `the dashboard at ${DASHBOARD} is not answering` }
    else if (!res.ok) state = { at, pool: null, error: `the dashboard at ${DASHBOARD} answered ${String(res.status)}` }
    else {
      try {
        state = { at, pool: poolView(JSON.parse(res.text)), error: '' }
      } catch {
        state = { at, pool: null, error: `the dashboard at ${DASHBOARD} answered something else than the pool` }
      }
    }
    await update($, poolAtom, () => state)
    await update($, poolCountsAtom, () => (state.pool ? { held: state.pool.held, budget: state.pool.budget } : null))
  } finally {
    poolBusy = false
  }
}

/** One GET /api/pool?counts=1 into the counts atom: the pool's `held` and `budget` with no measuring window, for the tab label. */
async function loadPoolCounts($: any): Promise<void> {
  if (poolBusy) return
  poolBusy = true
  try {
    const res = await $.http.fetch(`${DASHBOARD}/api/pool?counts=1`).catch(() => undefined)
    let counts: PoolCounts | null = null
    if (res?.ok) {
      try {
        const body = JSON.parse(res.text)
        if (typeof body?.held === 'number' && typeof body?.budget === 'number') counts = { held: body.held, budget: body.budget }
      } catch {
        // an answer that is not the counts leaves the label bare
      }
    }
    await update($, poolCountsAtom, () => counts)
  } finally {
    poolBusy = false
  }
}

/** Whether the pane draws the single-task view: no work queue, a session to show, and a dashboard that answered (a failed queue read is a dashboard that is down, so the pool is not called either). */
function isSingleView(s: Snapshot): boolean {
  return !s.queue && s.error === '' && s.sessions.length > 0
}

/** A refresh's pool step, with the pane open: for a queue session the full read on the Pool tab (it also gives the label's counts), the cheap counts read on any other tab; for the single-task view the full read on every refresh (its pool strip and the holders). Else it drops what an earlier read left. */
async function refreshPool($: any, s: Snapshot): Promise<void> {
  const isSingle = isSingleView(s)
  const isOpen = (Boolean(s.queue) || isSingle) && (await read($, paneOpen))
  if (isOpen && (isSingle || (await read($, view)) === 'pool')) {
    await loadPool($)
    return
  }
  if ((await read($, poolAtom)) !== null) await update($, poolAtom, () => null)
  if (isOpen) await loadPoolCounts($)
  else if ((await read($, poolCountsAtom)) !== null) await update($, poolCountsAtom, () => null)
}

async function paneStateDir($: any): Promise<string> {
  const dir = (await $.env.get('STATE_DIR')) || (await $.env.get('WF_STATE_DIR'))
  if (dir) return dir
  const home = (await $.env.get('HOME')) ?? ''
  return `${home}/.claude/workflow-state`
}

/** Read the owning conversation's sessions independently of the pane's dashboard and queue data. */
async function ownedSessions($: any) {
  const now = await $.clock.now()
  const sid = await $.session.id()
  const dir = await paneStateDir($)
  const entries = await $.fs.list(dir).catch(() => [])
  const pickupPrefix = `pickup-wake-${sid}-`
  const pickupWakes: string[] = entries.flatMap((f: { kind: string; name: string }) =>
    f.kind === 'file' && f.name.startsWith(pickupPrefix) && /^\d+$/.test(f.name.slice(pickupPrefix.length)) ? [f.name] : [])
  const owned: (Parsed & { row: SessionRow })[] = []
  for (const f of entries) {
    if (f.kind !== 'file' || !f.name.endsWith('.json') || now - f.mtimeMs > LIMIT_WAKE_READ_MS) continue
    let p = cache.get(f.name)
    if (!p || p.mtime !== f.mtimeMs) {
      const text = await $.fs.read(`${dir}/${f.name}`).catch(() => '')
      let parsed: Parsed | null = null
      try {
        parsed = text === '' ? null : parseSession(text)
      } catch {
        parsed = null
      }
      if (!parsed) continue
      p = { ...parsed, mtime: f.mtimeMs }
      cache.set(f.name, p)
    }
    // a record the owner was not told of keeps its session readable however long the file stood still
    if (p.claude !== sid || !p.row || (now - f.mtimeMs > STALE_MS && p.limitDueAt === undefined && p.row.handbacks === undefined)) continue
    owned.push({ ...p, row: p.row })
  }
  return { now, dir, pickupWakes, owned }
}

/** Whether a turn or a background agent runs, or a prompt waits on the person. */
async function isSessionBusy($: any): Promise<boolean> {
  try {
    const status = (await $.session.info()).state?.status
    return status === 'busy' || status === 'waiting'
  } catch {
    return false
  }
}

/** Whether a turn has ended since the wake's submit: the CLI then confirms it and drops what it answered. */
async function isPickupAnswered($: any, dir: string): Promise<boolean> {
  const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
  if (!root) return false
  const owner = await $.session.id()
  return await runWakeCommand($, ['node', `${root}/build/session-cli.js`, 'settle-pickup-wake', dir, owner]) === 'answered'
}

/** The picked-up roots whose wake no turn has answered for PICKUP_STALL_MS, with nothing moved under them since. */
async function stalledPickup($: any, dir: string, records: readonly string[], rows: readonly SessionRow[], now: number): Promise<Snapshot['pickupStalled']> {
  for (const name of records) {
    let record: { roots?: unknown; posted?: unknown }
    try {
      record = JSON.parse(await $.fs.read(`${dir}/${name}`))
    } catch {
      continue
    }
    const { roots, posted } = record
    if (!Array.isArray(roots) || typeof posted !== 'number' || now - posted < PICKUP_STALL_MS) continue
    const campaign = new Set<string>(roots.filter(id => rows.some(r => r.id === id)))
    const sessions = [...campaign]
    // a Set visits what is added while it is walked: this takes the whole sub-tree
    for (const id of campaign) for (const r of rows) if (r.parent === id) campaign.add(r.id)
    const isMoving = rows.some(r => campaign.has(r.id) && Math.max(r.since, r.exec?.since ?? 0) > posted)
    if (sessions.length === 0 || isMoving || await isSessionBusy($)) continue
    // the claim that confirms an answered wake runs after this snapshot: settle it before calling it unanswered
    if (await isPickupAnswered($, dir)) continue
    return { since: posted, sessions }
  }
  return undefined
}

async function build($: any, source?: Awaited<ReturnType<typeof ownedSessions>>): Promise<Snapshot> {
  const { now, dir, pickupWakes, owned } = source ?? await ownedSessions($)
  await loadGraph($, now)
  const sessions: SessionRow[] = []
  let queueFile = ''
  // this conversation's engine: the newest build its own sessions were written by
  let own: EngineStamp | undefined
  for (const p of owned) {
    if (p.engine && (!own || isOlderEngine(own, p.engine))) own = p.engine
    const wf = graph.get(p.row.workflow)
    const exec = p.row.exec
    const info = exec ? wf?.states.get(exec.state) : undefined
    // the pool wait the engine has counted against the exec's deadline sits beside its exit-code file
    const waited = exec && p.execRc !== '' ? Number(await $.fs.read(`${p.execRc}.wait`).catch(() => '')) : 0
    // what the agent IS: the driver of a `driver:` workflow, else the stage the parent's step spawned it on; absent: the pane names it by its workflow
    const stage = p.step ? graph.get(p.step.workflow)?.states.get(p.step.state)?.stages[0] : undefined
    const role = wf?.isDriver ? 'driver' : stage
    const { claudeRun, ...row } = p.row
    sessions.push({
      ...row,
      ...(claudeRun !== undefined && info?.command.includes('wf-codex') ? { claudeRun } : {}),
      ...(role !== undefined ? { role } : {}),
      next: wf?.states.get(p.row.state)?.next ?? [],
      ...(wf && wf.model !== '' ? { model: wf.model } : {}),
      ...(exec ? { exec: { ...exec, command: info?.command ?? '', timeoutMs: info?.timeoutMs ?? 0, ...(Number.isFinite(waited) && waited > 0 ? { waitMs: waited } : {}) } } : {}),
    })
    if (p.queueFile !== '') queueFile = p.queueFile
  }
  const loaded = queueFile !== '' ? await loadQueue($, queueFile, now) : { queue: null, error: '' }
  const ledger = loaded.queue ? await ledgerAt($, dir) : NO_LEDGER
  // a failed line carries what the ledger says it cost
  const failedRecent = loaded.queue ? loaded.queue.failedLines.filter(l => l.recent) : []
  // a failed line's runs may all be older than the recent window: its cost comes from the whole ledger
  // (every failed line, not only the counted ones: an older row folded under `+N older` reads the same source)
  const failedTotals = ledger !== NO_LEDGER ? new Map([...ledger.totals, ...(await fullTotalsAt($, dir, (loaded.queue?.failedLines ?? []).map(l => l.id)))]) : ledger.totals
  const queue = loaded.queue && {
    ...loaded.queue,
    failedLines: loaded.queue.failedLines.map(l => {
      // the row reads the header's source (the whole ledger), so the rows add up to the header; a line with a run of no recorded spend stays `—`
      const t = failedTotals.get(l.id)
      if (t && !t.isUnmeasured) return { ...l, usd: t.usd }
      return t?.isPartial ? { ...l, usdFloor: t.usd } : l
    }),
    ...(ledger !== NO_LEDGER ? { failedSpend: failedSpend(failedRecent, failedTotals) } : {}),
  }
  const read = queue ? await lands($, queueFile, ledger, loaded.landBranch, new Set(loaded.taskIds ?? []), new Set([...queue.running, ...(queue.cloud?.running ?? [])].map(l => l.id)), new Set(loaded.openIds ?? []), loaded.shas ?? new Map(), now) : { lands: [], branch: 'main' }
  const landed = read.lands
  const recent = landed.filter(l => landMs(l.at, now) > now - 24 * 3600 * 1000).length
  const landedSum = landedUsd(landed)
  const parentSum = parentUsd(ledger.parent, now, projectDirOf(repoOf(queueFile)))
  const oldEngine = loaded.queue ? await oldEngineNotice($, loaded.engine, own) : undefined
  const pickupStalled = await stalledPickup($, dir, pickupWakes, sessions, now)
  return {
    at: now,
    sessions,
    queue,
    ...(oldEngine !== undefined ? { oldEngine } : {}),
    ...(pickupWakes.length > 0 ? { pickupWake: true as const } : {}),
    ...(pickupStalled !== undefined ? { pickupStalled } : {}),
    lands: landed,
    landBranch: read.branch,
    recent,
    days: daySpends(landed, ledger.spends, now),
    ...(landedSum !== undefined ? { landedUsd: landedSum } : {}),
    ...(parentSum !== undefined ? { parentUsd: parentSum } : {}),
    error: loaded.error,
  }
}

/** The human waits this module has dealt with, as `[id, session, since]`: a refresh asks the durable record at most once per wait. */
const noticed = new Set<string>()

/** The first non-empty line of a question, whole: the host cuts a notification to its own limit, and the routes a question names come last. */
function firstLineOf(question: string): string {
  return question.split('\n').map(l => l.trim()).find(l => l !== '') ?? ''
}

/**
 * The notification key of one wait, the same on every ask: `awaiting:<id>:<since>`, or, when that breaks the host's rule
 * (1 to 64 characters, no hidden characters or stray spaces), a readable start of it and an FNV-1a hash of id and since.
 */
function noticeKeyOf(id: string, since: number): string {
  const plain = `awaiting:${id}:${since}`
  if (plain.length <= 64 && /^[!-~]+$/.test(plain)) return plain
  let hash = 0x811c9dc5
  for (const c of `${id}:${since}`) hash = Math.imul(hash ^ c.codePointAt(0)!, 0x01000193)
  return `${plain.replace(/[^!-~]/g, '_').slice(0, 55)}~${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * Raises a native notification for every owner wait not yet announced: a queue line `awaiting` with an unanswered human wait.
 * The durable record (`claim-owner-notice`, an atomic file per id + session + wait start) makes a refresh, a restarted module
 * and a second window announce a wait once; an answered wait is never announced. The log line pairs the wait's mark time with the notification's.
 */
async function notifyOwnerWaits($: any, queue: QueueView | null): Promise<void> {
  // a wait that is answered or gone leaves the memory (the durable record keeps it from being announced again); a refresh with no queue read drops nothing
  if (queue) {
    const open = new Set(queue.awaiting.map(w => JSON.stringify([w.id, w.session, w.since])))
    for (const k of noticed) if (!open.has(k)) noticed.delete(k)
  }
  const fresh = (queue?.awaiting ?? []).filter(w => w.answered === undefined && !noticed.has(JSON.stringify([w.id, w.session, w.since])))
  if (fresh.length === 0) return
  const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
  const dir = await paneStateDir($)
  for (const w of fresh) {
    const key = JSON.stringify([w.id, w.session, w.since])
    if (noticed.has(key)) continue
    noticed.add(key)
    const record = (action: 'claim' | 'release') => runWakeCommand($, ['node', `${root}/build/session-cli.js`, `${action}-owner-notice`, dir, w.id, w.session, String(w.since)])
    try {
      if (root) {
        const claimed = await record('claim')
        // undefined: the record could not be read or written (logged), asked again on the next refresh
        if (claimed === undefined) { noticed.delete(key); continue }
        if (claimed !== 'claimed') continue
      }
      const first = firstLineOf(w.question)
      const result = await $.ui.notify(first === '' ? w.id : `${w.id}: ${first}`, { title: 'Awaiting you', key: noticeKeyOf(w.id, w.since) })
      const at = await $.clock.now()
      const marked = w.since > 0 ? new Date(w.since).toISOString() : 'unknown'
      if (result?.isSent === true) {
        await $.ui.log(`plan pane owner notify ${w.id}: awaiting marked ${marked}, notified ${new Date(at).toISOString()}${w.since > 0 ? ` (${Math.max(0, Math.round((at - w.since) / 1000))} s after the mark)` : ''}`)
        continue
      }
      await $.ui.log(`plan pane owner notify ${w.id}: not sent (${String(result?.reason)}), awaiting marked ${marked}`)
      // no session or surface to raise it on yet: ask again; a notification the person turned off stays unsent
      if (result?.reason === 'no-surface') {
        if (root) await record('release')
        noticed.delete(key)
      }
    } catch (err) {
      // a notify that throws would throw again: the wait stays noticed and recorded, so its failure is logged once
      await $.ui.log(`plan pane owner notify ${w.id}: ${String(err).split('\n')[0]}`)
    }
  }
}

/** The pickup stall this module has dealt with: a refresh asks the durable record once per stall. */
let pickupNoticed = 0

/** One native notification for a picked-up campaign that stands still, claimed as an owner wait's is. */
async function notifyPickupStall($: any, stall: Snapshot['pickupStalled']): Promise<void> {
  if (!stall || pickupNoticed === stall.since) return
  pickupNoticed = stall.since
  const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
  const dir = await paneStateDir($)
  const record = (action: 'claim' | 'release') => runWakeCommand($, ['node', `${root}/build/session-cli.js`, `${action}-owner-notice`, dir, 'pickup-wake', stall.sessions[0]!, String(stall.since)])
  try {
    if (root) {
      const claimed = await record('claim')
      if (claimed === undefined) pickupNoticed = 0
      if (claimed !== 'claimed') return
    }
    const result = await $.ui.notify(`Picked up after the restart, but no turn has run: ${stall.sessions.join(', ')}. Send any message to go on.`, { title: 'Workflow stands still', key: `pickup:${stall.since}` })
    if (result?.isSent === true) return
    await $.ui.log(`plan pane pickup stall: not notified (${String(result?.reason)})`)
    if (result?.reason === 'no-surface') {
      if (root) await record('release')
      pickupNoticed = 0
    }
  } catch (err) {
    await $.ui.log(`plan pane pickup stall notify: ${String(err).split('\n')[0]}`)
  }
}

async function refresh($: any, recoverWindow = true): Promise<Snapshot> {
  const owned = await ownedSessions($)
  for (const pending of [...wakeFinalizations]) await finalizeWake($, pending)
  for (const { row, limitDueAt } of owned.owned) {
    if (limitDueAt === undefined || limitDueAt > owned.now) continue
    const key = `limit:${limitDueAt}`
    if (row.agent === MODULE_DISPATCHER_ID) {
      await moduleLimitWake($, row, key)
      continue
    }
    const command = await ownerWakeCommand($, row.id, key)
    if (command) await sendMainWake($, command, resumeDispatcher(row, row.agent, "continue after Claude usage limit"), key)
  }
  await sendOwedWakes($, owned.owned.filter(p => p.limitDueAt === undefined).map(p => p.row))
  let s = await build($, owned)
  if (s.pickupWake) await sendPickupWake($)
  const q = s.queue
  if (recoverWindow && q?.windowWakePending) {
    const cli = await queueCli($)
    if (cli) {
      const wake = await windowChange(() => processWindowWake($, cli, q.file))
      if (wake?.stdout) {
        s = await build($)
        await sendOwedWakes($, s.sessions)
      }
      if (wake?.recoveryNeeded && s.queue?.windowWakePending) s = { ...s, windowWakeRecovery: true }
    }
  }
  if (wakesWaitingForUser.size > 0) s = { ...s, wakeWaiting: [...new Set(wakesWaitingForUser.values())] }
  await update($, snap, () => s)
  await notifyOwnerWaits($, s.queue)
  await notifyPickupStall($, s.pickupStalled)
  // a day's fold key leaves with the day: the folded atom does not grow
  await update($, folded, f => pruneLandFolds(f, new Set(s.lands.map(l => l.at.slice(0, 5)))))
  // an Awaiting row's fold key leaves with the wait; a snapshot with no queue read drops nothing
  const queue = s.queue
  if (queue) await update($, folded, f => pruneAwaitFolds(f, new Set(awaitedOf(queue.awaiting ?? []).map(a => a.id))))
  // remember each linked agent's slice and where it stood: its session file is gone once the pipeline ends
  const seen: Record<string, AgentSeen> = {}
  for (const r of s.sessions) {
    if (r.agent === '') continue
    let top = r
    for (let i = 0; i < 8 && top.tag === '' && top.parent !== ''; i++) top = s.sessions.find(x => x.id === top.parent) ?? top
    seen[r.agent] = { label: top.tag !== '' ? top.tag : r.workflow, role: roleOfRow(r), state: r.state, at: s.at }
  }
  if (Object.keys(seen).length > 0) {
    await update($, agentsSeen, old => {
      const merged = { ...old, ...seen }
      // keep the newest 300
      const keys = Object.keys(merged).sort((a, b) => (merged[b]?.at ?? 0) - (merged[a]?.at ?? 0)).slice(0, 300)
      return Object.fromEntries(keys.map(k => [k, merged[k]!]))
    })
  }
  await sendMainWakes($, s.sessions)
  await sendHandbacks($, s.sessions)
  await sendDriverWakes($, s.sessions)
  await runModulePasses($, owned.owned.map(p => p.row))
  // clear Claude Code's own status line text; the pane holds the detail
  $.ui.status(undefined)
  // last: the pool read (about 0.6 s) delays nothing above; only the caller waits for it
  await refreshPool($, s)
  return s
}

/** Opens the pane, or closes it when it is up; true when it is open after the call. */
async function togglePane($: any): Promise<boolean> {
  const isUp = (await $.ui.panes()).some((p: { id: string }) => p.id === PANE)
  if (isUp) {
    await $.ui.close({ id: PANE })
    return false
  }
  // open before the first refresh: a pane that comes up on the Pool tab reads the pool with it
  await update($, paneOpen, () => true)
  try {
    await refresh($)
    await $.ui.open({ id: PANE, title: PANE_TITLE, backgroundColor: 'transparent' })
  } catch (err) {
    await update($, paneOpen, () => false)
    throw err
  }
  return true
}

/** A tool of this plugin's workflow MCP server (`mcp__plugin_workflow_wf__<op>`). */
function isEngineTool(tool: string): boolean {
  return /^mcp__plugin_workflow_wf__/.test(tool)
}

function engineOp(tool: string): string {
  return tool.replace(/^mcp__plugin_workflow_wf__/, '')
}

/** A tool output as text: a string, an MCP content array, or an object holding one. */
function outputText(o: unknown): string {
  if (typeof o === 'string') return o
  if (Array.isArray(o)) return o.map(outputText).join('\n')
  if (o && typeof o === 'object') {
    const r = o as Record<string, unknown>
    if (typeof r.text === 'string') return r.text
    if (r.content !== undefined) return outputText(r.content)
  }
  return ''
}

/** What an Agent call's own input says about a workflow spawn: `workflow:*` is the plugin's subagent types; the label is the queue line's id of `drive <ID>`, else the description. */
export function spawnOf(input: unknown): { role: string; label: string; model: string } | undefined {
  const i = (input ?? {}) as { subagent_type?: unknown; description?: unknown; model?: unknown }
  const type = typeof i.subagent_type === 'string' ? /^workflow:([A-Za-z0-9_-]+)$/.exec(i.subagent_type)?.[1] : undefined
  if (!type) return undefined
  const description = typeof i.description === 'string' ? i.description.trim() : ''
  return { role: type, label: /^drive (\S+)$/.exec(description)?.[1] ?? (description !== '' ? description : type), model: typeof i.model === 'string' ? i.model : '' }
}

/** The id of the agent an Agent call launched: the stored result's `agentId` (an object), else the `agentId:` line of a text reply. */
export function agentIdOf(output: unknown): string | undefined {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    const id = (output as { agentId?: unknown }).agentId
    if (typeof id === 'string' && id !== '') return id
  }
  return /agentId: ([A-Za-z0-9]+)/.exec(outputText(output))?.[1]
}

/** The model an agent runs on, as the harness names it (`claude-haiku-5-5` is `haiku 5.5`); the call's own alias until the result says. */
export function modelOf(output: unknown, alias = ''): string {
  const r = output && typeof output === 'object' ? (output as { resolvedModel?: unknown }).resolvedModel : undefined
  if (typeof r !== 'string' || r === '') return alias
  const m = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(r)
  return m ? `${m[1]} ${m[2]}.${m[3]}` : r
}

/** The state a `transition` / `start` reply names: the `← ACTIVE` frame when a stack is printed, else the flat `<workflow> @ <state>` line or the one-line `SESSION: <id> @ <state>` of `start({ reply: "id" })`. */
export function movedTo(o: unknown): string | undefined {
  const t = outputText(o)
  const frame = /^\s*\[\d+\]\s+[A-Za-z0-9_.-]+ @ ([A-Za-z0-9_.-]+)[^\n]*←\s*ACTIVE/m.exec(t)
  if (frame) return frame[1]
  return /^(?:SESSION: )?([A-Za-z0-9_.-]+) @ ([A-Za-z0-9_.-]+)/m.exec(t)?.[2]
}

/** Opens the Pool tab and reads the pool at once (the next refresh keeps it fresh while the tab stays open). */
async function openPool($: any): Promise<void> {
  await update($, view, () => 'pool')
  await loadPool($)
}

/** `N` of `/wf-window N` / `/wf-reserve N`: a whole number ≥ 0 and nothing else; undefined for any other text. */
export function countOf(args: string): number | undefined {
  const t = args.trim()
  return /^\d{1,6}$/.test(t) ? Number(t) : undefined
}

/** The dispatcher calls a grown window's `wf-queue` answer names (`SendMessage({ to: "<agent>", message: "<m>" })`): what wakes a dispatcher agent that holds the queue. A line that says to send only once the session stands at `collect`, and a `transition(...)` for a session the main conversation drives, are left out. */
export function wakesOf(stdout: string): { agent: string; message: string }[] {
  return stdout
    .split('\n')
    .filter(line => !line.includes('once it stands at collect'))
    .flatMap(line => {
      const m = /SendMessage\(\{ to: "([^"]+)", message: "([^"]+)" \}\)/.exec(line)
      return m ? [{ agent: m[1]!, message: m[2]! }] : []
    })
}

/** The agent reads its current state, admitted lines and any held parent answers. */
export const DISPATCH_WAKE = 'dispatch'

/** An answer wake waits for the dispatcher to be back at collect or dispatch. A session the workflow module drives takes its wakes in its own pass. */
export function wakesOwed(rows: readonly SessionRow[], sentKeys: ReadonlySet<string>): { key: string; agent: string }[] {
  return rows.flatMap(r => {
    if (r.wake === undefined || r.agent === '' || r.agent === MODULE_DISPATCHER_ID || sentKeys.has(`${r.id}:${r.wake}`)) return []
    if (r.wake.startsWith('answer:') && r.state !== 'collect' && r.state !== 'dispatch') return []
    return [{ key: `${r.id}:${r.wake}`, agent: r.agent }]
  })
}

/** The owed wakes already sent, so a refresh that still reads the same `wake_owed` sends nothing twice; it keeps only keys a session still carries. */
const wakesSent = new Set<string>()

/** The owed wakes the host refuses until the user asks, by key: the pane draws a line for each, and none is retried or handed to main. */
const wakesWaitingForUser = new Map<string, string>()

/** The wakes that failed to land and were not handed over, logged once per key and reason. */
const wakesLogged = new Set<string>()

type WakeCommand = (action: 'claim' | 'prepare' | 'release' | 'confirm', token?: string) => string[]
type WakeFinalization = { argv: string[]; running: boolean }
const wakeFinalizations = new Set<WakeFinalization>()

async function runWakeCommand($: any, argv: string[]): Promise<string | undefined> {
  try {
    const reply = await $.process.run(argv, { timeoutMs: 20000 })
    if (reply.exitCode !== 0) throw new Error(String(reply.stderr || reply.stdout).trim() || `exit ${reply.exitCode}`)
    return String(reply.stdout).trim()
  } catch (err) {
    await $.ui.log(`plan pane wake ${argv[2] === '--window-wake' ? argv[3] : argv[2]}: ${String(err).split('\n')[0]}`)
  }
}

async function finalizeWake($: any, pending: WakeFinalization): Promise<boolean> {
  if (pending.running) return false
  pending.running = true
  try {
    const done = await runWakeCommand($, pending.argv) !== undefined
    if (done) wakeFinalizations.delete(pending)
    return done
  } finally {
    pending.running = false
  }
}

async function finishWake($: any, command: WakeCommand, token: string, delivered: boolean): Promise<boolean> {
  const pending = { argv: command(delivered ? 'confirm' : 'release', token), running: false }
  wakeFinalizations.add(pending)
  return await finalizeWake($, pending) && delivered
}

async function sendClaimedWake($: any, command: WakeCommand, send: (token: string, message?: string) => Promise<boolean | undefined>): Promise<boolean> {
  const token = await runWakeCommand($, command('claim'))
  if (!token) return false
  const prepared = await runWakeCommand($, command('prepare', token))
  const delivered = (prepared === 'ok' || prepared?.startsWith('ok\n')) && await send(token, prepared.slice(3) || undefined).catch(() => false)
  // A dispatcher-start turn validates and finishes its own wake after reaching idle.
  return delivered === undefined ? false : finishWake($, command, token, delivered)
}

async function scheduleWake($: any, send: () => Promise<unknown>): Promise<boolean> {
  // A reload cancels timers that have not fired. Take the durable claim only
  // inside the callback, where prompt.submit also has background context.
  try {
    await $.clock.after(0, async () => { await send() })
    return true
  } catch {
    return false
  }
}

async function ownerWakeCommand($: any, session: string, key: string): Promise<WakeCommand | undefined> {
  const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
  if (!root) return undefined
  const [dir, owner] = await Promise.all([paneStateDir($), $.session.id()])
  return (action, token) => ['node', `${root}/build/session-cli.js`, `${action}-owner-wake`, dir, owner, session, key, ...(token ? [token] : [])]
}

async function submitWake($: any, text: string, wakeId: string): Promise<boolean> {
  try {
    const result = await $.prompt.submit({ text })
    if (result?.drop) throw new Error(result.drop)
    return true
  } catch (err) {
    $.ui.log(`plan pane wake ${wakeId}: ${String(err).split('\n')[0]}`)
    return false
  }
}

export function sendMainWake($: any, command: WakeCommand, text: string, wakeId: string, onSettled?: (delivered: boolean) => void): Promise<boolean> {
  return scheduleWake($, async () => {
    let delivered = false
    try {
      delivered = await sendClaimedWake($, command, async token => {
        // An answer recorded after this read can still reach main once: the read
        // and prompt.submit are separate host operations.
        const latest = await runWakeCommand($, command('prepare', token))
        if (latest !== 'ok' && !latest?.startsWith('ok\n')) return false
        return submitWake($, `${latest.slice(3) || text}\n\nWake ID: ${wakeId}`, wakeId)
      })
    } finally {
      onSettled?.(delivered)
    }
  })
}

async function sendMainWakes($: any, rows: readonly SessionRow[]): Promise<void> {
  for (const row of rows) {
    const wake = row.mainWake
    if (!wake) continue
    const command = await ownerWakeCommand($, row.id, `main:${wake.id}`)
    if (command) await sendMainWake($, command, wake.message, wake.id)
  }
}

/** The hand-backs being delivered by this module right now, as `session:id`: one send in flight per record. */
const handbacksSending = new Set<string>()

type HandbackDelivery = { key: string; id: string; command: WakeCommand }

/** One prompt of the lines of every record it could claim; each record is confirmed or released by its own claim. */
async function submitHandbacks($: any, batch: readonly HandbackDelivery[]): Promise<void> {
  const claimed: (HandbackDelivery & { token: string })[] = []
  for (const h of batch) {
    const token = await runWakeCommand($, h.command('claim'))
    if (token) claimed.push({ ...h, token })
  }
  // the lines are read after the last claim, so a record answered meanwhile is left out
  const ready: (HandbackDelivery & { token: string; line: string })[] = []
  for (const h of claimed) {
    const prepared = await runWakeCommand($, h.command('prepare', h.token))
    const line = prepared?.startsWith('ok\n') ? prepared.slice(3) : ''
    if (line) ready.push({ ...h, line })
    else await finishWake($, h.command, h.token, false)
  }
  if (ready.length === 0) return
  const delivered = await submitWake($, ready.map(h => h.line).join('\n'), ready.map(h => h.id).join(' '))
  for (const h of ready) await finishWake($, h.command, h.token, delivered)
}

/**
 * Delivers the hand-backs the engine recorded on the owner's dispatching sessions (`context.handbacks`): those pending
 * together go to the owning conversation as one prompt, one line each, and each is acknowledged by its own durable claim
 * only after the host took the prompt. A record already acknowledged is not listed again, and one claimed but never
 * acknowledged (the module died) is taken again.
 */
async function sendHandbacks($: any, rows: readonly SessionRow[]): Promise<void> {
  const live = new Set(rows.flatMap(r => (r.handbacks ?? []).map(h => `${r.id}:${h.id}`)))
  for (const k of handbacksSending) if (!live.has(k)) handbacksSending.delete(k)
  if (live.size === 0) return
  const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
  if (!root) return
  const [dir, owner] = await Promise.all([paneStateDir($), $.session.id()])
  const batch: HandbackDelivery[] = rows.flatMap(row => (row.handbacks ?? [])
    .filter(h => !handbacksSending.has(`${row.id}:${h.id}`))
    .map(h => ({
      key: `${row.id}:${h.id}`,
      id: h.id,
      command: (action, token) => ['node', `${root}/build/session-cli.js`, `${action}-handback`, dir, owner, row.id, h.id, ...(token ? [token] : [])],
    })))
  if (batch.length === 0) return
  for (const h of batch) handbacksSending.add(h.key)
  const done = () => { for (const h of batch) handbacksSending.delete(h.key) }
  const scheduled = await scheduleWake($, async () => {
    try {
      await submitHandbacks($, batch)
    } finally {
      done()
    }
  })
  if (!scheduled) done()
}

/**
 * The restart pickup's continuation turn. A submit that returns proves no turn (the host can lose a start-up turn
 * before the model), so `confirm` only records it: the CLI keeps the wake until a turn ends and offers it again,
 * with a backoff, while none does.
 */
async function sendPickupWake($: any): Promise<void> {
  const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
  if (!root) return
  const [dir, owner] = await Promise.all([paneStateDir($), $.session.id()])
  await scheduleWake($, async () => {
    const [now, isBusy] = await Promise.all([$.clock.now(), isSessionBusy($)])
    const command: WakeCommand = (action, token) =>
      ['node', `${root}/build/session-cli.js`, `${action}-pickup-wake`, dir, owner,
        ...(action === 'claim' ? [String(now), isBusy ? 'busy' : 'idle'] : token ? [token] : [])]
    const token = await runWakeCommand($, command('claim'))
    if (!token) return
    // Prepare builds the instructions from the live sessions still owned by this host.
    const text = await runWakeCommand($, command('prepare', token))
    await finishWake($, command, token, !!text && await submitWake($, text, 'restart pickup'))
  })
}

async function sendDispatcherWake($: any, agent: string, text: string): Promise<{ isDelivered: boolean; reason?: string } | undefined> {
  return $.session.send({ to: { agentId: agent }, text }).catch(() => undefined)
}

function replaceDispatcher(row: SessionRow, text: string): string {
  const id = JSON.stringify(row.id)
  const refill = row.state === 'collect' && text === 'lines added' ? ' Then send the new dispatcher `refill`.' : ''
  return `Dispatcher session ${row.id} is at ${row.state} and its linked agent is gone. Read status({ session_id: ${id}, key: "dispatcher_call" }), then spawn and link the replacement using that DRIVER block. Once link_agent succeeds, send it \`continue\`.${refill}`
}

function resumeDispatcher(row: SessionRow, agent: string, text: string): string {
  return `Dispatcher session ${row.id} still needs a wake. Read status({ session_id: ${JSON.stringify(row.id)} }) to verify that this wake is still needed and the same agent is linked. Resume it with SendMessage({ to: ${JSON.stringify(agent)}, message: ${JSON.stringify(text)} }).`
}

/** `ended`: the host lists the agent as finished; `absent`: a long-ended agent the host dropped from its list; undefined: listed live, or no list. */
async function dispatcherEnd($: any, agent: string): Promise<'ended' | 'absent' | undefined> {
  const agents: { id: string; status: string }[] | undefined = await $.agent.list().catch(() => undefined)
  if (!agents) return undefined
  const listed = agents.find(a => a.id === agent)
  if (listed === undefined) return 'absent'
  return ['completed', 'failed', 'killed'].includes(listed.status) ? 'ended' : undefined
}

/** The host refuses even main's resume until the user asks: no main handoff can help, only the owner. */
export function stoppedUntilUserAsks(reason: string): boolean {
  return reason.includes('stays stopped until the user asks')
}

/** A refusal that says the message resumed nothing: main's own SendMessage is the way back. */
export function notResumed(reason: string): boolean {
  return reason.includes('was not resumed')
}

const wakesSending = new Set<string>()

function logWakeOnce($: any, key: string, line: string): void {
  if (wakesLogged.has(key)) return
  wakesLogged.add(key)
  $.ui.log(`plan pane wake ${key}: ${line}`)
}

/** A queued agent send keeps its prepared claim until refresh sees progress or the CLI asks for a main wake. */
async function sendOwedWakes($: any, sessions: readonly SessionRow[]): Promise<boolean> {
  const live = new Set(sessions.flatMap(r => (r.wake !== undefined ? [`${r.id}:${r.wake}`] : [])))
  for (const k of wakesSent) if (!live.has(k)) wakesSent.delete(k)
  for (const k of wakesWaitingForUser.keys()) if (!live.has(k)) wakesWaitingForUser.delete(k)
  for (const k of wakesLogged) if (!live.has(k)) wakesLogged.delete(k)
  let pending = false
  for (const w of wakesOwed(sessions, wakesSent)) {
    if (wakesSending.has(w.key)) {
      pending = true
      continue
    }
    wakesSending.add(w.key)
    let mainScheduled = false
    try {
      const row = sessions.find(r => `${r.id}:${r.wake}` === w.key)
      if (!row) continue
      const command = await ownerWakeCommand($, row.id, `agent:${row.wake}`)
      if (!command) continue
      const message = row.wake?.startsWith('window-refill:') ? 'lines added' : DISPATCH_WAKE
      const token = await runWakeCommand($, command('claim'))
      if (!token) {
        pending = true
        continue
      }
      let handoff = resumeDispatcher(row, w.agent, message)
      if (token !== 'fallback') {
        const prepared = await runWakeCommand($, command('prepare', token))
        const ready = prepared === 'ok' || prepared?.startsWith('ok\n')
        const agent = (ready && prepared?.slice(3)) || w.agent
        const result = ready ? await sendDispatcherWake($, agent, message) : undefined
        pending = true
        if (result?.isDelivered === true) continue
        await finishWake($, command, token, false)
        const reason = result?.reason ?? ''
        if (stoppedUntilUserAsks(reason)) {
          wakesWaitingForUser.set(w.key, agent)
          wakesSent.add(w.key)
          logWakeOnce($, w.key, `agent ${agent} stays stopped until the user asks; no main handoff can resume it`)
          continue
        }
        const end = ready ? await dispatcherEnd($, agent) : undefined
        if (notResumed(reason) || end === 'ended') handoff = resumeDispatcher(row, agent, message)
        else if (reason.includes('no live teammate of this session has the address') &&
                 (row.state === 'dispatch' || row.state === 'collect')) handoff = replaceDispatcher(row, message)
        else if (end === 'absent') handoff = resumeDispatcher(row, agent, message)
        else {
          logWakeOnce($, w.key, `agent ${agent} not woken, retried on refresh: ${reason || 'the send threw'}`)
          continue
        }
      }
      const main = await ownerWakeCommand($, row.id, `agent-main:${row.wake}`)
      if (!main) continue
      mainScheduled = await sendMainWake($, main, handoff, w.key, delivered => {
        if (delivered) wakesSent.add(w.key)
        wakesSending.delete(w.key)
      })
      pending = true
    } finally {
      if (!mainScheduled) wakesSending.delete(w.key)
    }
  }
  return pending
}

/** The driver wakes this module sends right now, by `session:key`: one send in flight each. */
const driverWakesSending = new Set<string>()

/**
 * The wake of each answered wait's linked driver, sent once its line runs (`prepare` answers nothing while it
 * awaits a slot): the host's result says whether the driver got it; one it delivers nothing to is gone, and the
 * CLI records that and wakes whoever spawns drivers. A module-mode dispatcher wakes its drivers in its own pass.
 */
async function sendDriverWakes($: any, rows: readonly SessionRow[]): Promise<void> {
  for (const row of rows) {
    const wake = row.driverWake
    if (!wake || rows.find(r => r.id === row.parent)?.agent === MODULE_DISPATCHER_ID) continue
    const sending = `${row.id}:${wake.key}`
    if (driverWakesSending.has(sending)) continue
    driverWakesSending.add(sending)
    try {
      const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
      if (!root) return
      const [dir, owner] = await Promise.all([paneStateDir($), $.session.id()])
      const argv = (action: string, ...rest: string[]) => ['node', `${root}/build/session-cli.js`, `${action}-driver-wake`, dir, owner, row.id, wake.key, ...rest]
      const command: WakeCommand = (action, token) => argv(action, ...(token ? [token] : []))
      const token = await runWakeCommand($, command('claim'))
      if (!token) continue
      const prepared = await runWakeCommand($, command('prepare', token))
      if (!prepared?.startsWith('ok\n')) {
        await finishWake($, command, token, false)
        continue
      }
      const result = await sendDispatcherWake($, prepared.slice(3), continueText(row.id, 'its owner answered its human wait'))
      if (!result || result.isDelivered) await finishWake($, command, token, result?.isDelivered === true)
      else {
        const reason = result.reason ?? 'no reason given'
        await runWakeCommand($, argv('refuse', token, stoppedByUser(reason) ? `stopped by the user: ${reason}` : reason))
      }
    } finally {
      driverWakesSending.delete(sending)
    }
  }
}

/** The workflow MCP server as the host's MCP calls name it. */
const WF_SERVER = 'plugin:workflow:wf'

/** Module mode's memory of this module instance (src/module-dispatch.ts holds the truth; a reload loses only repeats). */
const dispatchMemory = moduleMemory()
/** The dispatching sessions a module pass runs on now: one pass per session at a time. */
const passing = new Set<string>()
/** The drivers this instance spawned, by agent id → their dispatching session, until the state files show the link. */
const spawnedDrivers = new Map<string, string>()

/** The text of a workflow tool's result; an error result throws its text. */
function mcpText(result: any): string {
  const text = Array.isArray(result?.content)
    ? result.content.filter((c: any) => c?.type === 'text').map((c: any) => String(c.text)).join('\n')
    : String(result ?? '')
  if (result?.isError) throw new Error(text)
  return text
}

/** The host and engine calls of a module pass over dispatching session `session`. */
export function moduleIO($: any, session: string): ModuleIO {
  return {
    call: async (tool, args) => mcpText(await $.mcp.call(WF_SERVER, tool, args)),
    spawn: async (spec: DriverSpawn) => {
      // the host takes no effort per spawn: the agent type's own applies
      const r = await $.agent.spawn({ prompt: spec.prompt, subagentType: spec.subagentType, model: spec.model, description: spec.description })
      if (r?.agentId) spawnedDrivers.set(r.agentId, session)
      return r?.agentId ? { agentId: r.agentId } : { deny: r?.deny ?? 'the host started no agent' }
    },
    send: async (agent, text) => (await $.session.send({ to: { agentId: agent }, text })) ?? { isDelivered: false, reason: 'no answer' },
    now: () => Date.now(),
    log: line => void $.ui.log(`workflow module ${session}: ${line}`),
  }
}

/** The host's view of an agent for the restart wake: listed live, listed ended, or absent from its list. */
async function agentStatuses($: any): Promise<((agent: string) => 'live' | 'ended' | 'absent') | undefined> {
  const agents: { id: string; status: string }[] | undefined = await $.agent.list().catch(() => undefined)
  if (!agents) return undefined
  const by = new Map(agents.map(a => [a.id, a.status]))
  return agent => {
    const status = by.get(agent)
    if (status === undefined) return 'absent'
    return ['completed', 'failed', 'killed'].includes(status) ? 'ended' : 'live'
  }
}

/**
 * Runs the module's pass, in a timer (a spawn there counts as from no hook, at depth 1), on each dispatching session of
 * this conversation the workflow module drives: first the restart wake of drivers the host no longer lists, then the pass.
 */
async function runModulePasses($: any, rows: readonly SessionRow[]): Promise<void> {
  const mine = rows.filter(r => r.agent === MODULE_DISPATCHER_ID && r.parent === '' && !passing.has(r.id))
  if (mine.length === 0) return
  const statusOf = await agentStatuses($)
  for (const row of mine) {
    passing.add(row.id)
    const scheduled = await scheduleWake($, async () => {
      const io = moduleIO($, row.id)
      try {
        if (statusOf) await wakeDrivers(io, row.id, dispatchMemory, statusOf, 'continuing after a restart')
        const moves = await modulePass(io, row.id, dispatchMemory)
        if (moves.length > 0) io.log(`took ${moves.join(', ')}`)
      } catch (err) {
        io.log(String(err).split('\n')[0] ?? '')
      } finally {
        passing.delete(row.id)
      }
    })
    if (!scheduled) passing.delete(row.id)
  }
}

/** A Claude usage limit has reset for a session the module drives: it wakes every running driver itself, then confirms the wake. */
async function moduleLimitWake($: any, row: SessionRow, key: string): Promise<void> {
  const command = await ownerWakeCommand($, row.id, key)
  if (!command) return
  await scheduleWake($, async () => {
    const token = await runWakeCommand($, command('claim'))
    if (!token) return
    const prepared = await runWakeCommand($, command('prepare', token))
    let woken = false
    if (prepared === 'ok' || prepared?.startsWith('ok\n')) {
      await wakeDrivers(moduleIO($, row.id), row.id, moduleMemory(), () => 'absent', 'continuing after the Claude usage limit reset', true).catch(() => 0)
      woken = true
    }
    await finishWake($, command, token, woken)
  })
}

/** The dispatching session the module drives for driver `agent`: its own spawn, else the state files' link. */
function moduleDriverSession(rows: readonly SessionRow[], agent: string): string | undefined {
  const spawned = spawnedDrivers.get(agent)
  if (spawned) return spawned
  const task = rows.find(r => r.agent === agent && r.parent !== '')
  const parent = task ? rows.find(r => r.id === task.parent) : undefined
  return parent?.agent === MODULE_DISPATCHER_ID ? parent.id : undefined
}

async function queueCli($: any): Promise<string | undefined> {
  const root = ((await $.process.hookEnv()) as { CLAUDE_PLUGIN_ROOT?: string } | undefined)?.CLAUDE_PLUGIN_ROOT
  if (typeof root === 'string' && root !== '') return `${root}/scripts/wf-queue`
}

// The host can queue this prompt behind a running turn. Carry only the request
// coordinates so the turn can check admission before it receives any instructions.
const WINDOW_WAKE_TURN = 'Plan pane dispatcher-start wake: '

function windowWakeRequest(text: string): [string, string, string] | undefined {
  const marker = text.indexOf(WINDOW_WAKE_TURN)
  if (marker === -1) return
  const request: unknown = JSON.parse(text.slice(marker + WINDOW_WAKE_TURN.length).split('\n', 1)[0]!)
  if (Array.isArray(request) && request.length === 3 && request.every(value => typeof value === 'string' && value !== ''))
    return [request[0], request[1], request[2]]
}

const WINDOW_WAKE_RECOVERY = 'Run /wf-window recover in the conversation that should start the dispatcher.'

type WindowWakeResult = { stdout: string; woken: number; startPending: boolean; recoveryNeeded?: true; submitting?: true }
async function processWindowWake($: any, cli: string, file: string, recover = false): Promise<WindowWakeResult | undefined> {
  const argv = [cli, file, '--window-wake']
  const wake = await $.process.run(argv, { timeoutMs: 120000 }).catch(() => undefined)
  if (wake?.exitCode !== 0) return undefined
  const stdout = String(wake.stdout)
  const start = stdout.split('\n').find(line => line.startsWith('note: The queue ') && line.includes('Start a dispatcher session'))
  const request = /^window_wake_start(_unowned)? (\S+)$/m.exec(stdout)
  const unowned = request?.[1] !== undefined
  let woken = 0
  if (recover && !unowned) return { stdout, woken, startPending: false }
  if (start) {
    const id = request?.[2]
    if (!id) return { stdout, woken, startPending: true }
    if (unowned && !recover) return { stdout, woken, startPending: true, recoveryNeeded: true }
    const conversation = await $.session.id()
    const command: WakeCommand = (action, token) => [
      ...argv, unowned && action === 'claim' ? 'recover' : action, id, token ?? conversation,
    ]
    const scheduled = await scheduleWake($, () => sendClaimedWake($, command, async token =>
      await submitWake($, `${WINDOW_WAKE_TURN}${JSON.stringify([file, id, token])}\nAct only on dispatcher-start instructions attached to this turn.`, id) ? undefined : false))
    return { stdout, woken, startPending: true, ...(scheduled ? { submitting: true } : {}) }
  }
  for (const w of wakesOf(stdout)) {
    if ((await sendDispatcherWake($, w.agent, w.message))?.isDelivered === true) woken++
  }
  return { stdout, woken, startPending: false }
}

/** The queue view of the last refresh; a command run before any refresh has read one waits for the first. */
async function queueNow($: any): Promise<QueueView | null> {
  return ((await read($, snap)) ?? (await refresh($, false)))?.queue ?? null
}

/** The queue with its reserve set to `n` (the key is absent for 0, as `queueView` leaves it). */
function withReserve(q: QueueView, n: number): QueueView {
  const { reserve: _r, ...rest } = q
  return n > 0 ? { ...rest, reserve: n } : rest
}

/** The queue with one of its numbers set to `n`. */
function withKnob(q: QueueView, knob: Knob, n: number): QueueView {
  if (knob === 'reserve') return withReserve(q, n)
  if (knob === 'window') return { ...q, window: n }
  return q.cloud === undefined ? q : { ...q, cloud: { ...q.cloud, slots: n } }
}

/** What `/wf-window` and `/wf-reserve` print with no N: the header's numbers as the last refresh read them. */
function knobsText(q: QueueView): string {
  const cloud = q.cloud === undefined ? '' : `, ${q.cloud.slots === undefined ? '' : `cloud_slots ${q.cloud.slots}, `}in the cloud ${q.cloud.running.length}`
  return `batch_size ${q.window}, reserve_slots ${q.reserve ?? 0} (running ${q.running.length})${cloud}`
}

type Knob = 'window' | 'reserve' | 'cloud'

/**
 * Sets the window (`batch_size`), the reserve (`reserve_slots`) or the cloud window (`cloud_slots`, only where the header
 * has it: its write wakes nobody) of the queue the pane shows through this engine's own `wf-queue`. A grown window, or a reserve raise that makes a line admissible, can wake the dispatcher agent or message
 * the main conversation that owns the session. Returns the command's text and the toast of a button press: the toast is ONE short line, no newline, since
 * `$.ui.toast` shows a single clipped line and draws a `\n` as `�`; its reason stays in the queue header.
 */
async function setKnob($: any, knob: Knob, n: number, why: string): Promise<{ text: string; toast: string }> {
  const both = (line: string): { text: string; toast: string } => ({ text: line, toast: toastLine(line) })
  const q = await queueNow($)
  if (!q) return both('No work queue in this session.')
  const cli = await queueCli($)
  if (!cli) return both("This engine's wf-queue is not found (no plugin root): run wf-queue by hand.")
  const was = knob === 'window' ? q.window : knob === 'cloud' ? (q.cloud?.slots ?? 0) : (q.reserve ?? 0)
  const grew = n > was
  const key = knob === 'window' ? 'batch_size' : knob === 'cloud' ? 'cloud_slots' : 'reserve_slots'
  const argv = [cli, q.file, ...(knob === 'window'
    ? ['--batch-size', String(n), '--reason', why, '--defer-wake', '--conversation', await $.session.id()]
    : knob === 'cloud' ? ['--header-set', `${key}=${n}`]
    : ['--header-set', `${key}=${n}`, '--defer-wake', '--conversation', await $.session.id()])]
  const res = await $.process.run(argv, { timeoutMs: 20000 }).catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }))
  if (res.exitCode !== 0) {
    const why1 = String(res.stderr || res.stdout).trim().split('\n')[0] ?? 'wf-queue failed'
    return { text: `${key} not changed: ${why1}`, toast: toastLine(`not changed: ${why1}`) }
  }
  // the number shows at once, so the next press (run after this one: see `windowChange`) steps from it
  await update($, snap, cur => (cur?.queue ? { ...cur, queue: withKnob(cur.queue, knob, n) } : cur))
  const head = String(res.stdout).trim().split('\n')[0] ?? ''
  const moved = `${knob} ${was} → ${n}`
  // the cloud window starts nothing here, so there is no dispatcher to wake: only a fill that failed is worth a line
  if (knob === 'cloud') {
    const note = String(res.stdout).split('\n').find(line => line.startsWith('note: the cloud window was not filled'))
    return note ? { text: `${head}\n${note}`, toast: toastLine(`${moved} · not filled`) } : { text: head, toast: moved }
  }
  const label = knob
  const pending = String(res.stdout).includes('note: dispatcher wake pending.')
  if (!grew && !pending) return { text: head, toast: moved }
  let woken = 0
  // a reserve raise wakes only when `wf-queue` recorded one: it made a line admissible
  if (knob === 'window' || pending) {
    const wakePending = () => ({ text: `${head}\nDispatcher wake pending. The owning pane retries on refresh.`, toast: toastLine(`${moved} · wake pending`) })
    const wake = pending ? await processWindowWake($, cli, q.file) : undefined
    if (wake?.recoveryNeeded) return { text: `${head}\n${WINDOW_WAKE_RECOVERY}`, toast: 'Run /wf-window recover' }
    if (pending && (!wake || wake.startPending)) return wakePending()
    const stdout = wake?.stdout ?? String(res.stdout)
    woken += wake?.woken ?? 0
    const mainWakeSession = /^note: The queue can admit work\. Dispatcher session (\S+) is at /m.exec(stdout)?.[1]
    if (pending || mainWakeSession ||
        stdout.includes('the plan pane sends its owed wake.')) {
      const snapshot = await build($)
      await sendMainWakes($, snapshot.sessions)
      const owedPending = await sendOwedWakes($, snapshot.sessions)
      if (owedPending || snapshot.sessions.some(row => row.mainWake) ||
          (mainWakeSession && !snapshot.sessions.some(row => row.id === mainWakeSession))) return wakePending()
    }
    if (!pending) {
      for (const w of wakesOf(stdout)) {
        if ((await sendDispatcherWake($, w.agent, w.message))?.isDelivered === true) woken++
      }
    }
    const failed = stdout.split('\n').find(line => line.startsWith('note: the automatic pick failed'))
    if (failed) return { text: `${head}\n${failed}`, toast: toastLine(`${moved} · pick failed`) }
  }
  const idle = knob === 'window' ? 'takes effect at the next land (a window that grows admits nothing by itself)' : 'takes effect at the next land'
  return {
    text: `${head}\n${woken > 0 ? `the dispatcher is woken: the grown ${label} admits at once` : idle}`,
    toast: `${moved} · ${woken > 0 ? 'woken' : 'next land'}`,
  }
}

/** The widest a toast line goes: `$.ui.toast` showed about 35 columns of a 40-character line (the owner's report) and clips what is longer, from both ends. */
const TOAST_WIDTH = 32

/** A text as a toast: its first line only, cut with `…` at `TOAST_WIDTH`. */
function toastLine(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length <= TOAST_WIDTH ? line : `${line.slice(0, TOAST_WIDTH - 1)}…`
}

async function recoverWindowWake($: any): Promise<string> {
  const q = await queueNow($)
  if (!q) return 'No work queue in this session.'
  const cli = await queueCli($)
  if (!cli) return "This engine's wf-queue is not found (no plugin root)."
  const wake = await processWindowWake($, cli, q.file, true)
  if (!wake) return 'Could not check the pending dispatcher wake.'
  if (wake.submitting) return 'Dispatcher start request pending for this conversation.'
  if (wake.startPending) return 'Dispatcher wake recovery did not finish. If assigned here, the pane retries it on refresh.'
  return 'No unowned dispatcher-start request is pending.'
}

/**
 * Sets or prints a window or reserve. `/wf-window recover` takes ownership of an older start request. `/wf-window cloud [N]`
 * is the cloud window's, read only for a queue whose header has `cloud_slots`: anywhere else `cloud` is a bad N, and no
 * hint or description names it.
 */
async function knobCommand($: any, knob: 'window' | 'reserve', args: string): Promise<{ text: string; isTextDisplayOnly: true }> {
  const name = knob === 'window' ? '/wf-window' : '/wf-reserve'
  if (knob === 'window' && args.trim() === 'recover') {
    return { text: await windowChange(() => recoverWindowWake($)), isTextDisplayOnly: true }
  }
  if (args.trim() === '') {
    const q = await queueNow($)
    return { text: q ? knobsText(q) : 'No work queue in this session.', isTextDisplayOnly: true }
  }
  const cloudArg = knob === 'window' ? /^cloud(?:\s+(.*))?$/.exec(args.trim()) : null
  const cloud = cloudArg ? (await queueNow($))?.cloud : undefined
  if (cloudArg && cloud?.slots !== undefined) {
    const value = cloudArg[1] ?? ''
    if (value === '') return { text: `cloud_slots ${cloud.slots} (in the cloud ${cloud.running.length})`, isTextDisplayOnly: true }
    const slots = countOf(value)
    if (slots === undefined) return { text: `${name} cloud N: N is a whole number ≥ 0, not "${value}".`, isTextDisplayOnly: true }
    return { text: (await windowChange(() => setKnob($, 'cloud', slots, `owner, ${name}`))).text, isTextDisplayOnly: true }
  }
  const n = countOf(args)
  if (n === undefined) return { text: `${name} N: N is a whole number ≥ 0, not "${args.trim()}".`, isTextDisplayOnly: true }
  const set = () => setKnob($, knob, n, `owner, ${name}`)
  return { text: (await windowChange(set)).text, isTextDisplayOnly: true }
}

// Serialize window and reserve changes and refresh recovery through delivery and acknowledgment.
let windowChanges: Promise<unknown> = Promise.resolve()
function windowChange<T>(change: () => Promise<T>): Promise<T> {
  const next = windowChanges.then(change, change)
  windowChanges = next
  return next
}

/** A press on the Running or Cloud row's `−` / `+`: one step off the number the last press or refresh left; a step below 0 does nothing. The answer is a toast. The reserve has no button. */
function knobPress($: any, knob: 'window' | 'cloud', delta: number): Promise<void> {
  const step = async (): Promise<void> => {
    const q = await queueNow($)
    const current = knob === 'window' ? q?.window : q?.cloud?.slots
    if (current === undefined) return
    const n = stepped(current, delta)
    if (n === undefined) return
    $.ui.toast((await setKnob($, knob, n, 'owner, plan pane')).toast)
  }
  return windowChange(step)
}

/** Presses of the Pool tab's budget `−` / `+`, one after the other: each steps from the pool as the press before it left it. */
let budgetPresses: Promise<void> = Promise.resolve()

/**
 * A press on the Pool tab's budget `−` / `+`: this engine's own `wf-run --budget-by ±1` moves `budget` of the pool's
 * `config.yaml` under the pool lock (machine-wide: every session and project) and admits what a raise now fits. The row
 * shows the new budget at once; the answer is a one-line toast, like the window's.
 */
function budgetPress($: any, delta: number): Promise<void> {
  const step = async (): Promise<void> => {
    const root = ((await $.process.hookEnv()) as { CLAUDE_PLUGIN_ROOT?: string } | undefined)?.CLAUDE_PLUGIN_ROOT
    if (typeof root !== 'string' || root === '') return $.ui.toast(toastLine("not changed: no plugin root for wf-run"))
    const res = await $.process.run([`${root}/scripts/wf-run`, '--budget-by', String(delta)], { timeoutMs: 20000 }).catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }))
    if (res.exitCode !== 0) return $.ui.toast(toastLine(`not changed: ${String(res.stderr || res.stdout).trim().split('\n')[0] ?? 'wf-run failed'}`))
    const line = String(res.stdout).trim().split('\n')[0] ?? ''
    const to = Number(/(\d+)(?: \(the minimum\))?$/.exec(line)?.[1])
    if (Number.isInteger(to)) {
      await update($, poolAtom, cur => (cur?.pool ? { ...cur, pool: { ...cur.pool, budget: to } } : cur))
      await update($, poolCountsAtom, cur => (cur ? { ...cur, budget: to } : cur))
    }
    $.ui.toast(toastLine(line))
  }
  budgetPresses = budgetPresses.then(step, step)
  return budgetPresses
}

/** Registers a command; a name a built-in holds throws, and then that command alone stays off. */
async function registerCommand($: any, name: string, description: string, argumentHint?: string): Promise<void> {
  try {
    await $.command.register(argumentHint === undefined ? { name, description } : { name, description, argumentHint })
  } catch (err) {
    $.ui.log(`${name} is not registered: ${String(err)}`)
  }
}

async function recordLimitNotice($: any, text: string): Promise<void> {
  const agent = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1]?.trim()
  const status = /<status>([^<]+)<\/status>/.exec(text)?.[1]
  const result = /<result>([\s\S]*?)<\/result>/.exec(text)?.[1]?.trim()
  if (!text.trimStart().startsWith('<task-notification>') || status !== 'failed' || !agent || !result ||
      !/^(?:you['’]ve hit your (?:session |usage )?limit\b|(?:api error: )?rate limit reached\b|usage limit reached\b)/i.test(result)) return
  const root = (await $.process.hookEnv())?.CLAUDE_PLUGIN_ROOT
  if (!root) return
  const [dir, owner] = await Promise.all([paneStateDir($), $.session.id()])
  await runWakeCommand($, ['node', `${root}/build/session-cli.js`, 'record-claude-limit', dir, JSON.stringify({
    session_id: owner, agent_id: agent, last_assistant_message: result,
  })])
}

export const register: Register = on => {
  on('session.append', async ($, e, next) => {
    if (e.door !== 'queue' && e.origin.kind === 'task-notification') {
      const block = e.message.content[0]
      if (block?.type === 'text') await recordLimitNotice($, block.text)
      return next(e)
    }
    // The host also raises session.append for the queue record. Only check the
    // request when the owner prompt actually enters the conversation.
    if (e.door === 'queue' || e.agentId !== undefined || e.message.type !== 'user' ||
        e.origin.kind !== 'plugin' || e.origin.name !== 'workflow') return next(e)
    const block = e.message.content[0]
    const request = block?.type === 'text' ? windowWakeRequest(block.text) : undefined
    if (!request) return next(e)
    const [file, id, token] = request
    const cli = await queueCli($)
    if (!cli) return next(e)
    const argv = [cli, file, '--window-wake']
    const command: WakeCommand = (action, credential) => [...argv, action, id, credential ?? '']
    const instruction = await runWakeCommand($, [...argv, 'authorize', id, token, await $.session.id()])
    const text = instruction ? `${instruction}\n\nWake ID: ${id}` : 'The plan pane’s dispatcher-start request is no longer authorized.'
    let delivered = false
    try {
      const result = await next({ ...e, message: { ...e.message, content: [{ type: 'text', text }, ...e.message.content.slice(1)] } })
      delivered = !!instruction && !result.deny
      return result
    } finally {
      await finishWake($, command, token, delivered)
    }
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  // A driver the workflow module drives reports to the module, not to main: its one line needs nothing the engine has
  // not recorded already (what main must hear is a hand-back), so the report is taken and the next pass frees its slot.
  on('agent.report', async ($, e, next) => {
    const s = await read($, snap)
    const session = moduleDriverSession(s?.sessions ?? [], e.agentId)
    if (!session) return next(e)
    const line = e.text.trim().split('\n').at(-1) ?? ''
    await $.ui.log(`workflow module ${session}: driver ${e.agentId} ${e.status}: ${line.slice(0, 200)}`)
    await scheduleWake($, async () => {
      const io = moduleIO($, session)
      try {
        await driverEnded(io, session, e.agentId, e.status, dispatchMemory)
      } catch (err) {
        io.log(String(err).split('\n')[0] ?? '')
      }
      if (!passing.has(session)) {
        passing.add(session)
        try {
          await modulePass(io, session, dispatchMemory)
        } catch (err) {
          io.log(String(err).split('\n')[0] ?? '')
        } finally {
          passing.delete(session)
        }
      }
    })
    return { consumed: 'the workflow module drives this task' }
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  on('session.start', async ($, e, next) => {
    void refresh($)
    $.clock.every(PERIOD_MS, () => void refresh($))
    await registerCommand($, 'wf-plan', 'Toggle the workflow plan pane (running pipelines, next lines, lands)')
    await registerCommand($, 'wf-map', "Print the live workflow map's URL (the engine's dashboard)")
    await registerCommand($, 'wf-window', "Set or print the plan queue's window, or recover an unowned dispatcher start", '[N|recover]')
    await registerCommand($, 'wf-reserve', "Set the plan queue's reserve slots (reserve_slots), or print them with no N", '[N]')
    // a reload keeps an open pane: the band follows the engine's record, not the module's memory
    const isUp = (await $.ui.panes()).some((p: { id: string }) => p.id === PANE)
    await update($, paneOpen, () => isUp)
    return next(e)
  })

  // however the pane closes (the command, Esc, its mark, an unload), the band comes back
  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id === PANE) await update($, paneOpen, () => false)
    return closed
  }).catch(($, e, next) => (next.called ? undefined : next(e)))

  on('command.run', { command: 'wf-plan' }, async $ => {
    const isOpen = await togglePane($)
    return { text: isOpen ? 'Plan pane opened (refreshes every 15 s; /wf-plan again closes it).' : 'Plan pane closed.' }
  }).catch(($, e, next) => (next.called ? next(e) : { text: 'wf-plan failed: see the debug log' }))

  on('command.run', { command: 'wf-map' }, async () => ({ text: `${DASHBOARD}/map` }))

  // The window and the reserve from the prompt, with no model turn: the answer is display-only.
  on('command.run', { command: 'wf-window' }, async ($, e) => knobCommand($, 'window', e.args ?? '')).catch(($, e, next) => (next.called ? next(e) : { text: 'wf-window failed: see the debug log', isTextDisplayOnly: true }))
  on('command.run', { command: 'wf-reserve' }, async ($, e) => knobCommand($, 'reserve', e.args ?? '')).catch(($, e, next) => (next.called ? next(e) : { text: 'wf-reserve failed: see the debug log', isTextDisplayOnly: true }))

  // The band above the prompt is the status line: the root session (◆ with children) and the others' count, the
  // queue's running/next/landed, and a button that toggles the pane. Nothing when this session runs no workflow.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const s = await read($, snap)
    if (!s || s.sessions.length === 0) return next(e)
    const { Text } = $.ui.resolve(e)
    // an agent's transcript in view: the band shows that agent's workflow session (linked by link_agent)
    const viewed = e.props.view?.agentId
    if (viewed) {
      const r = s.sessions.find(x => x.agent === viewed)
      if (!r) return next(e)
      let leaf = r
      for (let i = 0; i < 8; i++) {
        const child = s.sessions.find(c => c.parent === leaf.id)
        if (!child) break
        leaf = child
      }
      const now = await $.clock.now()
      return (
        <Text>
          <Text color={TONE.info}>[{r.tag !== '' ? r.tag : r.workflow}] </Text>
          {r.workflow} @ <Text weight="bold">{r.state}</Text>
          {leaf.id !== r.id ? <Text> › {leaf.workflow} @ <Text weight="bold">{leaf.state}</Text></Text> : null}
          <Text dimColor> {age(now - leaf.since)} · {r.id}</Text>
        </Text>
      )
    }
    if (await read($, paneOpen)) return next(e)
    return draw(statusBandTree(s), $.ui.resolve(e), $)
  })

  // The turn's closing "Waiting for N background agents to finish" names what it waits on: each agent linked to a
  // workflow session (link_agent) as its slice and where its pipeline stands; agents of no session stay counted.
  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    const waiting = e.props.waitingFor
    if (!waiting || e.props.isExpanded || waiting.agents.length === 0) return next(e)
    const s = await read($, snap)
    if (!s) return next(e)
    const byAgent = new Map(s.sessions.filter(r => r.agent !== '').map(r => [r.agent, r]))
    // one entry per slice: a driver and its worker are two agents of one pipeline
    const bySlice = new Map<string, { state: string; agents: number }>()
    let others = 0
    for (const a of waiting.agents) {
      const r = byAgent.get(a.id)
      if (!r) {
        others++
        continue
      }
      // the pipeline that holds this agent's session: its slice, and the deepest state under it
      let top = r
      for (let i = 0; i < 8 && top.tag === '' && top.parent !== ''; i++) top = s.sessions.find(x => x.id === top.parent) ?? top
      let leaf = top
      for (let i = 0; i < 8; i++) {
        const child = s.sessions.find(c => c.parent === leaf.id)
        if (!child) break
        leaf = child
      }
      const label = top.tag !== '' ? top.tag : r.workflow
      const seen = bySlice.get(label)
      bySlice.set(label, { state: leaf.state, agents: (seen?.agents ?? 0) + 1 })
    }
    if (bySlice.size === 0) return next(e)
    const { Text } = $.ui.resolve(e)
    const SHOW = 4
    const slices = [...bySlice]
    const total = waiting.agents.length + waiting.workflows
    const hidden = slices.length - Math.min(slices.length, SHOW)
    const rest = [
      hidden > 0 ? `+${hidden} ${hidden === 1 ? 'slice' : 'slices'}` : '',
      others > 0 ? `+${others} without a session` : '',
      waiting.workflows > 0 ? `+${waiting.workflows} workflow${waiting.workflows === 1 ? '' : 's'}` : '',
    ].filter(x => x !== '')
    return (
      <Text>
        <Text color={TONE.info}>⧗ </Text>
        <Text dimColor>{slices.length} {slices.length === 1 ? 'slice' : 'slices'} · {total} {total === 1 ? 'agent' : 'agents'}: </Text>
        {slices.slice(0, SHOW).map(([label, v], i) => (
          <Text>
            {i > 0 ? <Text dimColor> · </Text> : null}
            <Text color={TONE.info}>{label}</Text> <Text dimColor>{v.state}{v.agents > 1 ? ` ×${v.agents}` : ''}</Text>
          </Text>
        ))}
        {rest.length > 0 ? <Text dimColor> · {rest.join(' · ')}</Text> : null}
      </Text>
    )
  })

  // A background agent's end notification, for an agent of a workflow pipeline: its slice, role and run time, and
  // how it ended — stopped by hand or failed (red, with the step), landed (the commit), or the step it ended at.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const task = e.props.task
    if (e.props.origin.kind !== 'task-notification' || !task?.id || e.props.isExpanded) return next(e)
    const seen = (await read($, agentsSeen))[task.id]
    if (!seen) return next(e)
    const s = await read($, snap)
    const ui = $.ui.resolve(e)
    const land = recentLand(s?.lands ?? [], seen.label, seen.at, await $.clock.now())
    const dur = task.durationMs !== undefined ? age(task.durationMs) || '<1m' : ''
    const end =
      task.status === 'killed' || task.status === 'failed' ? { kind: task.status, state: seen.state } as const
      : land && seen.role === 'driver' ? { kind: 'landed', sha: land.sha } as const
      : { kind: 'ended', state: seen.state } as const
    return draw(endLine(seen.label, seen.role, dur, end), ui, $)
  })

  // An Agent call of a workflow pipeline draws as ONE line in the style of the engine-call group's line (`⚙ [slice] …`),
  // in the place of the harness's row: role, the queue line's id, model, where the pipeline stands (the deepest state
  // under it), its age and the lane link. Before the session is linked the line is read off the call's own input
  // (`workflow:*` subagent type, description); once it ended, off the agent kept in `agentsSeen`. A call of no workflow,
  // an expanded row (ctrl+o) and a failed or interrupted spawn keep the harness's row. The call's input is never
  // rewritten, only drawn. The harness folds only reads, searches and listings into a ToolGroup, so a spawn cannot join
  // the group's line: it is the next line, drawn alike.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (e.props.tool !== 'Agent' || e.props.isExpanded || e.props.isErrored || e.props.isInterrupted) return next(e)
    const spawn = spawnOf(e.props.input)
    const id = agentIdOf(e.props.output)
    const s = await read($, snap)
    const live = id !== undefined ? s?.sessions.find(r => r.agent === id) : undefined
    const seen = id !== undefined && !live ? (await read($, agentsSeen))[id] : undefined
    const { Text, Link } = $.ui.resolve(e)
    const model = modelOf(e.props.output, spawn?.model)
    const modelText = model !== '' ? <Text dimColor> · {model}</Text> : null
    if (live && s) {
      let top = live
      for (let i = 0; i < 8 && top.tag === '' && top.parent !== ''; i++) top = s.sessions.find(x => x.id === top.parent) ?? top
      let leaf = live
      for (let i = 0; i < 8; i++) {
        const child = s.sessions.find(c => c.parent === leaf.id)
        if (!child) break
        leaf = child
      }
      const now = await $.clock.now()
      return (
        <Text>
          <Text color={TONE.info}>⚙ [{top.tag !== '' ? top.tag : live.workflow}] </Text>
          <Text dimColor>{spawn?.role ?? roleOfRow(live)}</Text>
          {modelText}
          <Text dimColor> · </Text>
          {live.workflow} @ <Text weight="bold">{live.state}</Text>
          {leaf.id !== live.id ? <Text> › {roleOfRow(leaf)} @ <Text weight="bold">{leaf.state}</Text></Text> : null}
          <Text dimColor> {age(now - leaf.since)} </Text>
          <Link href={`${DASHBOARD}/map/${encodeURIComponent(top.id)}`} label="lane ↗" />
        </Text>
      )
    }
    if (seen) {
      const land = s?.lands.find(l => l.slice === seen.label && l.isReport !== true)
      return (
        <Text>
          <Text color={TONE.info}>⚙ [{seen.label}] </Text>
          <Text dimColor>{spawn?.role ?? seen.role}</Text>
          {modelText}
          <Text dimColor> · </Text>
          {land && seen.role === 'driver' ? <Text color={TONE.ok}>✓ landed {land.sha}</Text> : <Text dimColor>ended at {seen.state}</Text>}
        </Text>
      )
    }
    if (!spawn) return next(e)
    return draw(spawnLine(spawn.label, spawn.role, model), $.ui.resolve(e), $)
  })

  // A driver's one-line hand-back (another session's message) drawn by its outcome. Only when ALL hold: the row is a
  // peer message; its whole text is ONE line in the exact protocol shape (LANDED <sha> slice=|task=<ID> …,
  // NEEDS-PARENT slice=|task=<ID> …, WAITING slice=|task=<ID> …); and that ID is a slice this session knows (running in
  // the queue, landed in the last 14 days, or an agent seen on it). Anything else draws as the engine draws it.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    if (e.props.origin.kind !== 'peer' || e.props.isExpanded) return next(e)
    const text = e.props.text.trim()
    if (text.includes('\n')) return next(e)
    const landed = /^LANDED ([0-9a-f]{7,40}) (?:slice|task)=([A-Za-z0-9][A-Za-z0-9-]*)(?: .*)?$/.exec(text)
    const needs = /^NEEDS-PARENT (?:slice|task)=([A-Za-z0-9][A-Za-z0-9-]*) .*?reason=(.+?)(?: see=\S+)?$/.exec(text)
    const waits = /^WAITING (?:slice|task)=([A-Za-z0-9][A-Za-z0-9-]*)(?: .*)?$/.exec(text)
    const id = landed?.[2] ?? needs?.[1] ?? waits?.[1]
    if (!id) return next(e)
    const s = await read($, snap)
    const seen = await read($, agentsSeen)
    const known =
      (s?.queue?.running.some(l => l.id === id) ?? false) ||
      (s?.queue?.cloud?.running.some(l => l.id === id) ?? false) ||
      (s?.lands.some(l => l.slice === id) ?? false) ||
      Object.values(seen).some(a => a.label === id)
    if (!known) return next(e)
    const back = landed ? { kind: 'landed', sha: landed[1] ?? '' } as const : needs ? { kind: 'needs', reason: needs[2] ?? '' } as const : { kind: 'waiting' } as const
    return draw(handBackLine(id, back), $.ui.resolve(e), $)
  })

  // A collapsed group of tool calls that holds workflow-engine calls draws as the chain of moves they made
  // (`[slice] transition→state …`) instead of "Called plugin:workflow:wf N times"; other tools keep a count.
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    if (e.props.isExpanded || e.props.isCallsOnly === false) return next(e)
    const calls = e.props.calls
    const wf = calls.filter(c => isEngineTool(c.tool))
    if (wf.length === 0) return next(e)
    const s = await read($, snap)
    const label = (sid: string) => {
      const r = s?.sessions.find(x => x.id === sid)
      return r ? (r.tag !== '' ? r.tag : r.workflow) : sid.slice(0, 8)
    }
    const moves: Move[] = []
    let lastSid = ''
    // the other engine calls by what they did: plan changes (queue_*), context writes, and the rest (reads, links)
    const ICON: Record<string, string> = {
      queue_add: '☰+', queue_add_batch: '☰++', queue_edit: '☰✎', queue_mark: '☰✓', queue_next: '☰▶', queue_header: '☰⇅', context_set: '✎',
    }
    const counted = new Map<string, number>()
    for (const c of wf) {
      const op = engineOp(c.tool)
      const input = (c.input ?? {}) as Record<string, unknown>
      const sid = typeof input.session_id === 'string' ? input.session_id : ''
      if (op === 'transition' || op === 'start') {
        const to = movedTo(c.output)
        const name = op === 'start' ? `start ${String(input.workflow ?? '')}` : String(input.transition ?? '?')
        moves.push({ ...(sid !== '' && sid !== lastSid ? { label: label(sid) } : {}), name, to: c.isRunning ? '…' : to ?? '?', isErrored: Boolean(c.isErrored) })
        lastSid = sid
      } else {
        const icon = ICON[op] ?? '·'
        counted.set(icon, (counted.get(icon) ?? 0) + 1)
      }
    }
    const otherTools = new Map<string, number>()
    for (const c of calls) {
      if (isEngineTool(c.tool)) continue
      const k = c.tool === 'Bash' ? '❯' : c.tool.toLowerCase() + ' '
      otherTools.set(k, (otherTools.get(k) ?? 0) + 1)
    }
    // ☰± plan changes, ✎ context writes, · other engine calls, ❯ shell, any other tool by its name
    const tail = [
      ...[...counted].map(([icon, n]) => `${icon}${n}`),
      ...[...otherTools].map(([k, n]) => `${k}${n}`),
    ].filter(x => x !== '')
    return draw(movesLine(moves, tail), $.ui.resolve(e), $)
  })

  // What the pane shows is hooks/pane-view.ts's `paneTree` (pure, shared with the documentation site's scene); this
  // hook gathers its input from the atoms and draws the tree with this surface's elements.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const s = await read($, snap)
    const tab: View = s?.queue ? ((await read($, view)) ?? 'plan') : 'sessions'
    const tree = paneTree({
      snapshot: s,
      tab,
      expanded: (await read($, expanded)) ?? '',
      folded: (await read($, folded)) ?? [],
      now: await $.clock.now(),
      columns: e.props?.bodyColumns ?? 100,
      rows: e.viewport?.rows ?? 30,
      poolCounts: (await read($, poolCountsAtom)) as PoolCounts | null,
      // the pool atom is read only where the pane draws the pool (the Pool tab, the single-task view): a read subscribes the pane to it
      pool: tab === 'pool' || (s !== null && isSingleView(s)) ? ((await read($, poolAtom)) as PoolState | null) : null,
    })
    return draw(tree, ui, $)
  })
}

/** What a press on the pane's button does: the fold, tab and card state lives in this mod's atoms. */
function act($: any, a: PaneAction): Promise<unknown> {
  switch (a.kind) {
    case 'fold':
      return update($, folded, f => foldFlipped(f, a.key))
    case 'landDay':
      return update($, folded, f => landDayToggled(f, a.key, a.today))
    case 'awaitRow':
      return update($, folded, f => awaitRowToggled(f, a.key))
    case 'tab':
      return a.id === 'pool' ? openPool($) : update($, view, () => a.id)
    case 'expand':
      return update($, expanded, cur => (cur === a.id ? '' : a.id))
    case 'pane':
      return togglePane($)
    case 'window':
    case 'cloud':
      return knobPress($, a.kind, a.delta)
    case 'budget':
      return budgetPress($, a.delta)
  }
}

/** A tree of hooks/pane-view.ts drawn with the surface's own elements (`$.ui.resolve(e)`). */
function draw(n: PaneNode, ui: { Box: any; Text: any; Button: any; Link: any }, $: any): any {
  if (n === null) return null
  if (typeof n === 'string') return n
  if (Array.isArray(n)) return n.map(c => draw(c, ui, $))
  const el = n as PaneEl
  const { Box, Text, Button, Link } = ui
  switch (el.el) {
    case 'link':
      return <Link href={el.href} label={el.label} />
    case 'text':
      return <Text {...el.props}>{el.children.map(c => draw(c, ui, $))}</Text>
    case 'box':
      return el.key !== undefined
        ? <Box key={el.key} {...el.props}>{el.children.map(c => draw(c, ui, $))}</Box>
        : <Box {...el.props}>{el.children.map(c => draw(c, ui, $))}</Box>
    case 'button':
      return el.hotkey !== undefined
        ? <Button key={el.key} hotkey={el.hotkey} plain onPress={() => void act($, el.action)}>{el.children.map(c => draw(c, ui, $))}</Button>
        : <Button key={el.key} plain onPress={() => void act($, el.action)}>{el.children.map(c => draw(c, ui, $))}</Button>
  }
}
