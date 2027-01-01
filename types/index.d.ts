/** One workflow session of this Claude Code session, as the engine's state file holds it. */
export type SessionRow = {
  id: string
  parent: string
  workflow: string
  state: string
  tag: string
  /** ms since the epoch of the last history entry: when it entered (or last moved in) its state */
  since: number
  isWorking: boolean
  /** the Agent id linked to the session (link_agent), '' none */
  agent: string
  /** how many times the session has entered its current state */
  visit: number
  /** Recorded route at a human wait with no linked driver; main must take it. */
  answerRoute?: string
  /** The linked driver of an answered wait not yet sent its wake (`answer.driver`): its id and the claim key. */
  driverWake?: { agent: string; key: string }
  /** the condition of the parent's hold on this blocked task (`context.parent_hold`); absent: no hold */
  held?: string
  codexWait?: string
  /** the stage the exec in flight runs on a second Claude account: `<stage> on Claude account <name>`; absent: none */
  claudeRun?: string
  /** `context.wake_owed`: a dispatcher wake awaiting workflow progress or a handoff to main. */
  wake?: string
  /** One queue-write wake owed to the owner of an agentless dispatcher session. */
  mainWake?: { id: string; message: string }
  /** The engine's hand-back records of this dispatching session the owner was not yet told (`context.handbacks`), oldest first. */
  handbacks?: { id: string }[]
  /** the last moves, oldest first */
  recent: { from: string; to: string; at: number }[]
  /** where the current state can go, from the workflow's graph (`name→target`, exec `code→target`); empty unknown */
  next: string[]
  /** what the linked agent is: `driver` (the session's workflow declares a `driver:` block), else the stage its parent's step spawned it on; absent: the pane names it by its workflow */
  role?: string
  /** the model the workflow's agent runs on, from the workflow's `driver:` block of the dashboard's /api/workflows; absent: the workflow declares none, or the dashboard did not answer */
  model?: string
  /** ms since the epoch of the last `link_agent` of the session; absent: none */
  agentAt?: number
  /** the exec in flight (`running_exec`): its state, when it began, and the command and timeout the workflow's definition gives that state ('' and 0 until the dashboard answers), and `waitMs`, the pool wait the engine has counted against its deadline (the run's `.wait` file; absent: none) */
  exec?: { state: string; since: number; command: string; timeoutMs: number; waitMs?: number }
  /** the last exec the session finished: its state, exit code, run time and when it ended; absent: none yet */
  lastExec?: { state: string; code: number; ms: number; at: number }
}

/** One queue task, as the engine's dashboard answers it (/api/queue). */
export type QueueLine = {
  id: string
  status: 'pending' | 'running' | 'awaiting' | 'done' | 'failed' | 'dropped' | 'backlog'
  difficulty: string
  isParked: boolean
  isExclusive: boolean
  /** `model: —`: the parent runs it by hand, the picker never admits it */
  isParentRun: boolean
  after: string[]
  /** urgent / high / low; absent = normal */
  priority?: string
  /** The short picker refusal shown in Next, or the resume text for an answered wait. */
  wait?: string
  /** a line of the cloud window: the link of the session that runs it */
  cloudSession?: string
  /** a line of the cloud window: why no session is started for it yet, or why a late one's result cannot be read */
  cloudWait?: string
  /** a line of the cloud window: the step its session last told (`state › state`), since when (ISO), the visit of the task's state from the second on, the row a gate runs, `asks` while it waits for an answer, and `silentSince` (ISO, the last change told) once nothing changed for longer than the state normally takes */
  cloudStep?: { step: string; since: string; round?: number; gate?: string; asks?: 'asks you' | 'asks main' | 'answer sent'; silentSince?: string }
}

/** A pending line whose only open blocker is the pending line `blocker`. */
export type BlockedLine = QueueLine & { blocker: string }

/** An `awaiting` queue line: its task waits for the owner's answer at a human wait state, its window slot free. `since` is ms since the epoch; `answered` (the route) once the owner answered: it resumes before any Next line. */
export type AwaitingLine = { id: string; difficulty: string; priority: string; session: string; question: string; show: string[]; since: number; answered?: string }

/** A `failed` queue line: `recent` = it ended within the last two days (queue_mark's `ended`; a line with none is older), its reason is the first line of its last note (`''` none), its date that note's (`''` unknown), `usd` the ledger's real spend over every run of the line (absent: not measured); `usdFloor` stands in when a run recorded only a partial sum (an agent unmeasured): a lower bound drawn `≥$x`, never added to a total. */
export type FailedLine = { id: string; difficulty: string; date: string; reason: string; recent: boolean; usd?: number; usdFloor?: number }

/** The Failed header's spend over the lines it counts (the recent ones): the ledger's agent `usd` and parent `parentUsd` summed over every run of each line, and how many of those lines have no ledger row (they add 0) and, when any, how many have a run with no recorded spend (left out of the sums). */
export type FailedSpend = { usd: number; parentUsd: number; missing: number; unmeasured?: number }

export type QueueView = {
  file: string
  windowWakePending?: true
  window: number
  /** the header's `reserve_slots:` (extra slots above the window for an answered or urgent line); absent = none */
  reserve?: number
  done: number
  /** failed lines that ended within the last two days */
  failed: number
  pending: number
  /** the running lines of this machine; those the cloud window holds are `cloud.running` */
  running: QueueLine[]
  /** the opt-in cloud window: set only when the header has `cloud_slots:` (`slots`, 0 = paused) or the cloud still holds a line */
  cloud?: { slots?: number; running: QueueLine[] }
  /** per running line the watch decides about: its agent's silence, and whether that is past the ping limit */
  signs?: Record<string, { silentMs: number; past: boolean }>
  /** the lines waiting for the owner's answer (`awaiting`), the oldest wait first */
  awaiting: AwaitingLine[]
  /** pending tasks the picker would admit with the window ignored (file order) */
  ready: QueueLine[]
  /** Live Next preview in picker order, excluding parent-run tasks. Older snapshots and replay data omit it. */
  next?: QueueLine[]
  /** while `ready` is empty: the pending lines kept out only by the running ones, in the order the picker admits them once those end (the picker's own pass with the running lines done); `[]` otherwise */
  unblocked: QueueLine[]
  /** pending, unparked lines kept out ONLY by one pending line (`reason` is exactly `after: <blocker> (pending)`), in the picker's order: Next hangs each under its blocker when the blocker is itself a Next row; absent from a snapshot of an older pane */
  blocked?: BlockedLine[]
  /** pending tasks the picker keeps out (not parked), with their reasons, in its order; the pane draws those not in Next and merges omitted ready lines with reason `ready` */
  waiting: { id: string; why: string; difficulty: string; priority: string }[]
  /** pending lines parked (`parked: true`), in the picker's order, each with the first line of its last note as the reason (`why`, empty when it has none): Next and Waiting hold none of them, the Waiting tab's `Parked` group lists them; absent from a snapshot of an older pane */
  parked?: { id: string; why: string; difficulty: string; priority: string }[]
  /** every pending, unparked line's id (ready ones too) in the picker's order (`admitOrder`); orders all remaining Waiting lines, including ready ones; absent: `waiting`'s order, other lines last */
  admitIds?: string[]
  /** every failed line, newest first by the day it ended (an undated one after the dated, the later in the file first); `recent` marks the ones the pane draws before `+N older` */
  failedLines: FailedLine[]
  /** every `dropped` line (closed by decision, not a failure), newest first by the day it ended, shaped as a failed line (`usd` never set); absent from a snapshot of an older pane */
  droppedLines?: FailedLine[]
  /** the ledger's spend over the recent failed lines, for the header; absent until the pane has read the ledger */
  failedSpend?: FailedSpend
  /** every queue line's kind glyph by id (`kindMark`, from /api/queue), drawn right after the difficulty bar; absent id = blank */
  marks: Record<string, string>
}

/** A row of the Done tree: a landed line (`sha` the commit) or, when `isReport` is set, a line that closed with no land (a research, design or human-answered line; `sha` is empty). `start` is the pipeline's start (`HH:MM`, `?` when the ledger has none), `difficulty` its final score ('' unknown), `usd` the ledger's real spend over every run of the line (absent: not measured, never $0); `usdFloor` stands in when a run recorded only a partial sum (an agent unmeasured): a lower bound drawn `≥$x`, never added to a total. */
export type Land = { sha: string; slice: string; at: string; start: string; difficulty: string; usd?: number; usdFloor?: number; isReport?: true }

/** One day of the Done tree (`DD.MM`): the sum of the measured lines' `usd` over its rows (lands and reports) and the failed lines and the closed lines with no report row that ended that day, how many lines the sum covers, and how many of them were measured. */
export type DaySpend = { usd: number; lines: number; measured: number; failed: number; closed: number }

/** An agent seen linked to a workflow session: its slice (or workflow), role and last step. */
export type AgentSeen = { label: string; role: string; state: string; at: number }

/** One lease or waiter of the pool, cut to what the pane draws (the engine's /api/pool `PoolRow`). */
export type PoolLine = {
  pid: number
  /** what it holds (a lease) or wants (a waiter), as `pool_status` prints it */
  request: string
  /** ms held (a lease) or queued (a waiter), as of the read; negative: not known */
  ageMs: number
  /** `3` or `3 normal`; '' not known */
  priority: string
  /** the project directory's last name, '' none */
  project: string
  /** the first 8 characters of the session id, '' none */
  session: string
  step: string
  /** the first line of the label */
  label: string
  /** a lease whose processes run well above its threads: the busy cpus it runs, else null */
  overrun: number | null
  /** a lease whose processes have run well below its threads for 30 s (the pool's UNDERUSE): the busy cpus it runs, else null */
  underuse: number | null
  isStarved: boolean
  /** a lease's approximate time left or its overrun of the typical time, as `pool_status` prints it (`~45m left (typ. 3h35m, 5 runs)`); '' none */
  eta: string
}

/** The machine-wide pool as the Pool tab draws it. */
export type PoolView = {
  budget: number
  held: number
  load: number
  external: number
  threshold: number
  /** the pool-wide STARVED line, '' none */
  starvedNote: string
  locks: string[]
  leases: PoolLine[]
  /** in admission order */
  waiting: PoolLine[]
}

/** What the last read of /api/pool left: the pool and when it was read, or why there is none ('' none). */
export type PoolState = { at: number; pool: PoolView | null; error: string }

/** The pool's `held` threads of its `budget`, from `GET /api/pool?counts=1`. */
export type PoolCounts = { held: number; budget: number }

/** The pane's tab. */
export type View = 'plan' | 'sessions' | 'waiting' | 'pool'

export type Snapshot = {
  at: number
  sessions: SessionRow[]
  queue: QueueView | null
  /** A SessionStart pickup left a continuation turn for this conversation that no turn has answered. */
  pickupWake?: true
  /** It has gone unanswered for minutes with nothing moving under the picked-up `sessions`, since `since` (ms). */
  pickupStalled?: { since: number; sessions: string[] }
  /** The queue has an unowned dispatcher-start wake that the user can recover. */
  windowWakeRecovery?: true
  /** Agents the host refuses to resume until the user asks: no main handoff can wake them. */
  wakeWaiting?: readonly string[]
  /** the queue was judged by a server running older code than this conversation's engine: the line saying so, with that process's pid and start */
  oldEngine?: string
  lands: Land[]
  /** the branch `lands` was read from (the queue header's `land_branch:`, else the queue repo's checked-out branch, else `main`) */
  landBranch?: string
  /** the lands of the last 24 hours (`lands` holds the 14 days the tree shows) */
  recent: number
  /** per `DD.MM` of `lands`: the day's spend */
  days: Record<string, DaySpend>
  /** the $ sum of the rows of `lands` (each line once; a line with no spend adds nothing); absent when none is measured */
  landedUsd?: number
  /** the parent's own spend recorded in the last 14 days in the queue repo's project (ledger `parent_spend`); absent when none is recorded */
  parentUsd?: number
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    'workflow': { snapshot: Shaped<Snapshot | null>; view: Shaped<View>; expanded: Shaped<string>; folded: Shaped<string[]>; paneOpen: Shaped<boolean>; agentsSeen: Shaped<Record<string, AgentSeen>>; pool: Shaped<PoolState | null>; poolCounts: Shaped<PoolCounts | null> }
  }
}
