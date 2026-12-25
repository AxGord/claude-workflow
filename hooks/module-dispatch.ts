// The workflow module's side of module mode (WF_DISPATCHER=module): what the dispatcher agent did by hand, done by
// code. The engine says what is due (`status` key `module_dispatch`, src/module-dispatch.ts); this file carries it out
// through the workflow tools and the host's agent calls, all injected, so it holds no host or engine import and its
// steps are tested with fakes. Every step is idempotent against the engine's own refusals (a second start of a running
// task, `dispatched` with an unstarted line, a slot_free with an unrelayed answer), so a pass that dies midway is
// simply run again.

/** The engine's actor and linked id for a dispatching session run by this module. */
export const MODULE_DISPATCHER_ID = 'workflow-module'

export type DriverSpawn = { model: string; effort: string; subagentType: string; description: string; prompt: string }
export type ModuleTask = { task: string; session: string; driver: string; freed: boolean; spawn?: DriverSpawn }
export type ModulePlan = {
  session: string
  state: string
  mode?: 'agent' | 'module'
  linked: string
  suspended: boolean
  routes: string[]
  wake: string
  admittedNothing: boolean
  start: { task: string; workflow: string; cwd: string; context: Record<string, string> }[]
  resume: ModuleTask[]
  tasks: ModuleTask[]
  children: ModuleTask[]
  spawn: ModuleTask[]
  relay: { task: string; session: string; driver: string; text: string }[]
  deliveries: { task: string; session: string; driver: string; key: string }[]
  respawned: string[]
  /** Stale task episodes at `collect` (absent from an older engine's plan). */
  stale?: { task: string; session: string; driver: string; key: string; wakeAgent: boolean }[]
  /** The silent-agent watch's messages to drivers at `collect` (absent from an older engine's plan). */
  watch?: { task: string; session: string; driver: string; key: string; text: string }[]
}

export type SendResult = { isDelivered: boolean; reason?: string }

/** The host and engine calls a pass makes. `call` answers a workflow tool's text and throws its error. */
export type ModuleIO = {
  call: (tool: string, args: Record<string, unknown>) => Promise<string>
  spawn: (spec: DriverSpawn) => Promise<{ agentId?: string; deny?: string }>
  send: (agent: string, text: string) => Promise<SendResult>
  now: () => number
  log: (line: string) => void
}

/** What one module instance remembers between passes: only what repeats nothing harmful when lost on a reload. */
export type ModuleMemory = {
  /** Deliveries already nudged, `<session>:<at>`. */
  delivered: Set<string>
  /** Window-refill wakes already answered with `refill`. */
  refilled: Set<string>
  /** Drivers woken after a restart or a failed run, by agent id. */
  woken: Set<string>
  /** Stale task episodes (`<session>|<since>`) and agent watch notices (their key) already sent. */
  pinged: Set<string>
}

export function moduleMemory(): ModuleMemory {
  return { delivered: new Set(), refilled: new Set(), woken: new Set(), pinged: new Set() }
}

/** The ping of a stale task's driver, as the dispatcher agent sent it. */
export function staleText(session: string, wakeAgent: boolean): string {
  return wakeAgent
    ? `Dispatcher ping: wake your agent (SendMessage it once 'Continue from your transcript and files'), then call status on ${session} and continue.`
    : `Dispatcher ping: call status on your session ${session} and continue; if it has ended, repeat your last line.`
}

const AGENT = /^a[0-9a-f]{8,}$/

/** A driver id the module can message: an agent's, not `-`, `main` or empty. */
export function isAgent(id: string): boolean {
  return AGENT.test(id.replace(/^agent-/, ''))
}

/** The host refused a message because the user stopped that agent: only the user may bring it back. */
export function stoppedByUser(reason: string): boolean {
  return /was stopped and was not resumed|stopped the background agents|stays stopped until the user asks/.test(reason)
}

/** The relay of a parent answer, word for word as the driver's instructions take it. */
export function decisionText(task: string, text: string): string {
  return `MAIN DECISION (quoted, the main conversation's own word): task=${task}: ${text}`
}

export function continueText(session: string, why: string): string {
  return `Continue: call status({ session_id: '${session}' }) — your own session, ${why} — NOT start(), NOT resume() — then carry on from the state it returns.`
}

/** `ID=P driver=<id>` entries, space-separated, as the `tasks` key takes them. */
export function tasksValue(tasks: readonly ModuleTask[]): string {
  return tasks.map(t => `${t.task}=${t.session} driver=${t.driver}`).join(' ')
}

async function plan(io: ModuleIO, session: string): Promise<ModulePlan> {
  return JSON.parse(await io.call('status', { session_id: session, key: 'module_dispatch' })) as ModulePlan
}

async function notice(io: ModuleIO, session: string, line: string): Promise<void> {
  await io.call('context_set', { session_id: session, key: 'handback_notice', value: line, actor: MODULE_DISPATCHER_ID }).catch(err => io.log(`notice ${session}: ${String(err)}`))
}

/** Claim, spawn and link one task session's driver; the new agent id, or undefined when the host refused (a notice says why). */
export async function spawnDriver(io: ModuleIO, d: ModulePlan, t: ModuleTask): Promise<string | undefined> {
  if (!t.spawn) return undefined
  await io.call('context_set', { session_id: t.session, key: 'driver_spawning', value: new Date(io.now()).toISOString(), actor: MODULE_DISPATCHER_ID })
  const r = await io.spawn(t.spawn).catch(err => ({ deny: String(err) }) as { agentId?: string; deny?: string })
  if (!r.agentId) {
    await io.call('context_set', { session_id: t.session, key: 'driver_spawning', value: '', actor: MODULE_DISPATCHER_ID }).catch(() => '')
    await notice(io, d.session, `NEEDS-PARENT task=${t.task} session=${t.session} reason=driver spawn refused: ${r.deny ?? 'no agent id'} see=state ${d.state}`)
    return undefined
  }
  await io.call('link_agent', { session_id: t.session, agent_id: r.agentId, role: 'driver' })
  io.log(`spawned driver ${r.agentId} for ${t.task} (${t.session})`)
  return r.agentId
}

/** A driver again for a task whose driver is gone; once per task, the second time a notice for main. */
export async function respawnDriver(io: ModuleIO, d: ModulePlan, t: ModuleTask): Promise<string | undefined> {
  if (!t.spawn) return undefined
  if (d.respawned.includes(t.task)) {
    await notice(io, d.session, `NEEDS-PARENT task=${t.task} session=${t.session} reason=driver gone twice see=state ${d.state}`)
    return undefined
  }
  const agent = await spawnDriver(io, d, t)
  if (!agent) return undefined
  await io.call('context_set', { session_id: d.session, key: 'drivers_respawned', value: [...d.respawned, t.task].join(' '), actor: MODULE_DISPATCHER_ID })
  d.respawned.push(t.task)
  // the `tasks` entry names the driver: the engine refuses a later write that names the gone one
  for (const list of [d.tasks, d.children])
    for (let i = 0; i < list.length; i++) if (list[i]!.session === t.session) list[i] = { ...list[i]!, driver: agent }
  if (d.tasks.some(e => e.session === t.session))
    await io.call('context_set', { session_id: d.session, key: 'tasks', value: tasksValue(d.tasks), actor: MODULE_DISPATCHER_ID }).catch(err => io.log(`tasks ${d.session}: ${String(err)}`))
  return agent
}

/**
 * Wakes a task's driver with `text`; a refusal hands it over: a driver the user stopped stays stopped (a notice for
 * main), any other gone driver is spawned again. Answers the agent that got the message, or undefined.
 */
export async function wakeDriver(io: ModuleIO, d: ModulePlan, t: ModuleTask, text: string): Promise<string | undefined> {
  if (isAgent(t.driver)) {
    const sent = await io.send(t.driver, text).catch(err => ({ isDelivered: false, reason: String(err) }))
    if (sent.isDelivered) return t.driver
    if (stoppedByUser(sent.reason ?? '')) {
      await notice(io, d.session, `NEEDS-PARENT task=${t.task} session=${t.session} reason=driver ${t.driver} was stopped by the user: respawn it from status key driver_call or close the task see=state ${d.state}`)
      return undefined
    }
    io.log(`driver ${t.driver} of ${t.task} not woken (${sent.reason ?? 'no reason'}): spawning a fresh one`)
  }
  const fresh = await respawnDriver(io, d, t)
  if (!fresh) return undefined
  const again = await io.send(fresh, text).catch(() => ({ isDelivered: false }))
  return again.isDelivered ? fresh : undefined
}

/**
 * One pass over the dispatching session `session`: link the module, relay held parent answers, nudge delivered work,
 * start the admitted lines and spawn their drivers, free the slots of ended or waiting tasks, refill a raised window,
 * end a run that has nothing left. Returns the transitions it took.
 */
export async function modulePass(io: ModuleIO, session: string, memory: ModuleMemory): Promise<string[]> {
  const moves: string[] = []
  for (let round = 0; round < 6; round++) {
    const d = await plan(io, session)
    if (d.mode !== 'module' || d.suspended) return moves
    if (d.linked !== MODULE_DISPATCHER_ID) {
      // an agent still holds the session: switching it over is main's `link_agent`
      if (d.linked !== '' || !['dispatch', 'collect', 'report'].includes(d.state)) return moves
      await io.call('link_agent', { session_id: session, agent_id: MODULE_DISPATCHER_ID, role: 'driver' })
      continue
    }
    if (d.state !== 'dispatch' && d.state !== 'collect') return moves

    for (const r of d.relay) {
      const t = d.children.find(c => c.session === r.session) ?? { task: r.task, session: r.session, driver: r.driver, freed: false }
      if (t.driver === 'main') continue
      const got = await wakeDriver(io, d, { ...t, driver: r.driver || t.driver }, decisionText(r.task, r.text))
      if (got) await io.call('context_set', { session_id: r.session, key: 'parent_answer', value: '', actor: MODULE_DISPATCHER_ID })
    }
    for (const x of d.deliveries) {
      if (memory.delivered.has(x.key) || !isAgent(x.driver)) continue
      memory.delivered.add(x.key)
      await io.send(x.driver, `Delivery is in: call status on your session ${x.session} and continue.`).catch(() => undefined)
    }

    if (d.state === 'dispatch') {
      if (d.start.length > 0) {
        for (const s of d.start) {
          try {
            await io.call('start', { workflow: s.workflow, parent_session_id: session, cwd: s.cwd, context: s.context, actor: MODULE_DISPATCHER_ID, reply: 'id' })
          } catch (err) {
            const text = String(err)
            if (/already runs under/.test(text)) continue
            await notice(io, session, `NEEDS-PARENT task=${s.task} session=${session} reason=start refused: ${text.split('\n')[0]} see=state dispatch`)
            return moves
          }
        }
        continue
      }
      for (const t of d.spawn) await spawnDriver(io, d, t)
      for (const t of d.resume)
        await wakeDriver(io, d, t, continueText(t.session, 'its owner answered its human wait'))
      const after = await plan(io, session)
      const running = after.children.filter(c => !c.freed)
      for (const c of running)
        if (c.driver === 'main' && !after.tasks.some(t => t.session === c.session))
          await notice(io, session, `NEEDS-PARENT task=${c.task} session=${c.session} reason=task workflow has no driver: main drives it see=state dispatch`)
      await io.call('transition', { session_id: session, transition: 'dispatched', set: { tasks: tasksValue(running) }, actor: MODULE_DISPATCHER_ID })
      moves.push('dispatched')
      continue
    }

    // collect
    for (const t of d.spawn) await spawnDriver(io, d, t)
    // the watchdog's stale episodes: the driver is pinged once each (a refusal respawns it, a user stop hands it back)
    for (const x of d.stale ?? []) {
      if (memory.pinged.has(x.key) || x.driver === 'main') continue
      memory.pinged.add(x.key)
      const t = d.children.find(c => c.session === x.session) ?? { task: x.task, session: x.session, driver: x.driver, freed: false }
      await wakeDriver(io, d, { ...t, driver: isAgent(x.driver) ? x.driver : t.driver }, staleText(x.session, x.wakeAgent))
    }
    for (const x of d.watch ?? []) {
      if (memory.pinged.has(x.key)) continue
      memory.pinged.add(x.key)
      const t = d.children.find(c => c.session === x.session) ?? { task: x.task, session: x.session, driver: x.driver, freed: false }
      await wakeDriver(io, d, { ...t, driver: x.driver }, x.text)
    }
    const freed = d.tasks.filter(t => t.freed)
    if (freed.length > 0 && d.routes.includes('slot_free')) {
      await io.call('transition', { session_id: session, transition: 'slot_free', set: { tasks: tasksValue(d.tasks.filter(t => !t.freed)) }, actor: MODULE_DISPATCHER_ID })
      moves.push('slot_free')
      continue
    }
    if (d.wake.startsWith('window-refill:') && !memory.refilled.has(d.wake) && d.routes.includes('refill')) {
      memory.refilled.add(d.wake)
      await io.call('transition', { session_id: session, transition: 'refill', actor: MODULE_DISPATCHER_ID })
      moves.push('refill')
      continue
    }
    if (d.tasks.length === 0 && d.children.every(c => c.freed) && d.admittedNothing && d.routes.includes('stalled')) {
      // refused while a line awaits its owner: the run waits for the answer
      const ended = await io.call('transition', { session_id: session, transition: 'stalled', actor: MODULE_DISPATCHER_ID }).then(() => true, () => false)
      if (ended) moves.push('stalled')
    }
    return moves
  }
  return moves
}

/**
 * Wakes, once per module instance, each running task's driver the host does not list (a restart, or the end of a
 * Claude usage limit): a message resumes it, a refusal spawns a fresh one, a driver the user stopped stays stopped.
 */
export async function wakeDrivers(
  io: ModuleIO,
  session: string,
  memory: ModuleMemory,
  statusOf: (agent: string) => 'live' | 'ended' | 'absent',
  why: string,
  all = false,
): Promise<number> {
  const d = await plan(io, session)
  if (d.mode !== 'module' || d.linked !== MODULE_DISPATCHER_ID || d.suspended) return 0
  let woken = 0
  for (const t of d.children) {
    if (t.freed || !isAgent(t.driver) || memory.woken.has(t.driver)) continue
    if (!all && statusOf(t.driver) !== 'absent') continue
    memory.woken.add(t.driver)
    if (await wakeDriver(io, d, t, continueText(t.session, why))) woken++
  }
  return woken
}

/**
 * A driver's run ended. Its one-line report needs nothing (the engine recorded what main must hear and the next pass
 * frees the slot); a run that failed while its session still runs is woken, one the user stopped is told to main.
 */
export async function driverEnded(io: ModuleIO, session: string, agent: string, status: 'completed' | 'failed' | 'stopped', memory: ModuleMemory): Promise<void> {
  if (status === 'completed') return
  const d = await plan(io, session)
  const t = d.children.find(c => c.driver === agent)
  if (!t || t.freed) return
  if (status === 'stopped') {
    await notice(io, session, `NEEDS-PARENT task=${t.task} session=${t.session} reason=driver ${agent} was stopped by the user: respawn it from status key driver_call or close the task see=state ${d.state}`)
    return
  }
  if (memory.woken.has(`failed:${agent}`)) return
  memory.woken.add(`failed:${agent}`)
  await wakeDriver(io, d, t, continueText(t.session, 'continuing after your run failed'))
}
