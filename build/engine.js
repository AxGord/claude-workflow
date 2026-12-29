import { isClosingMove } from "./stations.js";
import { codexWaitLine, isCodexRetryAnswer } from "./codex-wait.js";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_STACK_DEPTH, DEFAULT_MAX_TRANSITIONS, KEEP_TERMINAL_SESSIONS, DEFAULT_PRIORITY_LEVEL, TASK_PRIORITY_OFFSETS, DEFAULT_SUSPENDED_TTL_DAYS, DRIVER_ROLE, ROLE_NAME, PriorityLevelSchema, } from "./types.js";
import { decideResume, resumeInstruction } from "./resume.js";
import { REBOUND_KEY, REPLACED_KEY, rebindLines } from "./refresh.js";
import { projectNameOf, projectRoot } from "./pool.js";
import { assertNoLegacyProjectSettings, assertNoProjectModelStages, assertProjectCodexStages, projectCodexDefaults, projectCodexWhenAllLimited, projectDefaultPriority, modelTableSources, projectModelTable, projectModelTableWorkflows, salvageModelTable, } from "./project-settings.js";
import { isCuratorLineId, curatorContext, curatorDueNotice, dueFor, readLedgerFile, } from "./curator.js";
import { LEDGER_FILE } from "./storage.js";
import { Estimates } from "./estimate.js";
import { ENTRY_WORKFLOW, canonicalWorkflowName } from "./entry-alias.js";
import { Executor } from "./executor.js";
import { DetachedJobs } from "./detached-jobs.js";
import { SHELL_MISSING, shellCommand } from "./posix-shell.js";
import { actionContextSet, actionRoute, withResult } from "./action-outcome.js";
import { OWNER_START_KEY, killProcessGroup, ownerAlive, processStart } from "./process.js";
import { otherServerAlive, ownerConversation, ownerPid, thisServer } from "./owner-pid.js";
import { ledgerEntry, rootSessionIdOf } from "./ledger.js";
import { agentActivityAt, agentContextOf, agentReadingOf, isAgentId, measureParentSpend, measureSpend, projectsDir, subtreeOf, transcriptOf, } from "./spend.js";
import { MODEL_KEYS, absentStages, applyModelTable, codexStagesLine, codexOn, difficultyError, parseDifficulty, recordStagesUsed, stageModelsRead, stagesSpawned, } from "./model-table.js";
import { render } from "./template.js";
import { answerKeyOf, firstLine, humanWaitBlock, liveHumanWait, recordHumanAnswer, repoHead, showEntries, stopHumanHolds, } from "./human-wait.js";
import { failAwaiting, markAwaiting, markHumanPassed, markDeadAfterHanded, markOwedHanded, takeAwaiting, claimQueueLine, markQueue, archivePath, landedShaOf, deadAfterDueLines, lessonsEvery, owedDueLines, parseAdmittedRows, pickSummaryWindow, pickWindowText, planPick, admitsCloudOnly, inCloudWindow, readQueue, refreshSkipMarks, resolveRepo, staleTaskAfter, agentWatchAfter, starvedLines, taskOffsetOf, STALE_TASK_AFTER_DEFAULT_MIN, } from "./queue.js";
import { HOLD_CMD_TIMEOUT_MS, HOLD_KEY, HOLD_STATE, holdOf, holdVerdict, isHoldAnswer, parseHold, } from "./parent-hold.js";
import { KEPT_ANSWERS_KEY, withAnswerKept, withParentAnswers } from "./parent-answers.js";
import { DISPATCHER_AFTER_KEY, DISPATCHER_AGENT_KEY, DISPATCHER_CALL_KEY, DRIVER_CALL_KEY, MODULE_DISPATCHER_ID, SPAWN_DEPTH_ENV, dispatcherMode, dispatcherOn, driverSpawn, renderDispatcherCall, renderDriverCall, resolveDriverRef, } from "./driver.js";
import { DRIVER_SPAWN_CLAIM_KEY, DRIVER_SPAWN_CLAIM_MS, DRIVERS_RESPAWNED_KEY, moduleStartOf, } from "./module-dispatch.js";
import { currentStep, linkedAgentLines, watchedAgents } from "./agent-link.js";
import { AGENT_LINE_GRACE_MS, readAgentTurn, watchNotice, } from "./agent-watch.js";
import { deliveryLine, liveDelivery, waiterWarning, withDelivery } from "./delivery.js";
import { currentProgress, startHeartbeat } from "./progress.js";
import { activeSubtree, dispatcherHandoffOf, takeOver, taskEntries, where } from "./takeover.js";
import { dispatcherSessionsOf, dispatcherWakeNote } from "./window-nudge.js";
import { secondRootRefusal } from "./session-scope.js";
import { actionStateRefusal, runsCommand } from "./trust.js";
import { ANSWER_ACK_KEY, activeParents, askStanding, askStandingNote, childEndedAt, formatSeconds, staleNote, staleness, unansweredAskLine, judgeAgent, watchLimits, tickClock, asleepSince, WATCHDOG_PASS_MS, } from "./stale.js";
import { answerCloudQuestion } from "./cloud-question.js";
import { ASK_KEY, openAsk } from "./event-fold.js";
import { HANDBACK_LANDS_KEY, HANDBACK_NOTICE_KEY, HANDBACK_REPORT_KEY, LESSONS_EVERY_DEFAULT, dispatcherIdOf, handbacksOf, noticeKindOf, retireHandbacks, textId, withHandback, withWakeCall, } from "./handback.js";
/**
 * The moves out of `collect` taken once a task has ended or the window has run dry (the pick then refills or ends
 * the run), refused while an answer is unrelayed. `refill` and `stop` stay free: `refill` ends no task and
 * re-enters `collect`, `stop` is the main conversation's own word; either way the answer stays held on its session.
 */
/** The dispatcher's context key that records a freed slot whose pick has not run (see `_pickFreedSlot`). */
const SLOT_OWED_KEY = "slot_owed";
/**
 * The dispatcher's context key set when the engine ran a pick for a queue write while the dispatcher agent was idle at
 * `collect` or `report`: its value is the time of the pick, the session now stands at `dispatch` and its agent has to be woken to
 * start the admitted lines. A CLI window raise (or a reserve raise that admits a line) wakes a dispatcher at `dispatch`; at `collect` the pane's raise is picked by the engine, and the wake is owed only when that pick reached `dispatch` (a dispatcher with no pick route there still owes `window-refill:`).
 * The owning conversation's workflow module sends that wake, including wakes for held parent answers.
 */
export const WAKE_OWED_KEY = "wake_owed";
const LANDED_REPORTS_KEY = "landed_reports";
/** The hand-backs about a task session that are moot once it ended: its wait, its question, its Codex wait. */
const RETIRED_AT_END = new Set([
    "AWAITING",
    "NEEDS-PARENT",
    "CODEX-WAIT",
]);
/** The states of a dispatching session its agent does not drive: reaching one is a HANDOVER to main. */
const HANDOVER_STATES = new Set([
    "paused",
    "pick_failed",
    "cross_check",
    "report",
]);
/** The states the dispatcher agent drives, and the two main drives before it is linked: never a HANDOVER. */
const DISPATCHER_STATES = new Set([
    "dispatch",
    "collect",
    "load_skills",
    "plan_queue",
]);
/** The states no agent event brings a pick from, each with the route the engine takes one by. */
const IDLE_PICK_ROUTES = new Map([
    ["report", "refill"],
    ["paused", "retry"],
]);
/** The dispatcher's context key: a queue change opened admission while main reviewed at `cross_check` (see `_settleReviewRefill`). */
const REFILL_OWED_KEY = "refill_owed";
/** The states an agentless dispatcher's main conversation is woken at for a queue change that opens admission. */
const MAIN_WAKE_STATES = new Set(["report", "collect", "dispatch", "paused"]);
/** The terminals that end a task session without a land: each is one `CLOSED` line for the next LESSONS record. */
const CLOSING_TERMINALS = new Set(["closed", "released", "stopped"]);
/** A `git log --oneline` line: an abbreviated hash, then the subject. */
const COMMIT_LINE = /^[0-9a-f]{7,40} /;
/**
 * A multi-line repo state (the last commits and the changed files) as one line: every line kept, a commit subject
 * cut at 120 characters, a changed-file entry always whole.
 */
function repoOneLine(repo) {
    // only a commit line is cut, and on its own: a long subject must not push the changed files out, and a path is never shortened
    return repo
        .split("\n")
        .map(l => l.trimEnd())
        .filter(l => l.trim() !== "")
        .map(l => (COMMIT_LINE.test(l) && l.length > 120 ? `${l.slice(0, 119)}…` : l))
        .join(" | ");
}
/** The line the engine holds for a task session that ended without landing: the reason and, for a stop, the repo state. */
function closedLine(ended, terminal) {
    const note = ended.context.fail_note;
    const why = typeof note === "string" && note.trim() !== "" ? `: ${firstLine(note)}` : "";
    const repo = ended.context.repo_state;
    const state = terminal === "stopped" && typeof repo === "string" && repo.trim() !== ""
        ? ` repo=${repoOneLine(repo)}`
        : "";
    return `CLOSED task=${String(ended.context.task)} reason=${terminal}${why}${state} lessons=none see=state ${terminal} session=${ended.session_id}`;
}
export const MAIN_WAKE_OWED_KEY = "main_wake_owed";
export const OWNER_WAKE_CLAIM_KEY = "owner_wake_claimed";
const PARENT_ANSWER_GUARDED = new Set(["slot_free", "stalled"]);
function stripOptionalPrefix(s) {
    return s.replace(/^\?/, "");
}
/** The context key a skill gate's `continue` carries: the skills the agent actually loaded (a selector gate declares only the selector). */
const SKILLS_LOADED_KEY = "skills_loaded";
/**
 * What `{{loaded_skills}}` renders: the skills the agent reported at the gate (`skills_loaded`), else the
 * gate's declared names (a selector's own name when nothing was reported); `none` when no skill is loaded
 * at the session's current epoch (a context clear makes the earlier ones stale).
 */
function loadedSkillsText(session) {
    const epoch = session.skill_epoch ?? 0;
    const declared = Object.entries(session.loaded_skills ?? {})
        .filter(([, at]) => at >= epoch)
        .map(([name]) => name);
    if (declared.length === 0)
        return "none";
    const reported = session.context[SKILLS_LOADED_KEY];
    return typeof reported === "string" && reported.trim() !== ""
        ? reported.trim()
        : declared.join(", ");
}
function skipHistory(skipped, frame, at) {
    return skipped.map(detail => ({ frame, event: "skip", detail, at }));
}
/** What a state named `work` signals on a revisit when it declares no `signal_vars` (an heir replaces the bundled state whole). */
const WORK_SIGNAL_VARS = ["context.review_file", "context.fix_cause"];
/**
 * The bundled batch-task review states whose reviewer files `/tmp/wf-batch-logs/<task>/review.md` and whose FIXES
 * route is `fix` → `work`; a heir that replaces one keeps its name and that route. Other routes file elsewhere.
 */
const BATCH_REVIEW_STATES = new Set([
    "review",
    "batch_codex_review_claude",
    "review_risk",
]);
const FIXES_VERDICT = /^(VERDICT +)?FIXES\b/u;
/** The FIXES verdict line of a filed review (markdown markers dropped), `""` when the file is absent or holds none. */
function filedFixesVerdict(file) {
    let text;
    try {
        text = fs.readFileSync(file, "utf8");
    }
    catch {
        return "";
    }
    for (const line of text.split(/\r?\n/u)) {
        const bare = line.replace(/^[\s#>*_-]+/u, "").trim();
        if (/^(VERDICT[\s:*]+)?FIXES\b/u.test(bare))
            return bare;
    }
    return "";
}
/** Longest value a signal notice quotes; the rest is cut, and the line says so. */
const SIGNAL_NOTICE_MAX = 300;
const SIGNAL_NOTICE_CUT = "… (cut; status() shows it whole)";
/**
 * `SIGNAL <var>: <value on one line>` for each of `names` whose value in `vars` is neither empty nor `none`
 * (the word a lazy list var renders for nothing).
 */
export function signalNoticeLines(names, vars) {
    if (names === undefined || names.length === 0)
        return undefined;
    const lines = [];
    for (const name of names) {
        const [head, key] = name.split(".");
        const raw = key === undefined ? vars[name] : vars[head]?.[key];
        if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean")
            continue;
        const value = String(raw).trim();
        if (value === "" || value === "none")
            continue;
        const flat = value.replace(/\s*\n\s*/gu, " | ");
        const shown = flat.length > SIGNAL_NOTICE_MAX
            ? `${flat.slice(0, SIGNAL_NOTICE_MAX)}${SIGNAL_NOTICE_CUT}`
            : flat;
        lines.push({ line: `SIGNAL ${name}: ${shown}`, value });
    }
    return lines.length > 0 ? lines : undefined;
}
/** Automatic steps one call takes; a longer chain pauses at the state it reached and the next call continues it. */
const MAX_ACTION_CHAIN = 20;
function chainPausedNote(state) {
    return (`[action chain paused before state "${state}": ${MAX_ACTION_CHAIN} automatic steps ran in one call, the limit. ` +
        `Nothing failed and nothing is to be sent again: status(), transition() or resume() of this session continues the chain]`);
}
const TERMINAL_PROMPT_DIVIDER = "\n\n---\n\n";
const DAY_MS = 24 * 60 * 60 * 1000;
/** A recorded choice belongs to the step entered now: the same frame, workflow, state and visit. */
const sameStep = (rec, found) => rec.frame === found.frame &&
    rec.workflow === found.workflow &&
    rec.state === found.state &&
    rec.visit === found.visit;
/**
 * A task driver ends its turn on WAITING while its worker runs, and Claude Code never delivers that turn to
 * the dispatcher: the session's linked non-driver agent is the only trace. Names it, so a quiet driver is
 * not pinged or re-spawned before the worker is looked at.
 */
function driverWaitNote(s, st, at, handedBack) {
    const driver = s.agent_id;
    if (!driver)
        return "";
    const now = currentStep(s);
    const links = (s.agent_links ?? []).filter(l => l.agent_id !== driver &&
        l.role !== undefined &&
        l.role !== DRIVER_ROLE &&
        !!l.step &&
        !!now &&
        l.step.workflow === now.workflow &&
        l.step.state === now.state &&
        l.step.visit === now.visit);
    const last = links[links.length - 1];
    const delivered = liveDelivery(s);
    const deliveredNote = delivered
        ? `; the agent already delivered \`${delivered.key}\` at ${delivered.at} (its turn has not ended): SendMessage the driver once to take the state's transition from status, no notification needed`
        : "";
    if (!last)
        return deliveredNote === "" ? "" : ` —${deliveredNote.slice(1)}`;
    if (handedBack)
        return ` — its ${last.role} ${last.agent_id} handed back and the driver took no step: SendMessage the driver once; re-spawn it from status key driver_call when the send fails${deliveredNote}`;
    // A link older than the stale window means the agent has been silent that long: a worker killed by the API
    // usage limit is never heard from again, and a driver woken after the reset must message it, not wait on it.
    const linkedAt = Date.parse(last.at);
    if (st && Number.isFinite(linkedAt) && at - linkedAt >= st.after_s * 1000)
        return ` — the driver may be waiting on its ${last.role} ${last.agent_id}, linked at this step ${last.at}, before the stale window: it may have died at an API usage limit; SendMessage the driver: wake your agent (it SendMessages that agent once "Continue from your transcript and files", whatever its session); never spawn a driver while it lives${deliveredNote}`;
    return ` — the driver may be waiting on its ${last.role} ${last.agent_id}, linked at this step: wait, not gone; check that agent (status, SendMessage to the driver) before any ping; never spawn a driver while it lives${deliveredNote}`;
}
/** Latest filesystem write under a worker's tree; do not follow symlinks into other trees. */
function latestTreeWrite(root) {
    let latest;
    const pending = [root];
    while (pending.length) {
        const file = pending.pop();
        try {
            const stat = fs.lstatSync(file);
            if (stat.isSymbolicLink())
                continue;
            latest = Math.max(latest ?? 0, stat.mtimeMs);
            if (stat.isDirectory()) {
                for (const entry of fs.readdirSync(file)) {
                    if (entry !== ".git" && entry !== "node_modules")
                        pending.push(path.join(file, entry));
                }
            }
        }
        catch {
            // A file can disappear during the walk, or a tree may be inaccessible.
        }
    }
    return latest;
}
/** The latest write in the task's worktree or its log folders; undefined without a `wt` or any file. */
function latestTaskWrite(s) {
    const wt = s.context.wt;
    if (typeof wt !== "string" || !wt)
        return undefined;
    const found = [wt, `${wt}.log`, `${wt}-logs`]
        .map(latestTreeWrite)
        .filter((t) => t !== undefined);
    return found.length ? Math.max(...found) : undefined;
}
function workerActivity(s) {
    const workers = (s.agent_links ?? []).filter(l => l.role === "worker");
    if (!workers.length)
        return { linked: false };
    const times = workers.map(l => agentActivityAt(l.agent_id, s.claude_session_id));
    times.push(latestTaskWrite(s));
    const found = times.filter((t) => t !== undefined);
    return { linked: true, at: found.length ? Math.max(...found) : undefined };
}
/** Whether the driver wrote the session after `at`: a move, a key, or a link of another agent. */
function writtenSince(s, at) {
    return (s.history.some(h => h.actor !== "engine" && h.event !== "delivery" && Date.parse(h.at) > at) ||
        (s.agent_links ?? []).some(l => l.role !== DRIVER_ROLE && Date.parse(l.at) > at));
}
/** What a STALE line of a session whose driver acked the parent's answer adds: the answer arrived, so the silence is the worker's. */
function ackedNote(s, now) {
    const st = askStanding(s, now);
    return st?.kind === "acked"
        ? ` — the parent's answer reached the driver (acked ${st.acked_at}): this silence is the worker's, not the parent's`
        : "";
}
/** `{ claude_code_pid_start }` of this session's Claude Code process; empty when `ps` cannot tell. */
function ownerStartEntry() {
    const start = processStart(ownerPid());
    return start === undefined ? {} : { [OWNER_START_KEY]: start };
}
export class Engine {
    static GLOBAL_WORKFLOWS = new Set([
        "coding",
        "debugging",
        "bug-fix",
        "new-feature",
        "code-review",
        "explore",
        "web-research",
        "planning",
        "testing",
        "reflection",
        "investigate",
        "entry",
        "file-code",
        "file-review",
        "lint-review",
        "subagent",
        "review-push",
        "github-init",
        "docs",
        "batch",
        "batch-task",
        "research-task",
        "curator",
    ]);
    _storage;
    _loader;
    _executor;
    _sessionQueues = new Map();
    // Snapshot: sessions keep the workflow version they started with
    _snapshots = new Map();
    /** Per session and table workflow: the table it last ran under without a settings error. */
    _settingsTables = new Map();
    /** Per session and table workflow: the settings error a running session went on without. */
    _settingsErrors = new Map();
    /** The session `start` is building: a settings error refuses that start, and no saved session's call. */
    _startingSession;
    // Sessions whose processes the abort tool killed ahead of its queued abort:
    // their running action chain must stop, not route the killed exec's result.
    _aborting = new Set();
    /** The ledger appends of ended sessions, one after the other (see `_finalize`). */
    _ledgerTurn = Promise.resolve();
    // Sessions whose action state this server is running: their `running_exec`
    // is this server's own, never one to take over.
    _inFlight = new Set();
    _options;
    /** `<session>|<hold since>` of the holds whose condition-met line this process handed: the persisted `met_handed` follows. */
    _holdHanded = new Set();
    /** The last answer of a held condition, so one call that renders it three times runs a command once. */
    _holdChecked = new Map();
    // The ledger's run times, re-read by its appended tail.
    _estimates;
    /** The stale and Codex wait episodes the watchdog already woke a dispatcher for. */
    _staleWoken = new Set();
    _holdWoken = new Set();
    /** Agent transcripts the watch has read, re-read only when they change. */
    _turns = new Map();
    _watchdog;
    /** The jobs of `detach:` exec states. */
    _detached;
    constructor(storage, loader, executor, options = {}) {
        this._storage = storage;
        this._loader = loader;
        this._executor = executor;
        this._detached = new DetachedJobs(storage, executor);
        this._options = options;
        storage.events?.setDriverResolver(session => this._driverOf(session));
        storage.events?.setStateResolver((session, workflow, state) => {
            try {
                return this._resolveState(session, workflow, state);
            }
            catch {
                return undefined;
            }
        });
    }
    /** The id of the Claude Code conversation this server's process runs, as the SessionStart hook recorded it. */
    _claudeSessionId() {
        const dir = this._options.stateDir;
        return dir ? ownerConversation(dir, ownerPid()) : undefined;
    }
    /**
     * Resolve the active session for the current Claude Code PID.
     * Exactly one active session → its ID. More than one (e.g. parallel
     * sub-agents sharing the parent's ppid) → throw: picking one silently
     * would corrupt a sibling's session.
     */
    resolveSessionId(sessionId) {
        if (sessionId)
            return sessionId;
        const pid = ownerPid();
        const active = this._storage
            .readAll()
            .filter(s => s.context.claude_code_pid === pid && s.stack.length > 0);
        if (active.length === 0)
            throw new Error("No active session found. Call start first.");
        if (active.length > 1) {
            const candidates = active.map(s => `${s.session_id} (${s.stack[0].workflow})`).join(", ");
            throw new Error(`Multiple active sessions for this process: ${candidates}. Pass session_id explicitly.`);
        }
        return active[0].session_id;
    }
    /**
     * Check if the session belongs to the current Claude Code process.
     * When force=true, skip the check but warn if the owner process is still alive.
     * Returns a warning string if force was used, undefined otherwise.
     */
    /** A suspended session takes no step until `resume` hands it to a live process. */
    assertNotSuspended(sessionId) {
        const session = this._storage.read(sessionId);
        if (session?.suspended_at)
            throw new Error(`Session "${sessionId}" is suspended (since ${session.suspended_at}). Call resume({ session_id: "${sessionId}" }) first.`);
    }
    assertOwnership(sessionId, force) {
        const session = this._storage.read(sessionId);
        if (!session)
            throw new Error(`Session "${sessionId}" not found`);
        const owner = session.context.claude_code_pid;
        const currentPid = ownerPid();
        if (owner !== undefined && owner !== currentPid) {
            if (!force) {
                throw new Error(`Session "${sessionId}" belongs to PID ${owner} (current: ${currentPid}). Use force: true to override.`);
            }
            if (ownerAlive(session.context)) {
                return `Warning: session "${sessionId}" belongs to PID ${owner} which is still alive. Proceeding due to force: true.`;
            }
        }
    }
    /** The pool offset of the queue line `initial.task` of `initial.queue_file` (else the parent's queue file); the parent's own offset when the line cannot be read. */
    _taskOffsetOf(initial, parent) {
        const file = initial.queue_file ?? parent?.context.queue_file;
        if (initial.task && typeof file === "string") {
            try {
                const offset = taskOffsetOf(readQueue(file), initial.task);
                if (offset !== undefined)
                    return offset;
            }
            catch {
                /* an unreadable queue: no offset of its own */
            }
        }
        return parent?.task_offset ?? 0;
    }
    async start(requestedName, actor, parentSessionId, cwd, priority, initialContext, forceReason) {
        const workflowName = canonicalWorkflowName(requestedName, "a start by name");
        if (cwd !== undefined)
            Engine._assertSessionCwd(cwd);
        if (priority !== undefined)
            PriorityLevelSchema.parse(priority);
        const initial = initialContext ?? {};
        for (const key of Object.keys(initial))
            if (key === "cwd" ||
                key === "claude_code_pid" ||
                key === OWNER_START_KEY ||
                key === "project" ||
                key === "project_root")
                throw new Error(`start context: "${key}" is the engine's (pass cwd as its own argument)`);
        // A parentless start while this process holds an active root is refused: the old idempotent
        // reply handed the root's id to whoever asked (a sub-agent that then aborted it).
        if (!parentSessionId) {
            // Starting the selected workflow as a root would leave master's tail waiting forever.
            const waitingMaster = this._storage.readAll().find(session => {
                const frame = session.stack[session.active_frame];
                return (session.context.claude_code_pid === ownerPid() &&
                    !session.suspended_at &&
                    frame?.workflow === ENTRY_WORKFLOW &&
                    frame.current_state === "run_project" &&
                    session.context.project_workflow === workflowName);
            });
            if (waitingMaster)
                throw new Error("start refused: entry is waiting at run_project for this workflow. Call modify on the entry session to add the sub-workflow and execute transition, then transition execute.");
            const refusal = secondRootRefusal(this._storage, ownerPid(), forceReason);
            if (refusal)
                throw new Error(refusal);
            if (forceReason?.trim())
                console.error(`start: a second root session on purpose in PID ${ownerPid()}: ${forceReason.trim()}`);
        }
        let sessionId;
        do {
            sessionId = randomBytes(4).toString("hex");
        } while (this._storage.read(sessionId));
        const clash = this.clashNote(workflowName, cwd);
        if (clash)
            throw new Error(`start refused: ${clash}`);
        const workflows = this._workflowsAt(cwd);
        const wf = workflows.get(workflowName);
        if (!wf) {
            const note = this.untrustedNote(workflowName, cwd);
            const broken = this.brokenNote(workflowName, cwd);
            if (broken)
                throw new Error(`Workflow "${workflowName}" failed to load: ${broken}`);
            throw new Error(`Workflow "${workflowName}" not found${note ? `. ${note}` : ""}`);
        }
        assertNoLegacyProjectSettings(cwd ?? process.cwd());
        if (!wf.model_table)
            assertNoProjectModelStages(cwd ?? process.cwd(), workflowName, () => this._diskStages(cwd, workflowName));
        const reserve = async (savedParent) => {
            const parent = savedParent && this.migrateNestedDispatcher(savedParent);
            const parentDispatcher = parent && this._activeDispatcher(parent);
            const agent = parentDispatcher && parent ? dispatcherHandoffOf(parent)?.agent_id : undefined;
            if (parent && parentDispatcher)
                this._assertDispatcherChildStart(parent, initial.task, wf.driver !== undefined, actor, agent);
            const level = priority ??
                parent?.priority ??
                projectDefaultPriority(cwd ?? process.cwd()) ??
                DEFAULT_PRIORITY_LEVEL;
            // A task session carries the offset of its queue line; a child inherits its parent's.
            const taskOffset = this._taskOffsetOf(initial, parent);
            // Snapshot all workflows for this session
            this._snapshots.set(sessionId, workflows);
            const now = new Date().toISOString();
            const frame = {
                workflow: workflowName,
                current_state: wf.initial,
                state_visits: {},
                total_transitions: 0,
            };
            const rootSessionId = parentSessionId
                ? rootSessionIdOf(parent ?? { session_id: parentSessionId })
                : sessionId;
            const claudeSessionId = this._claudeSessionId();
            const created = {
                session_id: sessionId,
                ...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
                root_session_id: rootSessionId,
                priority: level,
                ...(taskOffset ? { task_offset: taskOffset } : {}),
                stack: [frame],
                active_frame: 0,
                started_at: now,
                updated_at: now,
                history: [{ frame: 0, event: "start", workflow: workflowName, at: now, actor }],
                overrides: {},
                context: {
                    ...initial,
                    claude_code_pid: ownerPid(),
                    // told apart from a program that later gets the same PID (`ownerAlive`)
                    ...ownerStartEntry(),
                    cwd: cwd ?? process.cwd(),
                    // resolved while the worktree exists: a removed one can no longer be mapped to its checkout
                    project: projectNameOf(cwd ?? process.cwd()),
                    // `{{project_root}}` / WF_PROJECT_ROOT, fixed here for the same reason
                    project_root: projectRoot(cwd ?? process.cwd()),
                },
                ...(claudeSessionId ? { claude_session_id: claudeSessionId } : {}),
            };
            if (MODEL_KEYS.difficulty in initial &&
                wf.model_table &&
                parseDifficulty(initial[MODEL_KEYS.difficulty]) === null)
                throw new Error(`${difficultyError(initial[MODEL_KEYS.difficulty])} (the workflow's model_table maps it)`);
            // Entry validates the starting project's effective model table before saving a session.
            const enter = () => {
                const target = this._enterTarget(created, frame, wf.initial);
                return this._withEntry({
                    ...created,
                    stack: [
                        {
                            ...frame,
                            current_state: target.name,
                            ...this._visitsOnEntry(frame, target.state, target.name, target.visits),
                        },
                    ],
                    history: [...created.history, ...skipHistory(target.skipped, 0, now)],
                    global_state_visits: { [`${workflowName}:${target.name}`]: 1 },
                }, new Set(Object.keys(initial)));
            };
            this._startingSession = sessionId;
            let modelled;
            try {
                modelled = enter();
            }
            finally {
                this._startingSession = undefined;
            }
            // Kept in the context: a dispatcher after a restart or compaction re-spawns the driver from it.
            // The opt-in is read once, here: the key's presence is what later calls go by.
            const dispatcherCall = wf.dispatcher && dispatcherOn(wf.dispatcher)
                ? this._dispatcherCall(modelled, wf.dispatcher)
                : undefined;
            // The dispatcher's agent id (when it is linked and the parent is a dispatcher session): a driver that lost it
            // to a compaction reads it here; linking a respawned dispatcher refreshes it (linkAgent).
            const dispatcherAgent = agent ? { [DISPATCHER_AGENT_KEY]: agent } : {};
            const withCalls = wf.driver
                ? {
                    ...modelled,
                    context: {
                        ...modelled.context,
                        [DRIVER_CALL_KEY]: this._driverCall(modelled, wf.driver, parent),
                    },
                }
                : dispatcherCall !== undefined
                    ? {
                        ...modelled,
                        context: {
                            ...modelled.context,
                            [DISPATCHER_CALL_KEY]: dispatcherCall,
                            ...(wf.dispatcher?.after ? { [DISPATCHER_AFTER_KEY]: wf.dispatcher.after } : {}),
                        },
                    }
                    : modelled;
            const session = {
                ...withCalls,
                context: { ...withCalls.context, ...dispatcherAgent },
            };
            await this._claimTask(session);
            await this._storage.write(sessionId, session);
            return { session, dispatcherCall };
        };
        const { session, dispatcherCall } = await (parentSessionId
            ? this._storage.withParentLock(parentSessionId, reserve)
            : reserve(null)).catch(error => {
            this._snapshots.delete(sessionId);
            this._settingsTables.delete(sessionId);
            throw error;
        });
        const entered = session.stack[0].current_state;
        const status = await this._enterInitial(session, workflowName, entered, [], entered !== wf.initial);
        if (status.dispatcherHandoff)
            return status;
        if (dispatcherCall !== undefined)
            return { ...status, driverCall: dispatcherCall };
        return wf.driver ? { ...status, driverCall: String(session.context[DRIVER_CALL_KEY]) } : status;
    }
    /** Check ownership and duplicates while the parent lock is held, before the child is visible. */
    _assertDispatcherChildStart(parent, task, hasDriver, actor, agent) {
        if ((task || hasDriver) &&
            (!agent || actor !== agent || !(isAgentId(actor) || actor === MODULE_DISPATCHER_ID))) {
            const next = agent
                ? `Ask the linked dispatcher (${agent}) to call start with its agent id as actor.`
                : `Spawn and link the dispatcher using the DRIVER block in status({ session_id: "${parent.session_id}", key: "${DISPATCHER_CALL_KEY}" }).`;
            throw new Error(`Only the linked dispatcher may start tasks under ${parent.session_id}. ${next}`);
        }
        // Under a dispatcher agent a task is never started twice: its memory of a dispatch is not the truth.
        if (task) {
            const twin = this._storage
                .readAll()
                .find(s => s.parent_session_id === parent.session_id &&
                s.stack.length > 0 &&
                s.context.task === task);
            if (twin) {
                const call = typeof twin.context[DRIVER_CALL_KEY] === "string"
                    ? `its driver's call is status({ session_id: "${twin.session_id}", key: "${DRIVER_CALL_KEY}" })`
                    : "its workflow declares no `driver:`, so it has no driver call: the main conversation drives it";
                throw new Error(`task "${task}" already runs under ${parent.session_id} as session ${twin.session_id} (${twin.agent_id ? `agent ${twin.agent_id}` : "no agent linked"}): start no second one — ${call}`);
            }
        }
    }
    /** The first status of a new session: its initial state may be a skill gate, a sub-workflow or an action. */
    async _enterInitial(session, workflowName, initial, taskOps, skipped) {
        const initialState = this._resolveState(session, workflowName, initial);
        if (skipped && initialState?.terminal && !Object.keys(initialState.transitions ?? {}).length)
            return this._popStack(session, initialState.outcome === "fail" ? "fail" : "complete", taskOps);
        if (this._isSkillGate(initialState)) {
            return this._handleSkillGate(session, initialState, taskOps);
        }
        if (initialState?.sub_workflow) {
            return this._pushSubWorkflow(session, initialState, taskOps);
        }
        if (this._isActionState(initialState)) {
            return this._executeActionState(session, initialState, taskOps);
        }
        return this._buildStatus(session, taskOps);
    }
    /** The Agent call that spawns a `dispatcher:` workflow's dispatcher on this new session. */
    _dispatcherCall(session, dispatcher) {
        const instructions = resolveDriverRef(dispatcher.prompt_ref, String(session.context.cwd));
        return renderDispatcherCall({
            dispatcher,
            sessionId: session.session_id,
            instructions,
            instructionsExist: fs.existsSync(instructions),
            spawnDepth: process.env[SPAWN_DEPTH_ENV],
            mode: Engine._dispatcherModeOf(session, dispatcher),
        });
    }
    /**
     * Who drives a dispatching session: its link decides (the module's id, or an agent's), else the opt-in variable as it
     * reads now; an unset or off variable with a saved call stays the agent.
     */
    static _dispatcherModeOf(session, dispatcher) {
        const linked = dispatcherHandoffOf(session)?.agent_id;
        if (linked === MODULE_DISPATCHER_ID)
            return "module";
        if (linked)
            return "agent";
        return dispatcherMode(dispatcher) ?? "agent";
    }
    /** The mode of the session's active dispatcher, undefined when it runs none. */
    dispatcherModeOf(sessionId) {
        const saved = this._storage.read(sessionId);
        if (!saved || saved.stack.length === 0)
            return undefined;
        const s = this.migrateNestedDispatcher(saved);
        const dispatcher = this._activeDispatcher(s);
        return dispatcher ? Engine._dispatcherModeOf(s, dispatcher.definition) : undefined;
    }
    /** Move a legacy session-level link to its nested campaign's frame. */
    migrateNestedDispatcher(session) {
        const call = session.context[DISPATCHER_CALL_KEY];
        if (session.active_frame < 1 || typeof call !== "string" || call === "")
            return session;
        let owner;
        try {
            // A dispatcher declared at the root owns the original session-level keys.
            owner = session.stack.findIndex(frame => this._getWorkflow(session.session_id, frame.workflow).dispatcher !== undefined);
        }
        catch {
            return session;
        }
        if (owner < 1)
            return session;
        const context = { ...session.context };
        const after = context[DISPATCHER_AFTER_KEY];
        delete context[DISPATCHER_CALL_KEY];
        delete context[DISPATCHER_AFTER_KEY];
        const stack = [...session.stack];
        const frame = stack[owner];
        stack[owner] = {
            ...frame,
            dispatcher: frame.dispatcher ?? {
                call,
                after: typeof after === "string" ? after : undefined,
                agent_id: session.agent_id,
            },
        };
        return { ...session, context, stack, agent_id: undefined, agent_step: undefined };
    }
    /** A dispatcher can be the root workflow or an in-stack workflow under master. */
    _activeDispatcher(session) {
        const frame = session.stack[session.active_frame];
        if (!frame)
            return undefined;
        let definition;
        try {
            definition = this._getWorkflow(session.session_id, frame.workflow).dispatcher;
        }
        catch {
            return undefined;
        }
        if (!definition)
            return undefined;
        if (!dispatcherHandoffOf(session) && !dispatcherOn(definition))
            return undefined;
        return { definition, call: this._dispatcherCall(session, definition) };
    }
    /**
     * The dispatcher's call when this call's moves left the `after` state of the session's
     * `dispatcher:` (the main conversation's last own state): the reply repeats the block there.
     */
    _dispatcherCallLeaving(sessionId, movesBefore) {
        const s = this._storage.read(sessionId);
        if (!s || dispatcherHandoffOf(s)?.agent_id)
            return undefined;
        const dispatcher = this._activeDispatcher(s);
        if (!dispatcher?.definition.after)
            return undefined;
        const { after } = dispatcher.definition;
        const left = s.history
            .slice(movesBefore)
            .some(h => h.frame === s.active_frame && h.from === after);
        return left ? dispatcher.call : undefined;
    }
    /** The Agent call that spawns a `driver:` workflow's driver on this new session. */
    _driverCall(session, driver, parent) {
        const cwd = String(session.context.cwd);
        const instructions = resolveDriverRef(driver.prompt_ref, cwd);
        const str = (v) => typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : undefined;
        return renderDriverCall({
            driver,
            sessionId: session.session_id,
            task: str(session.context.task),
            queueFile: str(session.context.queue_file) ?? str(parent?.context.queue_file),
            instructions,
            instructionsExist: fs.existsSync(instructions),
        });
    }
    /**
     * Serialize MCP mutations and automatic refills of the same session through their action chains.
     * A context write and transition can arrive in parallel. Each session has its own queue, so an
     * exec cannot hold up an unrelated tool call. Cascades into other sessions still run directly.
     */
    serializeSession(key, fn) {
        if (key === null)
            return fn();
        // ast-grep-ignore: then-without-catch -- the caller gets the rejection through run
        const run = (this._sessionQueues.get(key) ?? Promise.resolve()).then(fn);
        const release = () => {
            if (this._sessionQueues.get(key) === tail)
                this._sessionQueues.delete(key);
        };
        const tail = run.then(release, release);
        this._sessionQueues.set(key, tail);
        return run;
    }
    /**
     * Take a transition. `set` = context keys written first, in order, each as `setContext` would
     * (own history line, `model_table` derivation), in the SAME write as the move: the entered
     * state sees them, and a refused key or a refused move writes none of it.
     */
    async transition(sessionId, transitionName, actor, set) {
        const before = this._storage.read(sessionId);
        const movesBefore = before?.history.length ?? 0;
        const moved = await this._transition(sessionId, transitionName, actor, set);
        await this._clearWakeOwed(sessionId, actor, before?.context[WAKE_OWED_KEY]);
        const status = (await this.settleOwedSlot(sessionId)) ??
            (await this._settleReviewRefill(sessionId)) ??
            moved;
        const call = this._dispatcherCallLeaving(sessionId, movesBefore);
        const settingsWarning = this.takeSettingsWarning(sessionId);
        const warned = settingsWarning === undefined ? {} : { settingsWarning };
        if (call !== undefined && this.dispatcherModeOf(sessionId) === "module") {
            // module mode: the module needs no spawn, so the engine links it the moment main hands the session over
            await this.linkAgent(sessionId, MODULE_DISPATCHER_ID, DRIVER_ROLE);
            return { ...this.getStatus(sessionId), driverCall: call, ...warned };
        }
        if (status.dispatcherHandoff)
            return { ...status, ...warned };
        return { ...status, ...(call === undefined ? {} : { driverCall: call }), ...warned };
    }
    async _transition(sessionId, transitionName, actor, set, wakeOnDispatch = false) {
        const session = this._storage.read(sessionId);
        if (!session)
            throw new Error(`Session "${sessionId}" not found`);
        if (session.stack.length === 0)
            throw new Error(`Session "${sessionId}" has no active workflow`);
        const keys = Object.entries(set ?? {});
        // Session is waiting for children to complete — try to resolve
        if (session.pending_pop) {
            if (keys.length > 0)
                throw new Error("`set` cannot ride a transition of a session waiting for its children: nothing was written; use context_set");
            const result = await this.retryPendingPop(sessionId);
            if (result)
                return result;
            throw new Error(this._formatChildrenBlockError(sessionId));
        }
        const move = this._prepareTransition(session, transitionName, actor, keys, wakeOnDispatch);
        // The answered line takes a slot where the pick would admit it, or the move is refused before anything is written.
        if (move.leaving !== undefined)
            await this._claimSlot(move.updated);
        if (move.retryTask) {
            const { queue_file: file, task } = session.context;
            if (typeof file === "string" && typeof task === "string") {
                const result = await markQueue(file, task, "running", undefined, {
                    retry: true,
                    session: this._queueSession(session, file, task),
                });
                if (result.difficulty !== undefined)
                    move.updated = this._withKey(move.updated, "difficulty", String(result.difficulty.to), "engine");
            }
        }
        else
            await this._claimTask(move.updated, session);
        await this._storage.write(sessionId, move.updated);
        return this._finishTransition(move);
    }
    _prepareTransition(session, transitionName, actor, keys, wakeOnDispatch) {
        session = this.migrateNestedDispatcher(session);
        const sessionId = session.session_id;
        const frame = session.stack[session.active_frame];
        const wf = this._getWorkflow(sessionId, frame.workflow);
        const state = this._resolveState(session, frame.workflow, frame.current_state);
        if (!state)
            throw new Error(`State "${frame.current_state}" not found in workflow "${frame.workflow}"`);
        // terminal states without transitions are truly final; with transitions they allow re-entry
        if (state.terminal && (!state.transitions || Object.keys(state.transitions).length === 0)) {
            throw new Error(`Cannot transition from terminal state "${frame.current_state}"`);
        }
        const transitions = state.transitions ?? {};
        let requested = transitions[transitionName];
        if (!requested) {
            const available = Object.keys(transitions).join(", ");
            throw new Error(`Transition "${transitionName}" not available. Available: ${available}`);
        }
        const retryTask = session.active_frame === 0 &&
            frame.current_state === "blocked" &&
            transitionName === "retry" &&
            requested === wf.initial;
        if (retryTask && keys.length > 0)
            throw new Error('Transition "retry" reclaims the same task and queue; take it without set');
        // a human wait is left only by the answer recorded for it, and that answer's route
        const leaving = state.human ? this._humanLeave(session, state, transitionName) : undefined;
        if (leaving !== undefined) {
            if (keys.length > 0)
                throw new Error(`\`set\` cannot ride the move out of a human wait: the engine writes the answer's text into \`${leaving.key}\`; nothing was written`);
            if (leaving.movedTo !== undefined)
                requested = leaving.movedTo;
            // an answered wait is finished first: its gate runs at the urgent task offset, not behind ordinary tasks
            session = {
                ...session,
                context: withAnswerKept(session.context, leaving.key, leaving.text),
                human_wait: undefined,
                ...(typeof session.context.queue_file === "string" &&
                    typeof session.context.task === "string"
                    ? { task_offset: Math.max(session.task_offset ?? 0, TASK_PRIORITY_OFFSETS.urgent) }
                    : {}),
            };
        }
        // Every admitted line needs an active child before the dispatcher leaves dispatch.
        const queueFile = session.context.queue_file;
        if (frame.current_state === "dispatch" &&
            transitionName === "dispatched" &&
            typeof queueFile === "string" &&
            fs.existsSync(queueFile)) {
            const activeTasks = new Set(this._storage
                .readAll()
                .filter(s => s.parent_session_id === sessionId && s.stack.length > 0)
                .map(s => s.context.task));
            const missing = readQueue(queueFile)
                .lines.filter(line => line.status === "running" && !inCloudWindow(line) && !activeTasks.has(line.id))
                .map(line => line.id);
            if (missing.length > 0)
                throw new Error(`Transition "dispatched" refused: running queue line(s) ${missing.join(", ")} have no active task session; start each line first`);
        }
        // a dispatching session's `collect` cannot end while a task holds a parent answer nobody relayed
        if (frame.current_state === "collect" && PARENT_ANSWER_GUARDED.has(transitionName)) {
            const held = this.parentAnswerLines(sessionId);
            if (held.length > 0)
                throw new Error(`Transition "${transitionName}" refused: a task holds a parent_answer not yet relayed (unrelayed). SendMessage each to its driver as \`MAIN DECISION (quoted, the main conversation's own word): task=<ID>: <text>\`, then context_set the task session's \`parent_answer\` to "":\n${held.join("\n")}`);
        }
        // a dispatching session does not end its run while queue lines wait for their owner's answer or run in the cloud window
        if (frame.current_state === "collect" && transitionName === "stalled") {
            const waiting = this._queueLineIds(session, l => l.status === "awaiting");
            if (waiting.length > 0)
                throw new Error(`Transition "stalled" refused: ${waiting.length} line(s) of the queue await their owner's answer (${waiting.join(", ")}): end the turn; \`refill\` once an answer is recorded`);
            const cloud = this._queueLineIds(session, inCloudWindow);
            if (cloud.length > 0)
                throw new Error(`Transition "stalled" refused: ${cloud.length} line(s) of the queue run in the cloud window (${cloud.join(", ")}) and come back here to land: end the turn; \`refill\` once one is back`);
        }
        if (frame.current_state === "blocked" &&
            transitionName === "parent_fix" &&
            (frame.workflow === "engine-task" ||
                (requested === "parent_fix" &&
                    this._loader.usesBundledBatchParentFix(this._resolveState(session, frame.workflow, requested))))) {
            const brief = keys.find(([key]) => key === "parent_fix_brief")?.[1];
            if (typeof brief !== "string" || brief.trim() === "") {
                throw new Error('Transition "parent_fix" refused: supply a nonempty parent_fix_brief in set');
            }
        }
        for (const [key, value] of keys) {
            if (isCodexRetryAnswer(key, value))
                throw new Error('Use context_set with parent_answer "retry" to end a Codex limit wait.');
            session = this._withKey(session, key, value, actor);
        }
        // A batch review's FIXES taken by `fix` is the next work round's cause, whatever the heir's `work` declares:
        // recorded here, not in a state an heir's own route skips. The verdict rides on `set.review_text` or, when the
        // driver sets none, is the verdict line of the review file that route files.
        const task = session.context.task;
        const batchFix = transitionName === "fix" &&
            requested === "work" &&
            BATCH_REVIEW_STATES.has(frame.current_state);
        // The commit this FIXES list was given on: `fix_scope` compares the fix round's code patch with it.
        if (batchFix && typeof session.context.reviewed_sha === "string") {
            session = this._withKey(session, "fix_reviewed_sha", session.context.reviewed_sha, actor);
        }
        if (batchFix &&
            typeof task === "string" &&
            task !== "" &&
            !keys.some(([key]) => key === "fix_cause")) {
            const file = `/tmp/wf-batch-logs/${task}/review.md`;
            const given = keys.find(([key]) => key === "review_text")?.[1];
            const verdict = given === undefined
                ? filedFixesVerdict(file)
                : typeof given === "string" && FIXES_VERDICT.test(given.trim())
                    ? given
                    : undefined;
            if (verdict !== undefined) {
                session = this._withKey(session, "fix_cause", verdict, actor);
                session = this._withKey(session, "review_file", file, actor);
            }
        }
        const failNote = session.context.fail_note;
        if (retryTask) {
            const context = { ...session.context };
            for (const key of [
                "fail_note",
                "review_text",
                "reviewed_sha",
                "review_class",
                "fix_cause",
                "fix_reviewed_sha",
            ])
                delete context[key];
            session = { ...session, context, fail_queue_on_terminal: undefined };
        }
        else if (session.active_frame === 0 &&
            (transitionName === "close" || transitionName === "stop") &&
            typeof failNote === "string" &&
            failNote.trim()) {
            session = { ...session, fail_queue_on_terminal: true };
        }
        const now = new Date().toISOString();
        // an answer starts the owner's round: the other states' max_visits count from here
        const roundFrame = retryTask
            ? {
                ...frame,
                total_transitions: 0,
                visit_base: frame.state_visits,
                task_retry_base: frame.state_visits,
            }
            : leaving !== undefined
                ? { ...frame, round_base: { ...frame.state_visits } }
                : frame;
        const { name: targetStateName, state: targetState, visits: targetVisits, exhausted, skipped, } = this._enterTarget(session, roundFrame, requested);
        // Check max_transitions
        const maxTransitions = wf.max_transitions ?? DEFAULT_MAX_TRANSITIONS;
        if (roundFrame.total_transitions >= maxTransitions &&
            !isClosingMove(wf, skipped.length ? targetStateName : requested)) {
            throw new Error(`Max transitions (${maxTransitions}) reached for workflow "${frame.workflow}"` +
                ` — only a move that closes the run is accepted now`);
        }
        const updatedFrame = {
            ...roundFrame,
            current_state: targetStateName,
            ...this._visitsOnEntry(roundFrame, targetState, targetStateName, targetVisits),
            total_transitions: roundFrame.total_transitions + 1,
        };
        const historyEntry = {
            frame: session.active_frame,
            from: frame.current_state,
            to: targetStateName,
            via: transitionName,
            at: now,
            actor,
            ...(exhausted ? { detail: exhausted } : {}),
        };
        const globalKey = `${frame.workflow}:${targetStateName}`;
        const prevGlobal = session.global_state_visits ?? {};
        // Mark skill gate skills as loaded when transitioning from a skill gate state
        const skillUpdate = state?.skills?.length
            ? {
                loaded_skills: {
                    ...(session.loaded_skills ?? {}),
                    ...Object.fromEntries(state.skills.map(s => [stripOptionalPrefix(s), session.skill_epoch ?? 0])),
                },
            }
            : {};
        const updated = this._withEntry({
            ...session,
            ...skillUpdate,
            wake_on_dispatch: wakeOnDispatch ? true : undefined,
            stack: session.stack.map((f, i) => (i === session.active_frame ? updatedFrame : f)),
            updated_at: now,
            history: [
                ...session.history,
                ...skipHistory(skipped, session.active_frame, now),
                historyEntry,
            ],
            global_state_visits: { ...prevGlobal, [globalKey]: (prevGlobal[globalKey] ?? 0) + 1 },
        });
        return { updated, state, targetState, leaving, retryTask };
    }
    async _finishTransition(move) {
        let { updated } = move;
        const { state, targetState, leaving } = move;
        const sessionId = updated.session_id;
        if (leaving !== undefined)
            await this._takeHuman(updated, leaving.passes);
        const taskOps = [];
        if (state?.task) {
            taskOps.push({ action: "complete", subject: state.task });
        }
        // Check if target is terminal
        if (targetState?.terminal) {
            const hasTransitions = targetState.transitions && Object.keys(targetState.transitions).length > 0;
            if (!hasTransitions) {
                // Hard terminal — pop stack as usual
                const outcome = targetState.outcome === "fail" ? "fail" : "complete";
                return this._popStack(updated, outcome, taskOps);
            }
            // Soft terminal — mark in session, stay in state
            updated = { ...updated, soft_terminal: true };
            await this._storage.write(sessionId, updated);
            return this._buildStatus(updated, taskOps);
        }
        // Clear soft_terminal if leaving a soft-terminal state
        if (updated.soft_terminal) {
            updated = { ...updated, soft_terminal: false };
            await this._storage.write(sessionId, updated);
        }
        // Order: skill_gate → sub_workflow → action
        if (this._isSkillGate(targetState)) {
            return this._handleSkillGate(updated, targetState, taskOps);
        }
        if (targetState?.sub_workflow) {
            return this._pushSubWorkflow(updated, targetState, taskOps);
        }
        if (this._isActionState(targetState)) {
            return this._executeActionState(updated, targetState, taskOps);
        }
        if (targetState?.human)
            return this._enterHuman(updated, targetState, taskOps);
        return this._buildStatus(updated, taskOps);
    }
    /**
     * The move out of the human wait `state` by `route`: refused unless the recorded answer names that route.
     * Gives the context key and text to write, whether the answer passes the line's gate, and the `moved:` state
     * a passing answer enters instead when the repo's HEAD moved during the wait.
     */
    _humanLeave(session, state, route) {
        const spec = state.human;
        const wait = liveHumanWait(session);
        const answer = wait?.answer;
        if (!answer)
            throw new Error(`State "${session.stack[session.active_frame].current_state}" waits for a human answer: nothing moved. The owner answers with the \`answer\` tool (session ${session.session_id}, route one of ${Object.keys(state.transitions ?? {}).join(", ")}) or from the dashboard; a driver hands back its AWAITING line and stops`);
        if (answer.route !== route)
            throw new Error(`Transition "${route}" refused: the owner's recorded answer is \`${answer.route}\` — take that one`);
        const passes = spec.passes === undefined || spec.passes.includes(route);
        const movedTo = passes ? this._movedTo(session, spec.moved, wait) : undefined;
        return { key: answerKeyOf(spec), text: answer.text, passes, ...(movedTo ? { movedTo } : {}) };
    }
    /** The `moved:` state, when one is declared and the repo's HEAD is no longer the one the wait began at. */
    _movedTo(session, moved, wait) {
        if (moved === undefined || wait?.head === undefined)
            return undefined;
        const now = repoHead(Engine._cwdOf(session));
        return now !== undefined && now !== wait.head ? moved : undefined;
    }
    /**
     * Enter the human wait `state`: record what it asks and shows on the session, keep its `stop` command for the
     * session's end, and — for a queue task — move its line to `awaiting`, which frees its window slot.
     */
    async _enterHuman(session, state, taskOps, actionPrompt) {
        const spec = state.human;
        const frame = session.stack[session.active_frame];
        const vars = this._buildTemplateVars(session, false);
        const now = new Date().toISOString();
        const cwd = Engine._cwdOf(session) ?? process.cwd();
        const question = render(spec.question, vars).trim();
        const show = showEntries((spec.show ?? []).map(v => render(v, vars)));
        const head = repoHead(cwd);
        const stop = spec.stop === undefined ? undefined : render(spec.stop, vars);
        const holds = session.human_holds ?? [];
        const hold = { state: frame.current_state, command: stop ?? "", cwd };
        const kept = stop === undefined || holds.some(h => h.command === hold.command && h.cwd === cwd)
            ? holds
            : [...holds, hold];
        const updated = {
            ...session,
            human_resume_warning: undefined,
            human_wait: {
                frame: session.active_frame,
                state: frame.current_state,
                visit: frame.state_visits[frame.current_state] ?? 1,
                since: now,
                question,
                show,
                routes: Object.keys(state.transitions ?? {}),
                ...(head !== undefined ? { head } : {}),
            },
            ...(kept.length > 0 ? { human_holds: kept } : {}),
            updated_at: now,
        };
        await this._storage.write(session.session_id, updated);
        const file = updated.context.queue_file;
        const task = updated.context.task;
        let note;
        if (typeof file === "string" && typeof task === "string") {
            try {
                await markAwaiting(file, task, {
                    since: now,
                    session: updated.session_id,
                    state: frame.current_state,
                    question,
                    show,
                    ...(spec.frees_touches === true ? { freesTouches: true } : {}),
                });
            }
            catch (err) {
                note = `note: queue line ${task} was not marked awaiting (${err.message}): it keeps its window slot.`;
            }
        }
        // under a dispatcher the wait is a hand-back the ENGINE records, so no relay can lose it (recorded once per wait start)
        const id = updated.session_id;
        await this.recordHandback(dispatcherIdOf(this._storage, updated), {
            id: `AWAITING:${id}:${now}`,
            kind: "AWAITING",
            session: id,
            ...(typeof task === "string" ? { task } : {}),
            text: `AWAITING task=${typeof task === "string" ? task : "?"} session=${id} question=${firstLine(question)}\n  answers: ${updated.human_wait?.routes.join(" | ")}`,
        });
        const status = this._buildStatus(updated, taskOps, actionPrompt);
        return note === undefined ? status : { ...status, prompt: `${status.prompt}\n${note}` };
    }
    /**
     * The move out of a human wait whose queue line is still `awaiting` (no pick resumed it): the line runs again only
     * where the pick would admit it, the window then the reserve; a full window refuses the move, so an answered wait
     * never runs outside both. A queue that cannot be written refuses it too. A line already resumed, no queue file and no
     * such line let the move stand.
     */
    async _claimSlot(session) {
        const file = session.context.queue_file;
        const task = session.context.task;
        if (typeof file !== "string" || typeof task !== "string")
            return;
        let got;
        try {
            got = await takeAwaiting(file, task, session.session_id);
        }
        catch (err) {
            throw new Error(`The move out of the human wait is refused: the queue ${file} could not be written to claim a slot for ${task} (${err.message}); the line stays \`awaiting\` with its answer and nothing was written. Take the same route again`);
        }
        if (got === "full")
            throw new Error(`The move out of the human wait is refused: the window of ${file} is full (batch_size plus reserve_slots lines run), and the line ${task} stays \`awaiting\` with its answer. The pick resumes it on the next free slot, ahead of every pending line: hand back the AWAITING line and stop; nothing was written`);
    }
    /** A passing answer was taken: it is recorded on a line that carries `human_gate:`. Never throws. */
    async _takeHuman(session, passes) {
        const file = session.context.queue_file;
        const task = session.context.task;
        if (typeof file !== "string" || typeof task !== "string" || !passes)
            return;
        try {
            await markHumanPassed(file, task);
        }
        catch {
            // no queue, no line: the move stands; a land of a gated line is refused at its done mark
        }
    }
    /** The answer to question `ask` (`cloud-<id>`) of a line some live session's queue has in the cloud window. */
    answerCloud(ask, route, text, by = "main") {
        const dir = this._options.stateDir;
        if (dir === undefined)
            throw new Error("this server keeps no cloud runs");
        const files = this._storage
            .readWhere(h => h.live && typeof h.queueFile === "string")
            .flatMap(s => (typeof s.context.queue_file === "string" ? [s.context.queue_file] : []));
        return answerCloudQuestion(dir, [...new Set(files)], ask, { route, text, by });
    }
    /** The owner's answer to the human wait `sessionId` stands at (the `answer` tool). */
    async answer(sessionId, route, text, by = "main") {
        const answer = await recordHumanAnswer(this._storage, sessionId, route, text, by);
        if (!answer.queueFile)
            return answer;
        let notes;
        try {
            const outcomes = await this.pickOnQueueWrite(answer.queueFile, false, false);
            notes = outcomes.map(outcome => {
                const head = `Dispatcher session ${outcome.session} is at ${outcome.state}; `;
                if (outcome.kind === "picked" || (outcome.kind === "owed" && outcome.state === "dispatch"))
                    return head + dispatcherWakeNote(this._storage.read(outcome.session));
                if (outcome.kind === "owed")
                    return head + "the pick is owed.";
                return head + (outcome.message ?? "inspect its status for recovery.");
            });
            // With the window and reserve full the answered line stays queued for the next eligible slot: no wake until admission.
            const admissible = planPick(readQueue(answer.queueFile)).admitted.length > 0;
            for (const dispatcher of dispatcherSessionsOf(this._storage.readAll(), answer.queueFile)) {
                if (!admissible || outcomes.some(outcome => outcome.session === dispatcher.session_id))
                    continue;
                const marked = await this._oweAnswerWake(dispatcher.session_id);
                if (marked)
                    notes.push(`Dispatcher session ${marked.session_id}: ${this._answerWakeNote(marked, "dispatch")}`);
            }
        }
        catch (error) {
            notes = [`Automatic dispatcher pick could not run: ${error.message}.`];
        }
        return { ...answer, note: answer.note + notes.map(note => `\nnote: ${note}`).join("") };
    }
    /**
     * A session that ends: its human waits' `stop` commands run once, and a queue line still `awaiting` its answer
     * (an abort at the wait) is failed, so no line stays awaiting with no session behind it. Never throws.
     */
    async _endHuman(session, why) {
        if (session.human_holds?.length)
            stopHumanHolds(session.human_holds);
        // what the ended session still asked of main (its wait, its question, its Codex wait) is moot now
        await retireHandbacks(this._storage, session.parent_session_id, h => h.session === session.session_id && RETIRED_AT_END.has(h.kind)).catch(() => undefined);
        const wait = session.human_wait;
        const file = session.context.queue_file;
        const task = session.context.task;
        if (wait === undefined || typeof file !== "string" || typeof task !== "string")
            return;
        try {
            await failAwaiting(file, task, session.session_id, `ended at the human wait ${wait.state} without an answer taken (${why})`);
        }
        catch {
            // no queue or line: the end stands
        }
    }
    /** When a pick resumed the session's queue line from a human wait; undefined without one, and on any read error. */
    _lineResumed(session) {
        const file = session.context.queue_file;
        const task = session.context.task;
        if (typeof file !== "string" || typeof task !== "string")
            return undefined;
        try {
            return readQueue(file).lines.find(l => l.id === task)?.meta.resumed;
        }
        catch {
            return undefined;
        }
    }
    /**
     * The verdict of a session whose human wait is answered and whose driver did not take the route: refused by the
     * host, or silent past the state's stale window since the answer reached it. Never while the line waits for a slot.
     */
    _answeredDriverGone(s, st, now) {
        const answer = liveHumanWait(s)?.answer;
        const agent = s.agent_id;
        if (!answer || !agent || !isAgentId(agent) || s.suspended_at || this._lineAwaiting(s))
            return undefined;
        const head = `driver gone: re-spawn from driver_call (answered ${answer.at}; `;
        const sent = answer.driver?.agent === agent ? answer.driver : undefined;
        if (sent?.refused) {
            const reason = sent.refused.reason;
            // only the user may bring back an agent they stopped
            const verdict = reason.startsWith("stopped by the user")
                ? `driver gone: ${agent} was stopped by the user: ask them before a re-spawn (answered ${answer.at}; `
                : head;
            return `${verdict}the wake to ${agent} was refused: ${reason})`;
        }
        if (!st)
            return undefined;
        // the driver was due to act once the pick resumed the line: a slot waited for is no silence of its own
        const resumed = this._lineResumed(s);
        const since = Math.max(Date.parse(st.since), resumed === undefined ? 0 : Date.parse(resumed));
        const heard = Math.max(since, agentActivityAt(agent, s.claude_session_id) ?? 0);
        if (now - heard <= st.after_s * 1000)
            return undefined;
        return `${head}${agent} took no step on it in ${formatSeconds(Math.floor((now - since) / 1000))}${sent?.delivered_at ? " after its wake was delivered" : ""})`;
    }
    /** Every linked worker of `s` has ended its turn: what still writes under the task is not their work. */
    _workersHandedBack(s) {
        const workers = (s.agent_links ?? []).filter(l => l.role === "worker");
        return (workers.length > 0 &&
            workers.every(l => this._agentTurn(l.agent_id, s.claude_session_id)?.ended !== undefined));
    }
    /** Whether the session's queue line is `awaiting` its human wait (answered or not, no pick resumed it); false on any read error. */
    _lineAwaiting(session) {
        const file = session.context.queue_file;
        const task = session.context.task;
        if (typeof file !== "string" || typeof task !== "string")
            return false;
        try {
            return readQueue(file).lines.some(l => l.id === task && l.status === "awaiting" && l.humanWait?.session === session.session_id);
        }
        catch {
            return false;
        }
    }
    /** The `awaiting` lines of a dispatching session's queue (its context names `queue_file` and `task_workflow`); [] on any read error. */
    _queueLineIds(session, wanted) {
        const file = session.context.queue_file;
        if (typeof file !== "string" || typeof session.context.task_workflow !== "string")
            return [];
        try {
            return readQueue(file)
                .lines.filter(wanted)
                .map(l => l.id);
        }
        catch {
            return [];
        }
    }
    /** A session cwd must be an absolute path of an existing directory. */
    static _assertSessionCwd(cwd) {
        if (!path.isAbsolute(cwd))
            throw new Error(`cwd must be an absolute path, got "${cwd}"`);
        let isDir = false;
        try {
            isDir = fs.statSync(cwd).isDirectory();
        }
        catch {
            /* missing */
        }
        if (!isDir)
            throw new Error(`cwd "${cwd}" is not an existing directory`);
    }
    /**
     * Kill a session's background exec groups and its in-flight foreground
     * execs — also one a dead server left running (`running_exec`, under this
     * boot only: after a reboot its pgid names some other process).
     */
    _killSessionProcesses(session) {
        for (const pid of Object.values(session.background_pids ?? {}))
            killProcessGroup(pid);
        this._executor.killSession(session.session_id);
        this._detached.kill(session);
        const run = session.running_exec;
        if (run) {
            // a written exit code means the run is over and its pgid may be anyone's by now
            if (Executor.sameBoot(run) && !fs.existsSync(run.rc))
                killProcessGroup(run.pgid);
            Executor.discardRun(run);
        }
    }
    /**
     * Kill the processes of an active session and of its active descendants
     * without touching session state. The abort tool calls this BEFORE queueing
     * behind the session's own running transition, whose foreground exec would
     * otherwise hold the abort until it exits. A finished session is left alone:
     * its recorded pids may have been reused.
     */
    killSessionTree(sessionId) {
        const session = this._storage.read(sessionId);
        if (!session || session.stack.length === 0)
            return;
        this._aborting.add(sessionId);
        this._killSessionProcesses(session);
        for (const child of this._getActiveChildren(sessionId))
            this.killSessionTree(child.session_id);
    }
    async abort(sessionId, event = "abort") {
        const session = this._storage.read(sessionId);
        if (!session)
            throw new Error(`Session "${sessionId}" not found`);
        // Already ended: no second ledger line, no outcome rewrite, no kill of stale pids.
        if (session.stack.length === 0) {
            this._aborting.delete(sessionId);
            return;
        }
        this._aborting.add(sessionId);
        this._killSessionProcesses(session);
        const now = new Date().toISOString();
        const updated = {
            ...session,
            stack: [],
            active_frame: -1,
            updated_at: now,
            history: [...session.history, { frame: session.active_frame, event, at: now }],
            outcome: "abandoned",
            running_exec: undefined,
            pending_action: undefined,
            codex_retry_requested: undefined,
        };
        await this._storage.write(sessionId, updated);
        await this._detached.settle(sessionId);
        await this._endHuman(session, event);
        await this._finalize(updated);
        await this._cascadeAbandonChildren(sessionId);
        this._pruneTerminal();
        // If this was a child session, try to unblock the parent's pending completion
        if (session.parent_session_id)
            await this.retryPendingPop(session.parent_session_id);
    }
    /**
     * Set the priority level of a session and of its active descendants (a
     * child started later inherits it), then re-rank their waiting pool
     * entries at once; running leases are not touched. Runs outside the
     * session's queue: an exec of it may be waiting for the very lease this
     * re-ranks — the action chain keeps the level it finds after the exec,
     * and each session is changed under its file lock, so a session that ended
     * meanwhile stays ended.
     */
    async setPriority(sessionId, level) {
        PriorityLevelSchema.parse(level);
        const session = this._storage.read(sessionId);
        if (!session)
            throw new Error(`Session "${sessionId}" not found`);
        if (session.stack.length === 0)
            throw new Error(`Session "${sessionId}" has ended (${session.outcome ?? "completed"})`);
        const tree = [session];
        for (let i = 0; i < tree.length; i++)
            tree.push(...this._getActiveChildren(tree[i].session_id));
        const ids = [];
        for (const { session_id: id } of tree) {
            const set = await this._storage.update(id, cur => cur && cur.stack.length > 0 ? { ...cur, priority: level } : null);
            if (set)
                ids.push(id);
        }
        const moved = await this._executor.pool.reprioritize(new Set(ids), level);
        return { sessions: ids, moved };
    }
    /** A capped frame remains inspectable without attempting automatic action recovery. */
    atTransitionCap(sessionId) {
        const session = this._storage.read(sessionId);
        if (!session || session.stack.length === 0)
            return false;
        const frame = session.stack[session.active_frame];
        const wf = this._getWorkflow(sessionId, frame.workflow);
        return frame.total_transitions >= (wf.max_transitions ?? DEFAULT_MAX_TRANSITIONS);
    }
    getStatus(sessionId) {
        const session = this._storage.read(sessionId);
        if (!session)
            throw new Error(`Session "${sessionId}" not found`);
        return this._buildStatus(session, []);
    }
    /**
     * Whether `session` is STALE at `now` (`stale.ts`), its state resolved as `status` resolves it — a
     * workflow no longer loadable counts as a prompt state — and never while its queue line is `awaiting`:
     * no slot is held and nobody is due to act. `parents`: `activeParents` of the sessions.
     */
    staleness(session, parents, now = Date.now()) {
        if (session.stack.length === 0)
            return undefined;
        const frame = session.stack[session.active_frame];
        let state;
        try {
            state = this._resolveState(session, frame.workflow, frame.current_state);
        }
        catch {
            state = undefined;
        }
        const alive = ownerAlive(session.context);
        // the ended children and the queue are read only for a session its own clock would mark
        if (!staleness(session, state, parents, now, alive))
            return undefined;
        const ended = childEndedAt(this._storage.readWhere(h => h.parent === session.session_id), session.session_id);
        const st = staleness(session, state, parents, now, alive, ended);
        return st && !this._lineAwaiting(session) ? st : undefined;
    }
    /**
     * One `STALE:` line per STALE session of `sessionId`'s active sub-tree, parents first — the
     * session itself too unless `descendantsOnly`.
     */
    staleLines(sessionId, descendantsOnly = false, now = Date.now()) {
        const tree = activeSubtree(this._storage, sessionId)
            .slice(descendantsOnly ? 1 : 0)
            .map(id => this._storage.read(id))
            .filter((s) => !!s && s.stack.length > 0);
        const parents = activeParents(tree);
        const lines = [];
        const limit = this._staleTaskLimit(sessionId);
        const handed = this._storage.read(sessionId)?.context.codex_waits_handed;
        const acknowledged = new Set(typeof handed === "string" ? handed.split(/\s+/) : []);
        for (const s of tree) {
            const frame = s.stack[s.active_frame];
            const codexWait = codexWaitLine(frame.current_state, s.context);
            if (codexWait) {
                const { task, codex_retry_at: retryAt } = s.context;
                const notice = `${s.session_id}-${s.active_frame}-${frame.state_visits.codex_wait ?? 0}`;
                if (descendantsOnly &&
                    !s.suspended_at &&
                    !s.codex_retry_requested &&
                    typeof task === "string" &&
                    typeof retryAt === "string" &&
                    Date.parse(retryAt) - now > 3600000 &&
                    !acknowledged.has(notice))
                    lines.push(`CODEX-WAIT task=${task} session=${s.session_id} notice=${notice}: ${codexWait}`);
                continue;
            }
            const hold = descendantsOnly ? this._holdVerdict(s, now) : undefined;
            if (hold?.kind === "silent")
                continue;
            const st = this.staleness(s, parents, now);
            const of = s.parent_session_id ? `, child of ${s.parent_session_id}` : "";
            const agent = s.agent_id ? `, agent ${s.agent_id}` : "";
            const watch = descendantsOnly ? this._agentWatch(s, now) : undefined;
            const watched = watch?.open === true;
            const gone = this._answeredDriverGone(s, st, now);
            const activity = st && !watched ? workerActivity(s) : { linked: false, at: undefined };
            const answered = liveHumanWait(s)?.answer;
            const handedBack = st !== undefined && !watched && this._workersHandedBack(s);
            // a worker heard within the state's own silence limit is as good as the session heard, until it handed back
            // or for what it did before the owner answered: neither says anything of the driver
            const active = st !== undefined &&
                gone === undefined &&
                !handedBack &&
                activity.at !== undefined &&
                (answered === undefined || activity.at > Date.parse(answered.at)) &&
                now - activity.at < Math.max(limit * 60, st.after_s) * 1000;
            const wait = gone !== undefined
                ? gone
                : !st
                    ? ""
                    : watch?.open
                        ? `driver idle ${formatSeconds(st.idle_s)}; the agent watch decides here (ping after ${formatSeconds(watch.limits.ping)} of an agent's silence, the parent ${formatSeconds(watch.limits.parent)} after it): wait${ackedNote(s, now)}`
                        : active
                            ? `driver idle ${formatSeconds(st.idle_s)}, worker active ${formatSeconds(Math.max(0, (now - activity.at) / 1000))} ago: wait`
                            : staleNote(st) + driverWaitNote(s, st, now, handedBack) + ackedNote(s, now);
            if (wait !== "")
                lines.push(`STALE: session ${s.session_id} (${where(s)}${of}${agent}) — ${wait}`);
            for (const n of watch?.notices ?? [])
                lines.push(n.line);
            if (hold)
                lines.push(hold.line);
            else if (st &&
                descendantsOnly &&
                typeof s.context.task === "string" &&
                st.idle_s >= limit * 60 &&
                !active &&
                !watched) {
                const state = s.stack[s.active_frame].current_state;
                lines.push(`NEEDS-PARENT task=${s.context.task} session=${s.session_id} reason=stale ${formatSeconds(st.idle_s)}, no engine call since ${st.since}${activity.linked ? `, worker last active ${activity.at === undefined ? "unknown" : new Date(activity.at).toISOString()}` : ""} state=${state} agent=${s.agent_id ?? "none"} see=state collect`);
            }
        }
        return lines;
    }
    /**
     * The silent-agent watch of task session `s` of a campaign whose dispatcher stands at `collect` (or
     * `dispatch`): the agents linked at its step, their silence and their last lines. Undefined without a
     * ping limit (queue header or state), without such an agent, or while the session waits for someone
     * else (a parent's answer or hold, a human). Reads only; `_advanceAgentWatch` writes.
     * `files` = when the task's folders are read: by default only where a transcript alone says silent.
     */
    _agentWatch(s, now, filesAfter) {
        const task = s.context.task;
        const step = currentStep(s);
        if (typeof task !== "string" || !step || s.suspended_at || !s.parent_session_id)
            return undefined;
        const boss = this._storage.read(s.parent_session_id);
        if (!boss?.stack.length || typeof boss.context.task_workflow !== "string")
            return undefined;
        const at = boss.stack[boss.active_frame].current_state;
        if (at !== "collect" && at !== "dispatch")
            return undefined;
        let state;
        try {
            state = this._resolveState(s, step.workflow, step.state);
        }
        catch {
            state = undefined;
        }
        const file = boss.context.queue_file ?? s.context.queue_file;
        let header = {};
        try {
            if (typeof file === "string")
                header = agentWatchAfter(readQueue(file));
        }
        catch {
            header = {}; // a bad value refuses the pick; here it is no limit
        }
        const limits = watchLimits(state, {
            ping: header.ping && header.ping * 60,
            parent: header.parent && header.parent * 60,
        });
        if (!limits)
            return undefined;
        const waitsForAnswer = s.human_wait !== undefined && !s.human_wait.answer;
        if (state?.human !== undefined || waitsForAnswer || this._lineAwaiting(s))
            return undefined;
        if (openAsk(s) || (step.state === HOLD_STATE && holdOf(s.context)))
            return undefined;
        const children = this._storage.readWhere(h => h.parent === s.session_id);
        const agents = watchedAgents(s, children);
        if (!agents.length)
            return undefined;
        const driver = this._taskDriverId(s.parent_session_id, s.session_id);
        const entered = [...s.history]
            .reverse()
            .find(h => h.frame === s.active_frame && h.from !== undefined && h.to === step.state);
        const visitStart = Date.parse(entered?.at ?? s.started_at);
        const delivered = liveDelivery(s)?.agent;
        let files;
        let holds;
        const clock = this._storage.readWatchClock();
        const asleep = (from) => asleepSince(clock, from, now);
        const signs = [];
        let open = false;
        const notices = [];
        const due = [];
        for (const a of agents) {
            const turn = this._agentTurn(a.agent, s.claude_session_id);
            // a turn that ended before this visit is an earlier round's answer
            const ended = turn?.ended && turn.ended.at >= visitStart ? turn.ended : undefined;
            const record = s.agent_watch?.[a.agent];
            let sign = Math.max(turn?.stepAt ?? 0, a.linkedAt, record?.busy ?? 0);
            // the task's folders are walked only where the transcript alone says silent
            if (!ended && now - sign >= (filesAfter ?? limits.ping * 1000)) {
                files ??= { at: latestTaskWrite(s) };
                sign = Math.max(sign, files.at ?? 0);
            }
            // one long call that waits for the pool or runs under its lease is work, not silence
            const busy = turn?.open !== undefined &&
                now - sign >= WATCHDOG_PASS_MS &&
                (holds ??= this._poolEntries(s, true).length > 0);
            if (busy)
                sign = now;
            const facts = {
                sign,
                ...(ended ? { ended: ended.at } : {}),
                taken: ended !== undefined && writtenSince(s, ended.at),
                delivered: delivered === a.agent,
            };
            const verdict = judgeAgent(facts, record, limits, AGENT_LINE_GRACE_MS, now, asleep);
            if (verdict === "done")
                continue;
            if (!ended || now - ended.at - asleep(ended.at) < AGENT_LINE_GRACE_MS + limits.parent * 1000)
                open = true;
            if (!ended) {
                const silentMs = Math.max(0, now - sign - asleep(sign));
                const past = verdict === "pinged" || verdict === "stalled" || verdict === "ping-due";
                signs.push({ silentMs, past });
            }
            if (busy)
                due.push({ agent: a.agent, record: { busy: now } });
            const notice = (kind, at) => watchNotice({
                kind,
                task,
                session: s.session_id,
                driver,
                agent: a.agent,
                role: a.role,
                state: step.state,
                at,
                sign: kind === "stalled" ? record.ping.sign : sign,
                now,
                asleep,
                ...(turn ? { turn } : {}),
                ...(ended ? { text: ended.text } : {}),
            });
            if (verdict === "ping-due")
                due.push({ agent: a.agent, record: { ping: { sign, at: new Date(now).toISOString() } } });
            else if (verdict === "line-due")
                due.push({ agent: a.agent, record: { line: { at: ended.at } } });
            else if (verdict === "pinged")
                notices.push(notice("ping", record.ping.at));
            else if (verdict === "stalled")
                notices.push(notice("stalled", record.ping.at));
            else if (verdict === "line")
                notices.push(notice("line", new Date(ended.at).toISOString()));
        }
        return { driver, limits, open, notices, due, signs };
    }
    /**
     * Per task of queue file `queueFile`, the silence of its agents as the plan pane shows it: the longest
     * one past the ping limit, else the freshest. A task the watch does not decide about is left out.
     */
    agentSigns(queueFile, now = Date.now()) {
        const out = {};
        for (const s of this._storage.readWhere(h => h.live && h.parent !== undefined)) {
            const task = s.context.task;
            if (typeof task !== "string" || !s.stack.length || !s.parent_session_id)
                continue;
            const boss = this._storage.read(s.parent_session_id);
            if ((boss?.context.queue_file ?? s.context.queue_file) !== queueFile)
                continue;
            const signs = this._agentWatch(s, now, WATCHDOG_PASS_MS)?.signs ?? [];
            const past = signs.filter(x => x.past).sort((a, b) => b.silentMs - a.silentMs);
            const best = past[0] ?? [...signs].sort((a, b) => a.silentMs - b.silentMs)[0];
            if (best)
                out[task] = best;
        }
        return out;
    }
    /**
     * The live pool waiters and leases of `session`'s sub-tree: by session id, or by a directory it owns
     * (where an agent's own `wf-run` leaves no id). `execs` includes the engine's own exec leases.
     */
    _poolEntries(session, execs) {
        const tree = activeSubtree(this._storage, session.session_id)
            .map(id => this._storage.read(id))
            .filter((s) => !!s);
        const dirs = new Set();
        for (const s of tree) {
            const wt = s.context.wt;
            if (typeof wt === "string" && path.isAbsolute(wt))
                dirs.add(wt);
            const cwd = s.context.cwd;
            if (s.session_id !== session.session_id &&
                typeof cwd === "string" &&
                path.isAbsolute(cwd) &&
                cwd !== s.context.project_root)
                dirs.add(cwd);
        }
        try {
            return this._executor.pool.heldBy({
                sessions: new Set(tree.map(s => s.session_id)),
                dirs: [...dirs],
                execs,
            });
        }
        catch {
            return []; // an unreadable pool names no waiter
        }
    }
    _agentTurn(agent, conversation) {
        const file = transcriptOf(agent, conversation ? [conversation] : [], projectsDir());
        return file === undefined ? undefined : readAgentTurn(file, this._turns);
    }
    /** The watch of every task session below dispatching session `dispatcherId`. */
    _watchViews(dispatcherId, now) {
        return activeSubtree(this._storage, dispatcherId)
            .slice(1)
            .flatMap(id => {
            const s = this._storage.read(id);
            const view = s && s.stack.length > 0 ? this._agentWatch(s, now) : undefined;
            return view ? [{ id, view }] : [];
        });
    }
    /**
     * Records the pings and lost lines that came due below `dispatcherId`, each once, whatever server's
     * watchdog gets there first. True when one of them is for a driver agent, so its dispatcher is owed a wake.
     */
    async _advanceAgentWatch(dispatcherId, now) {
        let wake = false;
        for (const { id, view } of this._watchViews(dispatcherId, now))
            for (const { agent, record } of view.due) {
                let wrote = false;
                await this._storage.update(id, cur => {
                    wrote = false;
                    if (!cur?.stack.length)
                        return null;
                    const prior = cur.agent_watch?.[agent];
                    if (record.ping && prior?.ping && prior.ping.sign >= record.ping.sign)
                        return null;
                    if (record.line && prior?.line?.at === record.line.at)
                        return null;
                    wrote = true;
                    // no `updated_at`, no history line: the watch is no move of the session
                    return {
                        ...cur,
                        agent_watch: { ...cur.agent_watch, [agent]: { ...prior, ...record } },
                    };
                });
                if (wrote && !record.busy && isAgentId(view.driver))
                    wake = true;
            }
        return wake;
    }
    /**
     * What the parent's hold on task session `s` means at `now`: undefined without a hold, outside `blocked`, or
     * once its met condition was handed. Pure but for the command a held `until_cmd` runs (its answer kept 5 s).
     */
    _holdVerdict(s, now) {
        const hold = holdOf(s.context);
        const task = s.context.task;
        if (!hold || typeof task !== "string" || s.stack.length === 0)
            return undefined;
        if (s.stack[s.active_frame]?.current_state !== HOLD_STATE)
            return undefined;
        const handed = hold.met_handed !== undefined || this._holdHanded.has(`${s.session_id}|${hold.since}`);
        return holdVerdict(hold, task, s.session_id, this._holdMet(s, hold, now), handed, now);
    }
    /** Whether the hold's condition holds now; any read or run failure is not met. */
    _holdMet(s, hold, now) {
        const key = `${s.session_id}|${hold.since}`;
        const seen = this._holdChecked.get(key);
        if (seen && Math.abs(now - seen.at) < 5000)
            return seen.met;
        let met = false;
        try {
            // the task session's own `queue_file`, else its dispatcher's
            const file = s.context.queue_file ??
                (s.parent_session_id
                    ? this._storage.read(s.parent_session_id)?.context.queue_file
                    : undefined);
            const queue = typeof file === "string" ? readQueue(file) : undefined;
            if (hold.kind === "until_done") {
                const line = queue?.lines.find(l => l.id === hold.value);
                met = (line ? line.status : queue?.archived.get(hold.value)) === "done";
            }
            else {
                const own = queue?.lines.find(l => l.id === s.context.task);
                const cwd = (queue && own ? resolveRepo(queue, own) : null) ??
                    (typeof s.context.project_root === "string" ? s.context.project_root : process.cwd());
                met =
                    spawnSync(shellCommand(process.env, undefined, cwd), ["-c", hold.value], {
                        cwd,
                        timeout: HOLD_CMD_TIMEOUT_MS,
                        stdio: "ignore",
                    }).status === 0;
            }
        }
        catch {
            met = false;
        }
        this._holdChecked.set(key, { at: now, met });
        return met;
    }
    /**
     * Count the condition-met lines of `sessionId`'s held tasks that stand in `text` as handed: `text` is the reply a
     * caller is about to receive, so a prompt rendered and thrown away (a `status` with a `key`, the read before a
     * `transition`) hands nothing, and the next reply that carries the line is the one that does.
     */
    markHoldsHanded(sessionId, text, now = Date.now()) {
        for (const id of activeSubtree(this._storage, sessionId).slice(1)) {
            const s = this._storage.read(id);
            const v = s ? this._holdVerdict(s, now) : undefined;
            if (s && v?.kind === "met" && text.includes(v.line)) {
                this._handHold(s);
                // the line is handed to the dispatcher's reply only: the engine records it for main, so it is never lost there
                const rec = this._holdHandback(s, v, now, this._taskDriverId(sessionId, id));
                if (rec)
                    void this.recordHandback(sessionId, rec).catch(() => undefined);
            }
        }
    }
    /** Record that the condition-met line of `s`'s hold is handed: in memory at once, on the session after. */
    _handHold(s) {
        const hold = holdOf(s.context);
        if (!hold)
            return;
        this._holdHanded.add(`${s.session_id}|${hold.since}`);
        void this._storage
            .update(s.session_id, cur => {
            const h = cur && holdOf(cur.context);
            return cur && h && h.since === hold.since
                ? {
                    ...cur,
                    context: {
                        ...cur.context,
                        [HOLD_KEY]: { ...h, met_handed: new Date().toISOString() },
                    },
                }
                : null;
        })
            .catch(() => undefined);
    }
    /**
     * `session` with the hold a `parent_answer` records: the answer `hold ...` stores its condition as `parent_hold`
     * (refused without one, or outside `blocked`); any other answer ends a hold. The empty clear after a relay leaves it.
     */
    _withHold(session, key, value) {
        if (key !== "parent_answer" || typeof value !== "string" || value.trim() === "")
            return session;
        if (!isHoldAnswer(value)) {
            if (session.context[HOLD_KEY] === undefined)
                return session;
            const context = { ...session.context };
            delete context[HOLD_KEY];
            return { ...session, context };
        }
        const state = session.stack[session.active_frame]?.current_state;
        if (typeof session.context.task !== "string" || state !== HOLD_STATE)
            throw new Error(`hold refused: a hold applies to a task session standing at "${HOLD_STATE}" (this one stands at "${state ?? "none"}")`);
        const parsed = parseHold(value, new Date());
        if ("error" in parsed)
            throw new Error(parsed.error);
        return { ...session, context: { ...session.context, [HOLD_KEY]: parsed.hold } };
    }
    /**
     * A task session of a dispatcher's `tasks` key that ended completed has nothing left to route, so its entry leaves the
     * key at its end: the dispatcher never waits on the parent for a slot an ended session holds. The freed slot is
     * filled by the engine itself: a dispatcher standing at `collect` takes `slot_free` here (the pick), because the
     * driver's last line may be a hand-up that moves nothing (a research close's NEEDS-PARENT) and the slot must not
     * idle until main sends `refill`. It stays at `collect` while a task holds an unrelayed parent answer (the move is
     * refused then); the dispatcher's own `slot_free` follows as before. A failed or abandoned end keeps its entry.
     */
    async _dropEndedTask(ended, report) {
        const parentId = ended.parent_session_id;
        if (!parentId)
            return false;
        const entry = new RegExp(`(?:^|\\s)[^\\s=]+=${ended.session_id}(?:\\s+driver=\\S+)?(?=\\s|$)`);
        let dropped = false;
        let recorded = false;
        // Serialize the report with the dispatcher’s LESSONS acknowledgement and other tool writes.
        const updateParent = () => this._storage.update(parentId, cur => {
            if (!cur?.stack.length)
                return null;
            let next = cur;
            const tasks = cur.context.tasks;
            if (typeof tasks === "string" && entry.test(tasks)) {
                try {
                    next = this._withKey(cur, "tasks", tasks.replace(entry, "").trim(), "engine");
                    dropped = true;
                }
                catch {
                    // Another entry's driver is refused. Keep it for the dispatcher to resolve.
                }
            }
            if (report && cur.context[REPLACED_KEY] && dispatcherHandoffOf(cur)?.agent_id) {
                const pending = cur.context[LANDED_REPORTS_KEY];
                const reports = typeof pending === "string" && pending ? pending.split("\n") : [];
                if (!reports.includes(report))
                    next = this._withKey(next, LANDED_REPORTS_KEY, [...reports, report].join("\n"), "engine");
                const state = cur.stack[cur.active_frame].current_state;
                if ((state === "collect" || state === "dispatch") && !cur.context[WAKE_OWED_KEY])
                    next = this._withKey(next, WAKE_OWED_KEY, `landed:${ended.session_id}`, "engine");
                recorded = true;
            }
            return next === cur ? null : next;
        });
        if (report)
            await this.serializeSession(parentId, updateParent);
        else
            await updateParent();
        if (dropped)
            await this._pickFreedSlot(parentId);
        return recorded;
    }
    /**
     * The engine's `slot_free` for a dispatcher parked at `collect` (see `_dropEndedTask`). A dispatcher elsewhere, or one
     * holding an unrelayed parent answer, cannot take it now: the slot is recorded as owed (`slot_owed`) and
     * `settleOwedSlot` runs the pick when the dispatcher next stands at `collect` with no answer held.
     */
    async _pickFreedSlot(dispatcherId) {
        const d = this._storage.read(dispatcherId);
        if (!d || d.stack.length === 0 || d.pending_pop)
            return;
        await this._storage.update(dispatcherId, cur => cur && cur.stack.length > 0 ? this._withKey(cur, SLOT_OWED_KEY, "1", "engine") : null);
        await this.settleOwedSlot(dispatcherId);
    }
    /**
     * A queue write that makes a line admissible fills the free slot by itself: for each dispatcher agent's session that
     * holds the queue, one standing at `collect` with a free slot takes the pick now (`slot_free` or `refill: pick`);
     * one at `dispatch` or a running `pick` owes it until it next stands
     * at `collect`; an unrouted `pick` is recovered even when no line is admissible. New picks still require admission.
     * At `report` and `paused`, take the workflow's `refill: pick` / `retry: pick` for a linked dispatcher when work
     * is admissible; at `cross_check` owe the pick until `report` (a window raise, or any write that is not a header's).
     * For an agentless session at `report`, `collect`, `dispatch` or `paused`, record the owner's wake instead.
     * Header writes keep the existing agent nudges at `collect` and `dispatch`.
     * The picker locks the queue and skips lines already running.
     */
    async pickOnQueueWrite(file, reportOnly = false, notifyMain = true, windowWakeId, paneWindowWake = false) {
        let admitNow;
        // a pick that fills only the cloud window starts nothing here: the engine takes it for a header write too, silently
        let cloudOnly;
        try {
            const plan = planPick(readQueue(file));
            admitNow = plan.admitted.length;
            cloudOnly = admitsCloudOnly(plan);
        }
        catch {
            return [];
        }
        const out = [];
        for (const d of dispatcherSessionsOf(this._storage.readAll(), file, true)) {
            if (d.pending_pop)
                continue;
            const id = d.session_id;
            const frame = d.stack[d.active_frame];
            const at = frame.current_state;
            const agent = dispatcherHandoffOf(d)?.agent_id;
            // a queue write can end a line that owes a step or strand a waiting one: main hears of it from the engine
            await this.recordDueHandbacks(id).catch(() => 0);
            if (d.suspended_at) {
                if (!reportOnly && agent && admitNow > 0)
                    out.push({
                        session: id,
                        agent,
                        kind: "unavailable",
                        state: at,
                        message: "automatic refill cannot run while the dispatcher is suspended.",
                    });
                continue;
            }
            if (notifyMain && !agent && admitNow > 0 && MAIN_WAKE_STATES.has(at)) {
                const outcome = await this.serializeSession(id, () => this._oweMainWake(id, file));
                if (outcome)
                    out.push(outcome);
                continue;
            }
            const idleRoute = IDLE_PICK_ROUTES.get(at);
            if (idleRoute !== undefined && agent) {
                const outcome = await this.serializeSession(id, () => this._refillIdleDispatcher(id, file));
                if (outcome)
                    out.push(outcome);
                else if (!reportOnly && admitNow > 0) {
                    const current = this._storage.read(id);
                    if (current?.stack[current.active_frame]?.current_state === at)
                        out.push({
                            session: id,
                            agent,
                            kind: "unavailable",
                            state: at,
                            message: `automatic refill requires a \`${idleRoute}: pick\` route at ${at}.`,
                        });
                }
                continue;
            }
            if (at === "cross_check" && admitNow > 0 && (notifyMain || !reportOnly)) {
                const outcome = await this.serializeSession(id, () => this._oweReviewRefill(id, file));
                if (outcome) {
                    out.push(outcome);
                    continue;
                }
            }
            // A pane window wake at `collect` is the module's own pick (below); only a session with no pick route there
            // still owes its agent the `window-refill` wake.
            const modulePick = paneWindowWake && at === "collect" && Boolean(windowWakeId) && admitNow > 0
                ? this._collectPickRoute(d, "refill")
                : undefined;
            if (agent &&
                (at === "dispatch" || (paneWindowWake && at === "collect" && !modulePick)) &&
                windowWakeId &&
                admitNow > 0) {
                const marked = await this._storage.update(id, current => {
                    if (!current ||
                        !dispatcherSessionsOf([current], file).length ||
                        current.pending_pop ||
                        dispatcherHandoffOf(current)?.agent_id !== agent ||
                        current.stack[current.active_frame].current_state !== at)
                        return null;
                    const markSlot = at === "dispatch" && current.context[SLOT_OWED_KEY] !== "1";
                    const wakeId = at === "collect" ? `window-refill:${windowWakeId}` : `window:${windowWakeId}`;
                    const owedWake = current.context[WAKE_OWED_KEY];
                    const owesWake = at === "collect" ? owedWake === wakeId : Boolean(owedWake);
                    if (!markSlot && owesWake)
                        return null;
                    const next = markSlot ? this._withKey(current, SLOT_OWED_KEY, "1", "engine") : current;
                    return owesWake ? next : this._withKey(next, WAKE_OWED_KEY, wakeId, "engine");
                });
                if (marked || d.context[WAKE_OWED_KEY])
                    out.push({ session: id, agent, kind: "owed", state: at });
                continue;
            }
            if (!agent)
                continue;
            if (at !== "collect" && at !== "dispatch" && at !== "pick") {
                if (!reportOnly && admitNow > 0)
                    out.push({
                        session: id,
                        agent,
                        kind: "unavailable",
                        state: at,
                        message: `automatic refill cannot run at ${at}.`,
                    });
                continue;
            }
            const recover = at === "pick" && this.hasOrphanedExec(id);
            if (reportOnly &&
                !cloudOnly &&
                !(windowWakeId && ((recover && d.wake_on_dispatch) || modulePick)))
                continue;
            if (admitNow === 0 && !cloudOnly && !recover)
                continue;
            if (at === "collect" && !this._collectPickRoute(d)) {
                out.push({
                    session: id,
                    agent,
                    kind: "unavailable",
                    state: at,
                    message: "automatic refill requires a `slot_free` or `refill: pick` route at collect.",
                });
                continue;
            }
            if (admitNow > 0 || cloudOnly)
                await this._storage.update(id, cur => {
                    if (!cur?.stack.length ||
                        cur.suspended_at ||
                        cur.pending_pop ||
                        !dispatcherHandoffOf(cur)?.agent_id)
                        return null;
                    const owed = this._withKey(cur, SLOT_OWED_KEY, "1", "engine");
                    return !cloudOnly &&
                        cur.stack[cur.active_frame].current_state === "dispatch" &&
                        !cur.context[WAKE_OWED_KEY]
                        ? this._withKey(owed, WAKE_OWED_KEY, randomBytes(12).toString("hex"), "engine")
                        : owed;
                });
            let moved;
            if (at === "collect")
                moved = await this.settleOwedSlot(id, modulePick ? "refill" : undefined);
            else if (recover) {
                moved = await this.adoptOrphanedExec(id, true);
                if (moved)
                    moved = (await this.settleOwedSlot(id)) ?? moved;
            }
            const now = this._storage.read(id);
            const state = now?.stack[now.active_frame]?.current_state ?? at;
            const cloudFailed = cloudOnly && moved && state === "pick_failed";
            if (admitNow === 0 && !cloudFailed && (!moved || state !== "dispatch"))
                continue;
            out.push(moved && state === "pick_failed"
                ? {
                    session: id,
                    agent,
                    kind: "failed",
                    state,
                    retry: Boolean(moved.availableTransitions.retry),
                }
                : { session: id, agent, kind: moved && state === "dispatch" ? "picked" : "owed", state });
        }
        return out;
    }
    async _oweMainWake(id, file) {
        let outcome;
        await this._storage.update(id, current => {
            if (!current || current.pending_pop || !dispatcherSessionsOf([current], file).length)
                return null;
            const frame = current.stack[current.active_frame];
            const at = frame.current_state;
            if (!MAIN_WAKE_STATES.has(at))
                return null;
            if (dispatcherHandoffOf(current)?.agent_id)
                return null;
            if (planPick(readQueue(file)).admitted.length === 0)
                return null;
            const definition = this._workflowsAt(Engine._cwdOf(current)).get(frame.workflow);
            const routes = definition && this._resolveState(current, frame.workflow, at)?.transitions;
            const wanted = at === "paused" ? "retry" : "refill";
            const route = routes?.[wanted] || !definition
                ? wanted
                : at !== "paused" && routes?.slot_free
                    ? "slot_free"
                    : undefined;
            const call = this._activeDispatcher(current)?.call;
            const transition = route && `transition({ session_id: "${id}", transition: "${route}" })`;
            const drive = at === "dispatch"
                ? `Run status({ session_id: "${id}" }) and follow its dispatch prompt.`
                : transition
                    ? `Run ${transition} and follow the dispatch prompt.`
                    : `Run status({ session_id: "${id}" }) and use the workflow's route to pick and dispatch.`;
            const spawn = `spawn and link the dispatcher using this DRIVER block:\n${call}`;
            const action = !call
                ? drive
                : at !== "dispatch" && transition
                    ? `Run ${transition}, then ${spawn}`
                    : `Now ${spawn}`;
            const notice = `The queue can admit work. Dispatcher session ${id} is at ${at}.`;
            const handoff = at !== "dispatch" && transition
                ? `Run ${transition}, then use the dispatcher DRIVER handoff.`
                : `Run status({ session_id: "${id}" }) for the dispatcher DRIVER handoff.`;
            // The pane reads the full prompt from the session. The write reply also feeds the
            // pane's agent-nudge parser, so keep the DRIVER block out of that reply.
            outcome = {
                session: id,
                agent: undefined,
                kind: "main",
                state: at,
                message: `${notice} ${call ? handoff : drive}`,
            };
            if (current.context[MAIN_WAKE_OWED_KEY])
                return null;
            return {
                ...current,
                context: {
                    ...current.context,
                    [MAIN_WAKE_OWED_KEY]: {
                        id: randomBytes(12).toString("hex"),
                        message: `${notice} ${action}`,
                    },
                },
            };
        });
        return outcome;
    }
    /**
     * Owes the pick of a dispatcher at `cross_check` (`_settleReviewRefill`); undefined when its `report` declares no
     * `refill: pick` to take later.
     */
    async _oweReviewRefill(id, file) {
        let outcome;
        await this._storage.update(id, current => {
            outcome = undefined;
            if (!current || current.pending_pop || !dispatcherSessionsOf([current], file).length)
                return null;
            const { current_state: at, workflow } = current.stack[current.active_frame];
            if (at !== "cross_check")
                return null;
            if (this._resolveState(current, workflow, "report")?.transitions?.refill !== "pick")
                return null;
            outcome = {
                session: id,
                agent: dispatcherHandoffOf(current)?.agent_id,
                kind: "owed",
                state: at,
                message: "the pick is owed: the review goes on, and the engine takes `refill` when the session reaches report (`refill` is open now too).",
            };
            return current.context[REFILL_OWED_KEY] === "1"
                ? null
                : this._withKey(current, REFILL_OWED_KEY, "1", "engine");
        });
        return outcome;
    }
    /** The pick of a linked dispatcher standing at a state of `IDLE_PICK_ROUTES`, taken by the engine. */
    async _refillIdleDispatcher(id, file) {
        let move;
        let agent;
        let from = "";
        // Publish the move and its pending action together. Other servers can neither claim the same
        // report nor see a markerless pick and recover it while this server is about to start it.
        const claimed = await this._storage.update(id, current => {
            if (!current || current.pending_pop)
                return null;
            const [dispatcher] = dispatcherSessionsOf([current], file);
            if (!dispatcher)
                return null;
            agent = dispatcherHandoffOf(dispatcher)?.agent_id;
            if (!agent)
                return null;
            const route = this._idlePickRoute(dispatcher, file);
            if (!route)
                return null;
            from = dispatcher.stack[dispatcher.active_frame].current_state;
            move = this._prepareTransition(dispatcher, route, "engine", [], true);
            return this._claimAutomaticPick(move);
        });
        if (!claimed || !move)
            return;
        const result = await this._finishTransition({ ...move, updated: claimed });
        // an undelivered "that state is yours" is moot once the engine has moved the session on
        await retireHandbacks(this._storage, id, h => h.id.startsWith(`HANDOVER:${id}:${from}:`));
        const state = result.currentStateName;
        if (state === "dispatch")
            return { session: id, agent, kind: "picked", state };
        if (state === "pick_failed")
            return {
                session: id,
                agent,
                kind: "failed",
                state,
                retry: Boolean(result.availableTransitions.retry),
            };
    }
    /** Publish the action claim with the move, before another server can recover the pick. */
    _claimAutomaticPick(move) {
        const { updated, targetState } = move;
        if (!this._isActionState(targetState) || targetState?.terminal)
            return updated;
        const frame = updated.active_frame;
        return {
            ...updated,
            pending_action: {
                frame,
                state: updated.stack[frame].current_state,
                at: updated.updated_at,
                server: thisServer(),
            },
        };
    }
    /**
     * Check idle dispatchers once a minute for stale tasks, held conditions or deadlines, and long Codex waits.
     * Owe a wake to the linked dispatcher, or to main for an agentless dispatcher, once per episode.
     */
    async watchdogPass(now = Date.now()) {
        const woken = [];
        this._stampWatchClock(now);
        // a `detach:` job whose own server is gone: its result is written by this one
        await this._detached.recover(this._storage.readWhere(h => h.detached)).catch(() => undefined);
        // every hand-back that has come due is recorded for main, whatever state the dispatching session stands at
        const pinging = new Set();
        for (const d of this._storage.readWhere(h => h.live))
            if (d.stack.length > 0 && !d.suspended_at && typeof d.context.task_workflow === "string") {
                if (d.stack[d.active_frame].current_state === "collect" &&
                    (await this._advanceAgentWatch(d.session_id, now).catch(() => false)))
                    pinging.add(d.session_id);
                await this.recordDueHandbacks(d.session_id, true, now).catch(() => 0);
            }
        for (const d of this._storage.readWhere(h => h.live)) {
            if (d.stack.length === 0 ||
                d.suspended_at !== undefined ||
                d.parent_session_id !== undefined ||
                d.pending_pop ||
                d.stack[d.active_frame].current_state !== "collect")
                continue;
            const episodes = this.staleLines(d.session_id, true, now).flatMap(line => {
                const wait = /^CODEX-WAIT task=\S+ session=\S+ notice=([^:]+): /.exec(line);
                if (wait)
                    return [`${d.session_id}|codex|${wait[1]}`];
                // a refused wake woke the dispatcher when the host refused it; a silent driver is found only here
                const gone = /^STALE: session (\w+) .* — driver gone: .*\(answered ([^;]+); \S+ took no step/.exec(line);
                if (gone)
                    return [`${d.session_id}|${gone[1]}|gone|${gone[2]}`];
                const m = /^NEEDS-PARENT task=\S+ session=(\w+) reason=stale .*no engine call since (\S+) /.exec(line);
                return m ? [`${d.session_id}|${m[1]}|${m[2]}`] : [];
            });
            const fresh = episodes.filter(e => !this._staleWoken.has(e));
            const holds = activeSubtree(this._storage, d.session_id)
                .slice(1)
                .flatMap(id => {
                const task = this._storage.read(id);
                const hold = task && holdOf(task.context);
                const verdict = task && this._holdVerdict(task, now);
                return hold && verdict && verdict.kind !== "silent"
                    ? [`${id}|${hold.since}|${verdict.kind}`]
                    : [];
            })
                .filter(e => !this._holdWoken.has(e));
            if (fresh.length === 0 && holds.length === 0 && !pinging.has(d.session_id))
                continue;
            const agent = dispatcherHandoffOf(d)?.agent_id;
            const marked = await this._storage.update(d.session_id, cur => {
                if (!cur?.stack.length ||
                    cur.suspended_at ||
                    cur.pending_pop ||
                    cur.stack[cur.active_frame].current_state !== "collect")
                    return null;
                if (agent)
                    return this._withKey(cur, WAKE_OWED_KEY, new Date(now).toISOString(), "engine");
                if (cur.context[MAIN_WAKE_OWED_KEY])
                    return null;
                return {
                    ...cur,
                    context: {
                        ...cur.context,
                        [MAIN_WAKE_OWED_KEY]: {
                            id: randomBytes(12).toString("hex"),
                            message: `Task update. Run status({ session_id: "${d.session_id}" }) and follow its prompt.`,
                        },
                    },
                };
            });
            if (!marked)
                continue;
            for (const e of fresh)
                this._staleWoken.add(e);
            for (const e of holds)
                this._holdWoken.add(e);
            woken.push(d.session_id);
        }
        return woken;
    }
    /**
     * Records a hand-back for the main conversation on dispatching session `dispatcherId`: durable, under a stable id.
     * False when that id is recorded already (delivered or not) or the session is gone, so every source can call it freely.
     */
    async recordHandback(dispatcherId, rec) {
        if (dispatcherId === undefined)
            return false;
        let added = false;
        await this._storage.update(dispatcherId, cur => {
            added = false;
            if (!cur?.stack.length)
                return null;
            const context = withHandback(cur.context, rec);
            if (!context)
                return null;
            added = true;
            return { ...cur, context };
        });
        return added;
    }
    /** The agent driving task session `task` under dispatching session `dispatcherId`: its `tasks` entry, else the linked agent. */
    _taskDriverId(dispatcherId, task) {
        const entry = taskEntries(this._storage.read(dispatcherId)?.context.tasks).find(e => e.session === task);
        return entry?.driver ?? this._storage.read(task)?.agent_id ?? "none";
    }
    /**
     * Whether dispatching session `d` stands at a state its agent does not drive: the bundled ones main drives, and any
     * prompt state a project's heir added (neither terminal nor run by the engine, nor one of the agent's own).
     */
    _isHandoverState(d, workflow, state) {
        if (HANDOVER_STATES.has(state))
            return true;
        if (DISPATCHER_STATES.has(state))
            return false;
        let def;
        try {
            def = this._resolveState(d, workflow, state);
        }
        catch {
            return false;
        }
        return (def !== undefined &&
            def.terminal !== true &&
            (def.type ?? "prompt") === "prompt" &&
            // a skill gate (`skills:`) waits for someone to load the skill: main, when the agent is not the one
            (def.prompt !== undefined || def.skills !== undefined));
    }
    /**
     * A task session's `ask_parent` under a dispatching session, recorded as its own NEEDS-PARENT hand-back (task, driver,
     * the question): each ask is delivered once and no later ask repeats it. False when the parent is no dispatching
     * session, so the ask rides the single main wake of its parent instead.
     */
    async _askHandback(updated, before, question) {
        const parentId = dispatcherIdOf(this._storage, updated);
        const task = updated.context.task;
        const parent = parentId === undefined ? undefined : this._storage.read(parentId);
        if (parentId === undefined ||
            typeof task !== "string" ||
            parent?.parent_session_id !== undefined ||
            typeof parent?.context.task_workflow !== "string" ||
            parent.suspended_at)
            return false;
        const sid = updated.session_id;
        const ask = textId(question);
        // the same open question written again is no second ask
        const open = handbacksOf(this._storage.read(parentId)?.context ?? {}).some(h => h.session === sid && h.id.startsWith(`NEEDS-PARENT:${sid}:ask:${ask}:`));
        if (open && openAsk(before))
            return true;
        await this.recordHandback(parentId, {
            id: `NEEDS-PARENT:${sid}:ask:${ask}:${Date.now()}`,
            kind: "NEEDS-PARENT",
            task,
            session: sid,
            text: `NEEDS-PARENT task=${task} session=${sid} driver=${this._taskDriverId(parentId, sid)} question=${question}\n  Run status({ session_id: "${sid}" }) for the question and routes (key "routes"), and status({ session_id: "${parentId}" }) for other task updates.`,
        });
        return true;
    }
    /** The hand-back of a parent's hold on task `s`: its condition met, or past its deadline. */
    _holdHandback(s, verdict, now, driver) {
        const hold = holdOf(s.context);
        const task = s.context.task;
        if (!hold || verdict.kind === "silent" || typeof task !== "string")
            return undefined;
        const over = Math.floor((now - Date.parse(hold.since)) / 1000 / Math.max(hold.deadline_s, 600));
        return {
            id: `NEEDS-PARENT:${s.session_id}:hold-${verdict.kind}:${hold.since}${verdict.kind === "overdue" ? `:${over}` : ""}`,
            kind: "NEEDS-PARENT",
            task,
            session: s.session_id,
            text: `${verdict.line} driver=${driver}`,
        };
    }
    /**
     * Records every hand-back the engine can see is due on dispatching session `dispatcherId`: owed steps and dead `after:`
     * lines and, with `watch`, a state its agent does not drive and the stale, held, unanswered and Codex-wait tasks below
     * it. Each has a stable id, so a pass that finds one again records nothing; the plan pane delivers what it recorded.
     * Returns how many records it made.
     */
    async recordDueHandbacks(dispatcherId, watch = false, now = Date.now()) {
        const d = this._storage.read(dispatcherId);
        if (!d ||
            d.stack.length === 0 ||
            d.parent_session_id !== undefined ||
            typeof d.context.task_workflow !== "string" ||
            d.context.task !== undefined)
            return 0;
        const due = [];
        for (const line of this.owedLines(dispatcherId)) {
            const m = /^OWED-DUE: task=(\S+) (.*)$/s.exec(line);
            if (m)
                due.push({
                    id: `OWED:${m[1]}`,
                    kind: "OWED",
                    task: m[1],
                    text: `OWED task=${m[1]} ${m[2]}`,
                    then: { owed: m[1] },
                });
        }
        const deadLines = this._deadAfterDue(dispatcherId);
        const deadDue = new Map();
        const have = handbacksOf(d.context);
        for (const line of deadLines ?? []) {
            const m = /^DEAD-AFTER-DUE: task=(\S+) after=(.*?): (.*)$/s.exec(line);
            if (!m)
                continue;
            // the dead ids the queue will mark handed (`dead_after_handed: <ids>`), as the record names them
            const ids = m[2]
                .split(", ")
                .map(s => s.replace(/ \(.*$/, ""))
                .join(",");
            deadDue.set(m[1], ids);
            // the queue clears a line's handed mark when its dead dependency is revived, so a line due again after a delivery
            // is a new failure episode: its own record, never suppressed by the acknowledged one of the last
            const base = `DEAD-AFTER:${m[1]}:${textId(m[2])}`;
            const episodes = have.filter(h => h.id === base || h.id.startsWith(`${base}:`));
            if (episodes.some(h => h.acked === undefined))
                continue;
            due.push({
                id: episodes.length === 0 ? base : `${base}:${episodes.length}`,
                kind: "DEAD-AFTER",
                task: m[1],
                text: `DEAD-AFTER task=${m[1]} after=${m[2]}: ${m[3]}`,
                then: { deadAfter: m[1], deadIds: ids },
            });
        }
        // a dependency revived or removed since the record, or the set of dead ones changed: the notice is moot, and a
        // replacement names the dependencies that are dead now
        const moot = (h) => h.kind === "DEAD-AFTER" &&
            h.task !== undefined &&
            (!deadDue.has(h.task) ||
                (h.then?.deadIds !== undefined && h.then.deadIds !== deadDue.get(h.task)));
        if (deadLines !== undefined && have.some(h => h.acked === undefined && moot(h)))
            await retireHandbacks(this._storage, dispatcherId, moot);
        const frame = d.stack[d.active_frame];
        if (watch && this._isHandoverState(d, frame.workflow, frame.current_state)) {
            // a state the agent does not drive: the lands held for the next LESSONS go with it
            if (typeof d.context[HANDBACK_LANDS_KEY] === "string" && d.context[HANDBACK_LANDS_KEY] !== "")
                await this._holdLands(dispatcherId, undefined, true);
            due.push({
                id: `HANDOVER:${dispatcherId}:${frame.current_state}:${frame.state_visits[frame.current_state] ?? 0}`,
                kind: "HANDOVER",
                session: dispatcherId,
                text: `HANDOVER session=${dispatcherId} state=${frame.current_state} reason=${frame.current_state}`,
            });
        }
        if (watch) {
            // the pick may not run while the starved line waits (nothing ends), so the pass times it itself
            const file = d.context.queue_file;
            if (typeof file === "string")
                await refreshSkipMarks(file).catch(() => undefined);
            const starved = this._starvedDue(dispatcherId, now);
            if (starved !== undefined) {
                const ids = new Map(starved.map(s => [`STARVED:${textId(s.key)}`, s]));
                // a line admitted, unblocked or no longer waited on: its undelivered notice is moot
                const gone = (h) => h.kind === "STARVED" && !ids.has(h.id);
                if (have.some(h => h.acked === undefined && gone(h)))
                    await retireHandbacks(this._storage, dispatcherId, gone);
                for (const [id, s] of ids)
                    due.push({ id, kind: "STARVED", task: s.id, text: `STARVED ${s.text}` });
            }
            for (const line of this.staleLines(dispatcherId, true, now)) {
                const wait = /^CODEX-WAIT task=(\S+) session=(\S+) notice=([^:]+): /.exec(line);
                if (wait) {
                    due.push({
                        id: `CODEX-WAIT:${wait[3]}`,
                        kind: "CODEX-WAIT",
                        task: wait[1],
                        session: wait[2],
                        text: line,
                        then: { codexNotice: wait[3] },
                    });
                    continue;
                }
                const stale = /^NEEDS-PARENT task=(\S+) session=(\w+) reason=stale .*no engine call since (\S+) /.exec(line);
                if (stale)
                    due.push({
                        id: `NEEDS-PARENT:${stale[2]}:stale:${stale[3]}`,
                        kind: "NEEDS-PARENT",
                        task: stale[1],
                        session: stale[2],
                        text: `${line} driver=${this._taskDriverId(dispatcherId, stale[2])}`,
                    });
            }
            for (const id of activeSubtree(this._storage, dispatcherId).slice(1)) {
                const s = this._storage.read(id);
                const verdict = s && this._holdVerdict(s, now);
                const rec = s && verdict && this._holdHandback(s, verdict, now, this._taskDriverId(dispatcherId, id));
                if (rec)
                    due.push(rec);
            }
            // main hears of an agent still silent after its ping, and is the one who messages it for a task with no driver agent
            for (const { view } of this._watchViews(dispatcherId, now))
                for (const n of view.notices) {
                    const driverless = !isAgentId(n.driver);
                    if (n.kind !== "stalled" && !driverless)
                        continue;
                    due.push({
                        id: `NEEDS-PARENT:${n.session}:agent:${n.key}`,
                        kind: "NEEDS-PARENT",
                        task: n.task,
                        session: n.session,
                        text: n.kind === "stalled"
                            ? `${n.line} driver=${n.driver}`
                            : `NEEDS-PARENT task=${n.task} session=${n.session} reason=agent-${n.kind} agent=${n.agent} role=${n.role} driver=${n.driver}: ${n.message}`,
                    });
                }
            for (const line of this.unansweredAskLines(dispatcherId, now)) {
                const m = /^UNANSWERED: task=(\S+) session=(\w+)(?: driver=(\S+))? asked=(\S+) \((.*?) ago\): (.*)$/s.exec(line);
                if (m)
                    due.push({
                        id: `NEEDS-PARENT:${m[2]}:unanswered:${m[4]}`,
                        kind: "NEEDS-PARENT",
                        task: m[1],
                        session: m[2],
                        text: `NEEDS-PARENT task=${m[1]} session=${m[2]} driver=${m[3] ?? "none"} reason=unanswered ${m[5]}: ${m[6]}`,
                    });
            }
        }
        // a record already on the session is skipped by a read, so a pass over a settled queue writes nothing
        const known = new Set(handbacksOf(this._storage.read(dispatcherId)?.context ?? {}).map(h => h.id));
        let made = 0;
        for (const rec of due)
            if (!known.has(rec.id) && (await this.recordHandback(dispatcherId, rec)))
                made++;
        return made;
    }
    /**
     * An ended task session's land (or stop) joins the lines its dispatching session holds for the next LESSONS record:
     * `lessons_every` lands (the queue header, else 5) or a stopped task make the record, at once for a stop.
     */
    async _noteEnd(ended, terminal, report) {
        const parentId = dispatcherIdOf(this._storage, ended);
        const task = ended.context.task;
        if (parentId === undefined || typeof task !== "string")
            return;
        const stopped = terminal === "stopped";
        const line = report ?? (CLOSING_TERMINALS.has(terminal) ? closedLine(ended, terminal) : undefined);
        if (line !== undefined)
            await this._holdLands(parentId, line, stopped);
        await this.recordDueHandbacks(parentId);
    }
    /**
     * The driver's own `CLOSED` last line of an ended task session (`report_line`) replaces the line the engine held for
     * that end, so the lessons it names reach main; one already flushed, and a stop (its details went out at once), keep it.
     */
    async _swapClosedLine(ended, line) {
        const parentId = dispatcherIdOf(this._storage, ended);
        const task = ended.context.task;
        if (parentId === undefined || typeof task !== "string" || /\breason=stopped\b/u.test(line))
            return;
        const mine = ` session=${ended.session_id}`;
        await this._storage.update(parentId, cur => {
            const raw = cur?.context[HANDBACK_LANDS_KEY];
            if (!cur?.stack.length || typeof raw !== "string")
                return null;
            const held = raw.split("\n");
            const at = held.findIndex(l => l.startsWith(`CLOSED task=${task} `) && l.endsWith(mine));
            if (at < 0)
                return null;
            held[at] = `${line.trim()}${mine}`;
            return { ...cur, context: { ...cur.context, [HANDBACK_LANDS_KEY]: held.join("\n") } };
        });
    }
    /** Adds `line` to the lands held on `dispatcherId`; flushes them as one LESSONS record at the threshold, or when `force`. */
    async _holdLands(dispatcherId, line, force) {
        await this._storage.update(dispatcherId, cur => {
            if (!cur?.stack.length)
                return null;
            const raw = cur.context[HANDBACK_LANDS_KEY];
            const held = typeof raw === "string" ? raw.split("\n").filter(Boolean) : [];
            const lines = line === undefined || held.includes(line) ? held : [...held, line];
            if (lines.length === 0)
                return null;
            const lands = lines.filter(l => l.startsWith("LANDED ")).length;
            if (!force && lands < this._lessonsEvery(cur)) {
                return lines === held
                    ? null
                    : { ...cur, context: { ...cur.context, [HANDBACK_LANDS_KEY]: lines.join("\n") } };
            }
            const body = lines.join("\n");
            const context = withHandback(cur.context, {
                id: `LESSONS:${cur.session_id}:${textId(body)}`,
                kind: "LESSONS",
                session: cur.session_id,
                text: `LESSONS lands=${lands} session=${cur.session_id}\n${body}`,
            });
            // the saved land reports this record carries are handed with it, as `lessons_handed` once cleared them
            const saved = cur.context[LANDED_REPORTS_KEY];
            const left = typeof saved === "string"
                ? saved
                    .split("\n")
                    .filter(l => !lines.includes(l))
                    .join("\n")
                : undefined;
            return {
                ...cur,
                context: {
                    ...(context ?? cur.context),
                    [HANDBACK_LANDS_KEY]: "",
                    ...(left !== undefined && left !== saved ? { [LANDED_REPORTS_KEY]: left } : {}),
                },
            };
        });
    }
    /** How many lands pass between two LESSONS records of a dispatching session: its queue's `lessons_every`, else the default. */
    _lessonsEvery(d) {
        const file = d.context.queue_file;
        try {
            return ((typeof file === "string" ? lessonsEvery(readQueue(file)) : undefined) ??
                LESSONS_EVERY_DEFAULT);
        }
        catch {
            return LESSONS_EVERY_DEFAULT;
        }
    }
    /** Stop watching this server's `detach:` jobs, as its exit does: they run on for the next one. */
    releaseDetached() {
        this._detached.close();
    }
    /** Says the machine was awake at `now`: a gap between stamps is what the watches leave out of an agent's silence. */
    _stampWatchClock(now) {
        try {
            this._storage.writeWatchClock(tickClock(this._storage.readWatchClock(), now));
        }
        catch {
            // an unwritable state directory: silence is counted by the wall clock
        }
    }
    /**
     * Starts the task watchdog's timer once (an unref'd interval that never keeps the process alive). One pass at a
     * time: a pass can outlast the period, and a second one on top of it only adds to the load that slowed it.
     */
    armWatchdog() {
        if (this._watchdog)
            return;
        let passing = false;
        this._watchdog = setInterval(() => {
            // a skipped tick still stamps the clock, or a long pass would read as the machine's sleep
            if (passing)
                return this._stampWatchClock(Date.now());
            passing = true;
            void this.watchdogPass()
                .catch(() => undefined)
                .finally(() => (passing = false));
        }, WATCHDOG_PASS_MS);
        this._watchdog.unref?.();
    }
    /** The dispatcher's own move answers a wake the engine owed it: the agent is awake, so the pane has nothing to send. */
    async _clearWakeOwed(sessionId, actor, wake) {
        if (actor === "engine" || typeof wake !== "string" || wake === "")
            return;
        if (wake.startsWith("answer:") && this.parentAnswerLines(sessionId).length)
            return;
        await this._storage.update(sessionId, cur => cur && cur.stack.length > 0 && cur.context[WAKE_OWED_KEY] === wake
            ? this._withKey(cur, WAKE_OWED_KEY, "", "engine")
            : null);
    }
    /** `settleOwedSlot` for the dispatcher above a task session: its parent answer was just cleared. */
    async settleOwedSlotAbove(sessionId) {
        const parent = this._storage.read(sessionId)?.parent_session_id;
        return parent ? this.settleOwedSlot(parent) : undefined;
    }
    /** The route the engine takes the pick by at `collect`: `slot_free`, else `refill: pick`; `prefer: "refill"` (a window raise) puts `refill` first. */
    _collectPickRoute(session, prefer) {
        const frame = session.stack[session.active_frame];
        const collect = this._resolveState(session, frame.workflow, "collect");
        if (collect?.human)
            return undefined;
        if (prefer === "refill" && collect?.transitions?.refill === "pick")
            return "refill";
        if (collect?.transitions?.slot_free)
            return "slot_free";
        if (collect?.transitions?.refill === "pick")
            return "refill";
    }
    /**
     * Takes the owed pick of a dispatcher once it stands at `collect` with no parent
     * answer held; the flag is cleared before the pick, so a pick that admits a line leaves nothing owed. Returns the
     * status of the move, or undefined when nothing was owed or the move is not possible yet.
     */
    async settleOwedSlot(dispatcherId, prefer) {
        if (this._storage.read(dispatcherId)?.context[SLOT_OWED_KEY] !== "1")
            return;
        let move;
        try {
            const claimed = await this._storage.update(dispatcherId, current => {
                if (!current?.stack.length ||
                    current.pending_pop ||
                    current.suspended_at ||
                    current.context[SLOT_OWED_KEY] !== "1")
                    return null;
                const frame = current.stack[current.active_frame];
                if (frame.current_state !== "collect")
                    return null;
                const route = this._collectPickRoute(current, prefer);
                if (!route || (route === "refill" && this.parentAnswerLines(dispatcherId).length))
                    return null;
                const cleared = this._withKey(current, SLOT_OWED_KEY, "", "engine");
                move = this._prepareTransition(cleared, route, "engine", [], true);
                return this._claimAutomaticPick(move);
            });
            if (claimed && move)
                return await this._finishTransition({ ...move, updated: claimed });
        }
        catch {
            // A refused move leaves the flag as it was. An interrupted action can be recovered in place.
        }
    }
    /** The route of `IDLE_PICK_ROUTES` the session can take now: its state declares it to `pick`, and a pick would admit. */
    _idlePickRoute(session, file) {
        const { current_state: at, workflow } = session.stack[session.active_frame];
        const route = IDLE_PICK_ROUTES.get(at);
        if (!route)
            return;
        const state = this._resolveState(session, workflow, at);
        if (state?.human || state?.transitions?.[route] !== "pick")
            return;
        const plan = planPick(readQueue(file));
        return plan.admitted.length > 0 || admitsCloudOnly(plan) ? route : undefined;
    }
    /**
     * The pick owed by a queue change at `cross_check`, where main reads the run's diff and nothing cuts that short:
     * taken once the session stands at `report`; dropped when a pick ran another way or would admit nothing.
     */
    async _settleReviewRefill(dispatcherId) {
        if (this._storage.read(dispatcherId)?.context[REFILL_OWED_KEY] !== "1")
            return;
        let move;
        try {
            const claimed = await this._storage.update(dispatcherId, current => {
                move = undefined;
                if (!current?.stack.length ||
                    current.pending_pop ||
                    current.suspended_at ||
                    current.context[REFILL_OWED_KEY] !== "1")
                    return null;
                const at = current.stack[current.active_frame].current_state;
                // still reviewing, or at a heir's own state on the way to report
                if (!IDLE_PICK_ROUTES.has(at) && !DISPATCHER_STATES.has(at))
                    return null;
                const file = current.context.queue_file;
                const route = at === "report" && typeof file === "string"
                    ? this._idlePickRoute(current, file)
                    : undefined;
                const cleared = this._withKey(current, REFILL_OWED_KEY, "", "engine");
                if (!route)
                    return cleared;
                const linked = Boolean(dispatcherHandoffOf(current)?.agent_id);
                move = this._prepareTransition(cleared, route, "engine", [], linked);
                return this._claimAutomaticPick(move);
            });
            if (claimed && move)
                return await this._finishTransition({ ...move, updated: claimed });
        }
        catch {
            // A refused move or an unreadable queue leaves the flag as it was.
        }
    }
    /** Minutes a task session may stand STALE before it is raised: the dispatcher's queue header key, else the default. */
    _staleTaskLimit(sessionId) {
        const file = this._storage.read(sessionId)?.context.queue_file;
        if (typeof file !== "string")
            return STALE_TASK_AFTER_DEFAULT_MIN;
        try {
            return staleTaskAfter(readQueue(file)) ?? STALE_TASK_AFTER_DEFAULT_MIN;
        }
        catch {
            return STALE_TASK_AFTER_DEFAULT_MIN;
        }
    }
    /**
     * One `PARENT-ANSWER:` line per active task session below `sessionId` whose context holds a non-empty
     * `parent_answer` (what the parent recorded for its NEEDS-PARENT, `<route or decision>`): the task, its
     * session, the driver of the dispatcher's `tasks` key (else the linked agent) and the text. The dispatcher
     * relays it to that driver, then clears the key; until then the engine holds it.
     */
    parentAnswerLines(sessionId) {
        const root = this._storage.read(sessionId);
        const drivers = new Map();
        for (const e of taskEntries(root?.context.tasks))
            drivers.set(e.session, e.driver);
        const lines = [];
        for (const id of activeSubtree(this._storage, sessionId).slice(1)) {
            const s = this._storage.read(id);
            const text = s?.context.parent_answer;
            if (!s || typeof text !== "string" || text.trim() === "")
                continue;
            const task = typeof s.context.task === "string" ? s.context.task : "?";
            const driver = drivers.get(id) ?? s.agent_id ?? "none";
            lines.push(`PARENT-ANSWER: task=${task} session=${id} driver=${driver}: ${text.trim()}`);
        }
        return lines;
    }
    /**
     * What the workflow module owes the dispatching session `dispatcherId` now, as data: the starts of the admitted lines,
     * the drivers to spawn, the `tasks` entries and whether their slot is free, the parent answers to relay, the
     * deliveries a driver may sleep through. Pure: computed from the session files on every call.
     */
    moduleDispatchPlan(dispatcherId, now = Date.now()) {
        const saved = this._storage.read(dispatcherId);
        if (!saved)
            throw new Error(`Session "${dispatcherId}" not found`);
        if (saved.stack.length === 0)
            throw new Error(`Session "${dispatcherId}" has no active workflow`);
        const d = this.migrateNestedDispatcher(saved);
        const frame = d.stack[d.active_frame];
        const state = frame.current_state;
        const active = this._activeDispatcher(d);
        let routes = [];
        try {
            routes = Object.keys(this._resolveState(d, frame.workflow, state)?.transitions ?? {});
        }
        catch {
            routes = [];
        }
        const children = this._storage.readAll().filter(s => s.parent_session_id === dispatcherId);
        const byTask = new Map(children
            .filter(s => s.stack.length > 0 && typeof s.context.task === "string")
            .map(s => [s.context.task, s]));
        const spawnOf = (s) => {
            const driver = this._driverOf(s);
            if (!driver)
                return undefined;
            const instructions = resolveDriverRef(driver.prompt_ref, String(s.context.cwd));
            const str = (v) => typeof v === "string" && v !== "" ? v : undefined;
            return driverSpawn({
                driver,
                sessionId: s.session_id,
                task: str(s.context.task),
                queueFile: str(s.context.queue_file) ?? str(d.context.queue_file),
                instructions,
                instructionsExist: fs.existsSync(instructions),
            }, MODULE_DISPATCHER_ID);
        };
        const freed = (s) => !s || s.stack.length === 0 || (s.human_wait !== undefined && !s.human_wait.answer);
        const entries = taskEntries(d.context.tasks);
        const drivers = new Map(entries.map(e => [e.session, e.driver]));
        const taskOf = (session, label, driver) => {
            const s = this._storage.read(session);
            const spawn = s && s.stack.length > 0 ? spawnOf(s) : undefined;
            return { task: label, session, driver, freed: freed(s), ...(spawn ? { spawn } : {}) };
        };
        const rows = state === "dispatch" ? parseAdmittedRows(d.last_action_result?.stdout ?? "") : [];
        const claimed = (s) => {
            const raw = s.context[DRIVER_SPAWN_CLAIM_KEY];
            const at = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
            return Number.isFinite(at) && now - at < DRIVER_SPAWN_CLAIM_MS;
        };
        const relay = [];
        for (const id of activeSubtree(this._storage, dispatcherId).slice(1)) {
            const s = this._storage.read(id);
            const text = s?.context.parent_answer;
            if (!s || typeof text !== "string" || text.trim() === "")
                continue;
            relay.push({
                task: typeof s.context.task === "string" ? s.context.task : "?",
                session: id,
                driver: drivers.get(id) ?? s.agent_id ?? "",
                text: text.trim(),
            });
        }
        const deliveries = [];
        for (const e of entries) {
            for (const id of activeSubtree(this._storage, e.session)) {
                const s = this._storage.read(id);
                const delivered = s && s.stack.length > 0 ? liveDelivery(s) : undefined;
                if (delivered)
                    deliveries.push({
                        task: e.label,
                        session: e.session,
                        driver: e.driver,
                        key: `${id}:${delivered.at}`,
                    });
            }
        }
        const respawned = d.context[DRIVERS_RESPAWNED_KEY];
        const wake = d.context[WAKE_OWED_KEY];
        return {
            session: dispatcherId,
            state,
            ...(active ? { mode: Engine._dispatcherModeOf(d, active.definition) } : {}),
            linked: dispatcherHandoffOf(d)?.agent_id ?? "",
            suspended: d.suspended_at !== undefined,
            routes,
            wake: typeof wake === "string" ? wake : "",
            admittedNothing: state === "collect" && d.last_action_result?.exit_code === 10,
            start: rows.filter(r => !r.resume && !byTask.has(r.id)).map(r => moduleStartOf(r, d.context)),
            resume: rows.flatMap(r => r.resume
                ? [taskOf(r.resume, r.id, r.driver ?? this._storage.read(r.resume)?.agent_id ?? "-")]
                : []),
            tasks: entries.map(e => taskOf(e.session, e.label, e.driver)),
            children: children
                .filter(s => s.stack.length > 0)
                .map(s => {
                const spawn = spawnOf(s);
                const task = typeof s.context.task === "string" ? s.context.task : s.session_id;
                const driver = s.agent_id ?? (spawn ? "-" : "main");
                return {
                    task,
                    session: s.session_id,
                    driver,
                    freed: freed(s),
                    ...(spawn ? { spawn } : {}),
                };
            }),
            spawn: children
                .filter(s => s.stack.length > 0 &&
                !s.agent_id &&
                !claimed(s) &&
                !(s.human_wait !== undefined && !s.human_wait.answer))
                .flatMap(s => {
                const spawn = spawnOf(s);
                const task = typeof s.context.task === "string" ? s.context.task : s.session_id;
                return spawn ? [{ task, session: s.session_id, driver: "-", freed: false, spawn }] : [];
            }),
            relay,
            deliveries,
            respawned: typeof respawned === "string" ? respawned.split(/\s+/).filter(Boolean) : [],
            stale: state === "collect" ? this._moduleStale(dispatcherId, drivers, now) : [],
            watch: state === "collect" ? this._moduleWatch(dispatcherId, now) : [],
        };
    }
    /** The pings and lost lines of the agent watch that a driver agent is to be sent. */
    _moduleWatch(dispatcherId, now) {
        return this._watchViews(dispatcherId, now).flatMap(({ view }) => view.notices.flatMap(n => n.kind !== "stalled" && isAgentId(n.driver)
            ? [{ task: n.task, session: n.session, driver: n.driver, key: n.key, text: n.message }]
            : []));
    }
    /** The stale task episodes of `moduleDispatchPlan`, read off the watchdog's own lines. */
    _moduleStale(dispatcherId, drivers, now) {
        const lines = this.staleLines(dispatcherId, true, now);
        return lines.flatMap(line => {
            const m = /^NEEDS-PARENT task=(\S+) session=(\w+) reason=stale .*no engine call since (\S+) /.exec(line);
            if (!m)
                return [];
            const [, task, session, since] = m;
            const driver = drivers.get(session) ?? this._storage.read(session)?.agent_id ?? "-";
            const wakeAgent = lines.some(l => l.startsWith(`STALE: session ${session} `) && l.includes("wake your agent"));
            return [{ task, session, driver, key: `${session}|${since}`, wakeAgent }];
        });
    }
    /**
     * One `OWED-DUE:` line per ended (done or failed) queue line of the session's `queue_file` that carries
     * `on_end_tell_parent:` and has no `owed_handed:` of its own: the record is on the queue line (written by
     * `setContext` of `owed_handed`), so it outlives this session and a later dispatcher on the same queue repeats nothing.
     */
    owedLines(sessionId) {
        const ctx = this._storage.read(sessionId)?.context;
        const file = ctx?.queue_file;
        // the dispatching session only (it names the task workflow); a task session carries `queue_file` too
        if (typeof file !== "string" || typeof ctx?.task_workflow !== "string")
            return [];
        try {
            return owedDueLines(readQueue(file));
        }
        catch {
            return [];
        }
    }
    /**
     * One `DEAD-AFTER-DUE:` line per waiting queue line of the session's `queue_file` whose `after:` names a failed or
     * dropped line with no `split_into` and that the dispatcher has not handed to the parent yet: the record is
     * `dead_after_handed:` on the queue line (written by `setContext` of `dead_after_handed`), so it is told once.
     */
    deadAfterLines(sessionId) {
        return this._deadAfterDue(sessionId) ?? [];
    }
    /** `deadAfterLines`, or undefined when the queue cannot be read (so nothing may be concluded from its silence). */
    _deadAfterDue(sessionId) {
        const ctx = this._storage.read(sessionId)?.context;
        const file = ctx?.queue_file;
        if (typeof file !== "string" || typeof ctx?.task_workflow !== "string")
            return undefined;
        try {
            return deadAfterDueLines(readQueue(file));
        }
        catch {
            return undefined;
        }
    }
    /**
     * One `STARVED:` line per pending queue line of the session's `queue_file` the parent must hear of (`starvedLines`):
     * an urgent or high one skipped for overlap too long, or one a running task holds or asks about that the pick cannot admit.
     */
    starvedAlertLines(sessionId) {
        return (this._starvedDue(sessionId, Date.now()) ?? []).map(s => `STARVED: ${s.text}`);
    }
    /** The starved lines of a dispatching session, or undefined when the queue cannot be read. */
    _starvedDue(sessionId, now) {
        const ctx = this._storage.read(sessionId)?.context;
        const file = ctx?.queue_file;
        // the dispatching session only: a task session carries `queue_file` too, with its own `task`
        if (typeof file !== "string" || ctx?.task !== undefined)
            return undefined;
        try {
            const queue = readQueue(file);
            return starvedLines(queue, now, this._waitedOn(sessionId, queue));
        }
        catch {
            return undefined;
        }
    }
    /**
     * The pending queue lines the running tasks below `sessionId` wait on: the id of a task's `hold until_done:`, or
     * one its open `ask_parent` names as a whole word. Line id → who waits.
     */
    _waitedOn(sessionId, queue) {
        const pending = new Set(queue.lines.filter(l => l.status === "pending").map(l => l.id));
        const out = new Map();
        for (const id of activeSubtree(this._storage, sessionId).slice(1)) {
            const s = this._storage.read(id);
            const task = s?.context.task;
            if (!s || s.stack.length === 0 || typeof task !== "string")
                continue;
            const named = new Map();
            const ask = openAsk(s);
            // a sentence's closing dot is no part of an id
            for (const word of ask?.text.split(/[^A-Za-z0-9._-]+/) ?? [])
                named.set(word.replace(/\.+$/, ""), "ask_parent");
            const hold = holdOf(s.context);
            if (hold?.kind === "until_done" && s.stack[s.active_frame]?.current_state === HOLD_STATE)
                named.set(hold.value, "hold until_done");
            for (const [line, how] of named) {
                if (!pending.has(line))
                    continue;
                out.set(line, [...(out.get(line) ?? []), `task=${task} session=${id} (${how})`]);
            }
        }
        return out;
    }
    /**
     * The `CURATOR-DUE:` line of a task session that has ended with no dispatching session above it (under a
     * dispatcher the pick admits the run itself): the project's due jobs and the exact `start`. None when no job is
     * due, the project has no config, or the session is a curator run.
     */
    curatorDueLines(sessionId) {
        const s = this._storage.read(sessionId);
        if (!s || s.stack.length > 0)
            return [];
        const task = s.context.slice ?? s.context.task;
        if (typeof task !== "string" || isCuratorLineId(task))
            return [];
        for (let p = s.parent_session_id, n = 0; p && n < 10; n++) {
            const parent = this._storage.read(p);
            if (!parent)
                break;
            if (typeof parent.context.task_workflow === "string")
                return [];
            p = parent.parent_session_id;
        }
        try {
            const file = s.context.queue_file;
            const queue = typeof file === "string" && fs.existsSync(file) ? readQueue(file) : undefined;
            const project = queue
                ? projectRoot(path.dirname(queue.file))
                : projectRoot(typeof s.context.cwd === "string" ? s.context.cwd : process.cwd());
            const ctx = curatorContext({
                project,
                ...(queue ? { queue } : {}),
                ...(this._options.stateDir ? { stateDir: this._options.stateDir } : {}),
            });
            if (ctx === null)
                return [];
            const due = dueFor(ctx, readLedgerFile(this._options.stateDir));
            return due.length > 0 ? [curatorDueNotice(ctx.config, due, ctx.queueFile)] : [];
        }
        catch {
            // a notice never fails the call it rides on
            return [];
        }
    }
    /** The note a `context_set` of `parent_answer` on task session `sessionId` answers with: who relays it and how. */
    parentAnswerNote(sessionId) {
        const task = this._storage.read(sessionId);
        const dispatcher = task?.parent_session_id
            ? this._storage.read(task.parent_session_id)
            : undefined;
        if (!task || !dispatcher || dispatcher.stack.length === 0)
            return undefined;
        const held = "held by the engine until the dispatcher relays it to the task's driver and clears the key";
        if (dispatcherHandoffOf(dispatcher)?.agent_id) {
            return `note: parent_answer ${held}; ${this._answerWakeNote(dispatcher, "answer")}`;
        }
        return `note: parent_answer ${held}; the dispatching session ${dispatcher.session_id} shows it in its \`collect\` prompt and cannot leave \`collect\` while it stands.`;
    }
    _answerWakeNote(dispatcher, message) {
        if (dispatcher.suspended_at)
            return "automatic delivery is unavailable while the dispatcher is suspended.";
        const state = dispatcher.stack[dispatcher.active_frame].current_state;
        return ["collect", "dispatch", "pick"].includes(state)
            ? dispatcherWakeNote(dispatcher, message)
            : `automatic delivery waits for the dispatcher to return from ${state} to collect or dispatch.`;
    }
    _oweAnswerWake(dispatcherId) {
        const id = randomBytes(12).toString("hex");
        return this._storage.update(dispatcherId, current => {
            if (!current?.stack.length || current.pending_pop || !dispatcherHandoffOf(current)?.agent_id)
                return null;
            const previous = current.context[WAKE_OWED_KEY];
            const kind = typeof previous === "string" && previous.startsWith("window-refill:")
                ? "window-refill"
                : "answer";
            return this._withKey(current, WAKE_OWED_KEY, `${kind}:${id}`, "engine");
        });
    }
    /**
     * The `PARENT ASK:` line of `sessionId`'s own open `ask_parent`: `unanswered <age>`, or `answered, acked <time>`
     * once its driver wrote `parent_answer_ack`. Undefined without an open question.
     */
    askStandingLine(sessionId, now = Date.now()) {
        const s = this._storage.read(sessionId);
        const st = s ? askStanding(s, now) : null;
        return s && st ? `PARENT ASK: asked ${st.asked_at}, ${askStandingNote(st)}` : undefined;
    }
    /**
     * One `UNANSWERED:` line per driver question in `sessionId`'s active sub-tree that has stood open past
     * `ASK_UNANSWERED_AFTER_S`: a decision that never reached its driver stays visible on the next pass.
     */
    unansweredAskLines(sessionId, now = Date.now()) {
        const lines = [];
        for (const id of activeSubtree(this._storage, sessionId).slice(1)) {
            const s = this._storage.read(id);
            const ask = s ? openAsk(s) : null;
            // an answer the engine holds is waiting for the dispatcher, not lost: no repeat of the question
            const answered = typeof s?.context.parent_answer === "string" && s.context.parent_answer.trim() !== "";
            // a held task waits for its condition, not for an answer: its hold speaks for it until the deadline
            const held = s ? this._holdVerdict(s, now)?.kind === "silent" : false;
            // an answer the driver acked reached it: the silence after that is the worker's, which the STALE mark measures
            const acked = s ? askStanding(s, now)?.kind === "acked" : false;
            const line = s && ask && !answered && !held && !acked ? unansweredAskLine(s, ask, now) : undefined;
            if (line)
                lines.push(line);
        }
        return lines;
    }
    /**
     * Retry a deferred pop. Called by Modifier after overlays change,
     * in case on_complete/on_fail was added to the parent state.
     * Returns the new status if pop succeeded, or null if still pending.
     */
    async retryPendingPop(sessionId) {
        const session = this._storage.read(sessionId);
        if (!session?.pending_pop)
            return null;
        // Clear pending_pop before retrying to avoid infinite loops
        const cleared = { ...session, pending_pop: undefined };
        await this._storage.write(sessionId, cleared);
        try {
            const result = await this._popStack(cleared, session.pending_pop.outcome, []);
            // Check if _popStack re-parked (pop still couldn't resolve)
            const afterPop = this._storage.read(sessionId);
            if (afterPop?.pending_pop)
                return null;
            return result;
        }
        catch {
            // Still can't pop — re-park
            const reparked = { ...cleared, pending_pop: session.pending_pop };
            await this._storage.write(sessionId, reparked);
            return null;
        }
    }
    /**
     * On server start: suspend the active sessions whose owner process is gone
     * (a Claude Code that crashed past its SessionEnd hook), abandon — with
     * a ledger line — every session left suspended longer than the TTL,
     * take over the `detach:` jobs a previous server started (ended sessions'
     * too), and remove exec run files older than a day that no session references.
     */
    async reapOrphanedSessions(now = Date.now()) {
        const suspended = [];
        const expired = [];
        const ttlMs = (this._options.suspendedTtlDays ?? DEFAULT_SUSPENDED_TTL_DAYS) * DAY_MS;
        const all = this._storage.readAll();
        const sessions = all.filter(s => s.stack?.length > 0);
        const referenced = new Set([
            ...sessions.map(s => s.running_exec),
            ...all.flatMap(s => Object.values(s.detached_jobs ?? {}).map(job => job.run)),
        ].flatMap(run => (run ? [run.out, run.err, run.rc] : [])));
        // a result that could not be written now is left to the watchdog; the rest of the reap goes on
        await this._detached
            .recover(all)
            .catch(err => console.error("Detached results not recovered:", err));
        this._executor.sweepRuns(referenced, DAY_MS, now);
        for (const session of sessions) {
            if (session.suspended_at) {
                if (now - Date.parse(session.suspended_at) < ttlMs)
                    continue;
                // the resume hook may have picked it up since readAll
                if (!this._storage.read(session.session_id)?.suspended_at)
                    continue;
                await this.abort(session.session_id, "expire");
                expired.push(session.session_id);
                continue;
            }
            const pid = session.context.claude_code_pid;
            if (typeof pid !== "number" || ownerAlive(session.context))
                continue;
            if (await this._suspendOne(session.session_id, new Date(now).toISOString(), pid))
                suspended.push(session.session_id);
        }
        return { suspended, expired };
    }
    /**
     * Suspend a session and its active descendants: the stack, context and
     * children stay as they are and no ledger line is written — the session has
     * not ended. Running execs are left running (`resume` takes them over).
     */
    async suspend(sessionId) {
        const now = new Date().toISOString();
        const done = [];
        for (const id of activeSubtree(this._storage, sessionId))
            if (await this._suspendOne(id, now))
                done.push(id);
        return done;
    }
    /**
     * `deadOwner`: suspend only while the session still belongs to that process —
     * the SessionStart hook of a resumed conversation may have handed it to the
     * new one since the caller read it.
     */
    async _suspendOne(sessionId, at, deadOwner) {
        const set = await this._storage.update(sessionId, cur => cur &&
            cur.stack.length > 0 &&
            !cur.suspended_at &&
            (deadOwner === undefined || cur.context.claude_code_pid === deadOwner)
            ? {
                ...cur,
                suspended_at: at,
                updated_at: at,
                history: [...cur.history, { frame: cur.active_frame, event: "suspend", at }],
            }
            : null);
        return set !== null;
    }
    /**
     * Hand a suspended session — or one whose owner process is gone — to this
     * process: it and its active descendants become owned by it, the session
     * itself is no longer suspended (each descendant stays suspended until its
     * own agent resumes it). A session stopped inside an action state finishes
     * it now: a foreground exec still running is waited for, one that finished
     * meanwhile gives its recorded result, one that left neither runs again.
     * `options.force`: take the session and its active sub-tree even when the recorded owner looks
     * alive, and write a history event naming the old owner.
     */
    /** Run a standing human wait's pickup command while its session lock is held. */
    resumeHuman(session) {
        if (!liveHumanWait(session))
            return session;
        try {
            const frame = session.stack[session.active_frame];
            const command = this._resolveState(session, frame.workflow, frame.current_state)?.human
                ?.resume;
            if (command === undefined)
                return { ...session, human_resume_warning: undefined };
            const result = spawnSync(shellCommand(process.env, undefined, Engine._cwdOf(session) ?? process.cwd()), ["-c", render(command, this._buildTemplateVars(session, false))], {
                cwd: Engine._cwdOf(session) ?? process.cwd(),
                encoding: "utf8",
                timeout: 30_000,
                stdio: ["ignore", "pipe", "pipe"],
            });
            const detail = (result.stderr ?? "").trim().split("\n").at(-1) ||
                result.error?.message ||
                result.signal ||
                "";
            const warning = result.status === 0
                ? undefined
                : `resume hook failed (exit ${result.status ?? "?"}): ${detail}`;
            return { ...session, human_resume_warning: warning };
        }
        catch (error) {
            return { ...session, human_resume_warning: `resume hook failed (exit ?): ${String(error)}` };
        }
    }
    async resume(sessionId, options) {
        const session = this._storage.read(sessionId);
        if (!session)
            throw new Error(`Session "${sessionId}" not found`);
        if (session.stack.length === 0)
            throw new Error(`Session "${sessionId}" has ended (${session.outcome ?? "completed"})`);
        const pid = ownerPid();
        const owner = session.context.claude_code_pid;
        if (!session.suspended_at &&
            owner !== pid &&
            typeof owner === "number" &&
            !options?.force &&
            ownerAlive(session.context))
            throw new Error(`Session "${sessionId}" is active in PID ${owner}, not suspended. If that process is not its owner (a recycled PID, a conversation that is gone), take it over with resume({ session_id: "${sessionId}", force: true }).`);
        const now = new Date().toISOString();
        await takeOver(this._storage, sessionId, { pid, claudeSessionId: this._claudeSessionId(), ...(options?.force ? { force: true } : {}) }, now, "root", s => this.migrateNestedDispatcher(s), undefined, undefined, s => this.resumeHuman(s));
        const resumed = this._storage.read(sessionId);
        // the old server's snapshot died with it: the session continues on the workflows loaded now
        if (!this._snapshots.has(sessionId))
            this._snapshots.set(sessionId, this._workflowsAt(Engine._cwdOf(resumed)));
        else {
            const frame = resumed.stack[resumed.active_frame];
            const snapshot = this._snapshots.get(sessionId);
            const old = snapshot.get(frame.workflow);
            if (old && frame.total_transitions >= (old.max_transitions ?? DEFAULT_MAX_TRANSITIONS)) {
                this._loader.reload();
                const latest = this._workflowsAt(Engine._cwdOf(resumed)).get(frame.workflow);
                if (latest &&
                    (latest.max_transitions ?? DEFAULT_MAX_TRANSITIONS) >
                        (old.max_transitions ?? DEFAULT_MAX_TRANSITIONS))
                    snapshot.set(frame.workflow, { ...old, max_transitions: latest.max_transitions });
            }
        }
        const suspendedChildren = activeSubtree(this._storage, sessionId)
            .slice(1)
            .map(id => this._storage.read(id))
            .filter((s) => !!s?.suspended_at);
        const frame = resumed.stack[resumed.active_frame];
        const state = this._resolveState(resumed, frame.workflow, frame.current_state);
        const status = this._isActionState(state) && !resumed.pending_pop
            ? await this._executeActionState(resumed, state, [], 0, resumed.running_exec)
            : this._buildStatus(resumed, []);
        return {
            status,
            suspendedChildren,
            session: this._storage.read(sessionId) ?? resumed,
            routeOf: parent => this.routeTest(parent),
        };
    }
    /**
     * The session is owned by this process and stopped in an action state a
     * previous server began and never routed — the SessionStart hook of a
     * resumed conversation hands sessions over without a server. Cheap: no lock, no exec.
     */
    hasOrphanedExec(sessionId) {
        return this.orphanedStep(sessionId) !== undefined;
    }
    /**
     * What `adoptOrphanedExec` will do: `exec` — take over the exec a previous
     * server left running or its recorded result; `rerun` — run the step again,
     * its exec never started, is gone without a result, or was left unrouted;
     * `chain` — run the step an automatic chain paused before.
     */
    orphanedStep(sessionId) {
        const found = this._orphanedExec(this._storage.read(sessionId));
        if (!found)
            return undefined;
        if (found.paused)
            return "chain";
        return found.run && Executor.fate(found.run) !== "lost" ? "exec" : "rerun";
    }
    /**
     * Finish the action state of a session `hasOrphanedExec` names: wait for
     * its exec, take its recorded result, or run it again — as `resume` does.
     * Null when there is nothing to take over (any more). Call it inside the
     * session's queue.
     */
    async adoptOrphanedExec(sessionId, wakeOnDispatch = false) {
        let session = this._storage.read(sessionId);
        const found = this._orphanedExec(session);
        if (!session || !found)
            return null;
        // nobody holds such a step, so it is claimed first: two servers of one owner must not both run it
        if (found.markerless || found.paused) {
            const frame = session.active_frame;
            const { workflow, current_state: state } = session.stack[frame];
            const pending = { frame, state, at: new Date().toISOString(), server: thisServer() };
            // Check and publish the claim under the session file's lock before starting the exec.
            session = await this._storage.update(sessionId, cur => {
                const still = this._orphanedExec(cur);
                if (!cur ||
                    cur.active_frame !== frame ||
                    cur.stack[frame]?.workflow !== workflow ||
                    cur.stack[frame].current_state !== state ||
                    !(still?.markerless || still?.paused))
                    return null;
                return { ...cur, pending_action: pending };
            });
            if (!session)
                return null;
        }
        if (!this._snapshots.has(sessionId))
            this._snapshots.set(sessionId, this._workflowsAt(Engine._cwdOf(session)));
        return this._executeActionState(wakeOnDispatch ? { ...session, wake_on_dispatch: true } : session, found.state, [], 0, found.run);
    }
    _orphanedExec(session) {
        if (!session || session.stack.length === 0 || session.suspended_at)
            return undefined;
        if (session.pending_pop || this._inFlight.has(session.session_id))
            return undefined;
        if (session.context.claude_code_pid !== ownerPid())
            return undefined;
        const frame = session.stack[session.active_frame];
        const here = (at) => at?.frame === session.active_frame && at.state === frame?.current_state;
        const run = here(session.running_exec) ? session.running_exec : undefined;
        // A failed route clears both markers while leaving the frame at the exec.
        // No action owned by this engine may be taken over while it is in flight.
        const markerless = !run && !here(session.pending_action);
        // another live server of the same owner runs it (a delegate's beside the owner's own): not orphaned
        if (otherServerAlive(run?.server ?? (here(session.pending_action) ? session.pending_action?.server : undefined)))
            return undefined;
        const state = this._resolveState(session, frame.workflow, frame.current_state);
        const paused = !run && here(session.pending_action) && session.pending_action?.chain_paused === true;
        return state && this._isActionState(state) && (!markerless || state.type === "exec")
            ? { state, run, markerless, paused }
            : undefined;
    }
    /**
     * Record the Agent-tool id of a sub-agent of a session, for a parent's resume. `role` says what it
     * is to the session: `driver` — the agent that drives it (a nested dispatcher is linked to its frame) — or another
     * (`worker`, `decider`, ...), kept in `linked_agents` and `agent_links` (the per-agent spend) and
     * never in `agent_id`. A link without a role is the driver when none is linked yet, or when it is
     * the same agent, or when the session's workflow declares no `driver:` (a respawned agent replaces
     * the old one); on a session of a `driver:` workflow, a different agent without a role is a worker.
     * A driver link also records, under a parent of a `driver:` workflow (one agent per state visit),
     * the parent's step (`agent_step`), so a later visit of that state tells it from this visit's agent;
     * a non-driver link records the session's own step on its `agent_links` row instead. Returns the
     * parent's step, or undefined when none is recorded.
     */
    async linkAgent(sessionId, agentId, role) {
        if (agentId === MODULE_DISPATCHER_ID)
            this._assertModuleLink(sessionId, role);
        else if (!isAgentId(agentId))
            throw new Error(`"${agentId}" is not an agent id: link_agent takes the id the Agent tool returned for the spawned sub-agent ('a' and hex, e.g. a15bb6b2a76ef441c), never a placeholder`);
        if (role !== undefined && !ROLE_NAME.test(role))
            throw new Error(`"${role}" is not a role: link_agent's role is lower-case words (driver, worker, decider, reviewer, ...)`);
        const own = this._storage.read(sessionId);
        const parent = own?.parent_session_id ? this._storage.read(own.parent_session_id) : null;
        const ownDeclares = own !== null && own.stack.length > 0 && this._declaresDriver(own);
        const parentStep = parent && parent.stack.length > 0 && this._declaresDriver(parent)
            ? currentStep(parent)
            : undefined;
        let step;
        let drives = false;
        let linkedDispatcher = false;
        const set = await this._storage.update(sessionId, saved => {
            if (!saved)
                return null;
            const cur = this.migrateNestedDispatcher(saved);
            drives =
                role === undefined
                    ? !cur.agent_id || cur.agent_id === agentId || !ownDeclares
                    : role === DRIVER_ROLE;
            const dispatcher = drives ? this._activeDispatcher(cur) : undefined;
            const nested = dispatcher && cur.active_frame > 0;
            step = drives && !nested ? parentStep : undefined;
            const link = {
                ...this._agentLink(parent, agentId),
                role: role ?? (drives ? DRIVER_ROLE : "worker"),
                ...(!drives && cur.stack.length > 0 ? { step: currentStep(cur) } : {}),
            };
            linkedDispatcher = dispatcher !== undefined;
            const old = dispatcher ? dispatcherHandoffOf(cur)?.agent_id : undefined;
            const context = dispatcher
                ? {
                    ...cur.context,
                    ...(!nested ? { [DISPATCHER_CALL_KEY]: dispatcher.call } : {}),
                    ...(old && old !== agentId ? { [REPLACED_KEY]: old } : {}),
                }
                : cur.context;
            return {
                ...cur,
                context,
                ...(nested
                    ? {
                        stack: cur.stack.map((frame, i) => i === cur.active_frame
                            ? {
                                ...frame,
                                dispatcher: {
                                    call: dispatcher.call,
                                    after: dispatcher.definition.after,
                                    agent_id: agentId,
                                },
                            }
                            : frame),
                    }
                    : drives
                        ? { agent_id: agentId, agent_step: step }
                        : {}),
                linked_agents: cur.linked_agents?.includes(agentId)
                    ? cur.linked_agents
                    : [...(cur.linked_agents ?? []), agentId],
                agent_links: [...(cur.agent_links ?? []), link],
            };
        });
        if (!set)
            throw new Error(`Session "${sessionId}" not found`);
        // A dispatcher (re)linked: its live task sessions carry the new id.
        if (linkedDispatcher) {
            this.armWatchdog();
            for (const c of this._storage.readAll())
                if (c.parent_session_id === sessionId && c.stack.length > 0)
                    await this._storage.update(c.session_id, cur => cur ? { ...cur, context: { ...cur.context, [DISPATCHER_AGENT_KEY]: agentId } } : null);
        }
        return step;
    }
    /** The workflow module is linked only as the driver of a dispatching session whose opt-in names module mode. */
    _assertModuleLink(sessionId, role) {
        const saved = this._storage.read(sessionId);
        const s = saved && saved.stack.length > 0 ? this.migrateNestedDispatcher(saved) : undefined;
        const active = s ? this._activeDispatcher(s) : undefined;
        if (!active ||
            (role !== undefined && role !== DRIVER_ROLE) ||
            dispatcherMode(active.definition) !== "module")
            throw new Error(`"${MODULE_DISPATCHER_ID}" is linked only with role "driver" to a dispatching session in module mode (its dispatcher's opt-in variable set to \`module\`, e.g. WF_DISPATCHER=module)`);
    }
    /** A `link_agent` call now: the parent's active state and the first stage it spawns on, none for a parent that is not active. */
    _agentLink(parent, agentId) {
        const at = new Date().toISOString();
        const frame = parent && parent.stack.length > 0 ? parent.stack[parent.active_frame] : undefined;
        if (!parent || !frame)
            return { agent_id: agentId, at };
        let stage;
        try {
            const def = this._resolveState(parent, frame.workflow, frame.current_state);
            stage = def ? stagesSpawned(def)[0] : undefined;
        }
        catch {
            // a state that cannot be resolved names no stage
        }
        return {
            agent_id: agentId,
            at,
            state: frame.current_state,
            ...(stage !== undefined ? { stage } : {}),
        };
    }
    /** The `driver:` block of the workflow the session was started with (undefined: none, or the workflow is gone). */
    _driverOf(s) {
        try {
            return this._getWorkflow(s.session_id, s.stack[0].workflow).driver;
        }
        catch {
            return undefined;
        }
    }
    /** The session runs a `driver:` workflow: the workflow it was started with declares one. */
    _declaresDriver(s) {
        return this._driverOf(s) !== undefined;
    }
    /** Whether a state of the session's active frame is a routing step, by that session's own workflow. */
    routeTest(s) {
        const frame = s.stack[s.active_frame];
        return state => {
            try {
                const def = frame ? this._resolveState(s, frame.workflow, state) : undefined;
                return def?.type === "exec" || def?.type === "fetch" || def?.station === false;
            }
            catch {
                return false;
            }
        };
    }
    /** status()'s LINKED AGENTS block of a session: its children's agents linked at its current state. */
    linkedAgentLines(sessionId) {
        const s = this._storage.read(sessionId);
        if (!s || s.stack.length === 0 || !this._declaresDriver(s))
            return [];
        try {
            const children = this._storage.readAll().filter(c => c.parent_session_id === sessionId);
            return linkedAgentLines(s, children, this.routeTest(s));
        }
        catch {
            return [];
        }
    }
    /** Suspended sessions, oldest first: those whose cwd lies in `projectRootPath` (its git root), or all. */
    listSuspended(projectRootPath) {
        return this._storage
            .readAll()
            .filter(s => s.stack?.length > 0 && !!s.suspended_at)
            .filter(s => projectRootPath === undefined ||
            projectRoot(typeof s.context.cwd === "string" ? s.context.cwd : process.cwd()) ===
                projectRootPath)
            .sort((a, b) => a.suspended_at.localeCompare(b.suspended_at));
    }
    /**
     * Set one context key. Under a `model_table` a `difficulty` outside 1..10 is refused, and the
     * keys it derives are written with it; the answer is that derivation's note, if any.
     */
    async setContext(sessionId, key, value, actor) {
        return (await this._setContextDelivering(sessionId, key, value, actor)).derived;
    }
    /**
     * `setContext`, also answering the delivery the write made: the key was the `delivers:` key of the step the
     * session stands at (`delivery`, with the tokens key the engine filled). The reply to the agent that wrote it.
     */
    async setContextDelivering(sessionId, key, value, actor) {
        const written = await this._setContextDelivering(sessionId, key, value, actor);
        const settingsWarning = this.takeSettingsWarning(sessionId);
        return settingsWarning === undefined ? written : { ...written, settingsWarning };
    }
    async _setContextDelivering(sessionId, key, value, actor) {
        if (isCodexRetryAnswer(key, value) && !this.offersRetryRoute(sessionId)) {
            await this._retryCodexWait(sessionId);
            return { derived: undefined, note: "Codex limit wait retry requested.", interrupted: true };
        }
        const session = this._storage.read(sessionId);
        if (!session)
            throw new Error(`Session "${sessionId}" not found`);
        const keyed = this._withHold(this._withKey(session, key, value, actor), key, value);
        const updated = this._withDelivered(keyed, key, value);
        const delivery = updated.delivery !== keyed.delivery ? updated.delivery : undefined;
        await this._claimTask(updated, session);
        await this._storage.write(sessionId, updated);
        if ((key === "parent_answer" || key === "parent_answer_ack") &&
            typeof value === "string" &&
            value.trim() &&
            updated.parent_session_id) {
            await this._storage.update(updated.parent_session_id, parent => {
                if (!parent)
                    return null;
                const wake = parent.context[MAIN_WAKE_OWED_KEY];
                const saved = wake?.questions ??
                    (wake?.taskSession && wake.message
                        ? [{ taskSession: wake.taskSession, message: wake.message }]
                        : []);
                if (!saved.some(q => q.taskSession === sessionId))
                    return null;
                const questions = saved.filter(q => q.taskSession !== sessionId);
                const context = { ...parent.context };
                delete context[OWNER_WAKE_CLAIM_KEY];
                if (questions.length || wake?.baseMessage)
                    context[MAIN_WAKE_OWED_KEY] = {
                        ...wake,
                        id: randomBytes(12).toString("hex"),
                        questions,
                        message: [wake?.baseMessage, ...questions.map(q => q.message)]
                            .filter(Boolean)
                            .join("\n\n"),
                    };
                else
                    delete context[MAIN_WAKE_OWED_KEY];
                return { ...parent, context };
            });
            if (key === "parent_answer")
                await this._oweAnswerWake(updated.parent_session_id);
        }
        if (key === "parent_answer" && value === "" && updated.parent_session_id) {
            const parent = this._storage.read(updated.parent_session_id);
            const wake = parent?.context[WAKE_OWED_KEY];
            if (typeof wake === "string" && wake.startsWith("answer:"))
                await this._clearWakeOwed(updated.parent_session_id, actor, wake);
        }
        if (key === "ask_parent" &&
            typeof value === "string" &&
            value.trim() &&
            updated.parent_session_id &&
            (await this._askHandback(updated, session, value.trim()))) {
            // recorded as its own hand-back under a dispatcher: nothing of an earlier ask rides along in a later wake
        }
        else if (key === "ask_parent" &&
            typeof value === "string" &&
            value.trim() &&
            updated.parent_session_id) {
            await this._storage.update(updated.parent_session_id, parent => {
                if (!parent?.stack.length || parent.suspended_at)
                    return null;
                const existing = parent.context[MAIN_WAKE_OWED_KEY];
                const questions = existing?.questions ??
                    (existing?.taskSession && existing.question && existing.message
                        ? [
                            {
                                taskSession: existing.taskSession,
                                question: existing.question,
                                message: existing.message,
                            },
                        ]
                        : []);
                if (questions.some(q => q.taskSession === sessionId && q.question === value) &&
                    openAsk(session))
                    return null;
                const baseMessage = existing?.baseMessage ??
                    (!existing?.questions && !existing?.taskSession ? existing?.message : undefined);
                const message = `Task ${typeof updated.context.task === "string" ? updated.context.task : updated.session_id} asks: ${value}\nRun status({ session_id: "${updated.session_id}" }) for the question and routes, and status({ session_id: "${parent.session_id}" }) for other task updates.`;
                const next = [
                    ...questions.filter(q => q.taskSession !== sessionId),
                    { taskSession: sessionId, question: value, message },
                ];
                return {
                    ...parent,
                    context: {
                        ...parent.context,
                        [MAIN_WAKE_OWED_KEY]: {
                            id: randomBytes(12).toString("hex"),
                            allowAgent: true,
                            questions: next,
                            baseMessage,
                            message: [baseMessage, ...next.map(q => q.message)].filter(Boolean).join("\n\n"),
                        },
                    },
                };
            });
        }
        // a parent's answer settles the question its NEEDS-PARENT records stood for
        if (key === "parent_answer" && typeof value === "string" && value.trim() !== "")
            await retireHandbacks(this._storage, updated.parent_session_id, h => h.kind === "NEEDS-PARENT" && h.session === sessionId);
        // a driver's REPORT last line is a hand-back of its dispatching session; a dispatcher's own notice is one of its own
        if (typeof value === "string" && value.trim() !== "") {
            const task = updated.context.task;
            if (key === HANDBACK_REPORT_KEY && value.trim().startsWith("CLOSED "))
                await this._swapClosedLine(updated, value);
            else if (key === HANDBACK_REPORT_KEY)
                await this.recordHandback(dispatcherIdOf(this._storage, updated), {
                    id: `REPORT:${sessionId}`,
                    kind: "REPORT",
                    session: sessionId,
                    ...(typeof task === "string" ? { task } : {}),
                    text: value.trim(),
                });
            if (key === HANDBACK_NOTICE_KEY) {
                const line = value.trim();
                const text = withWakeCall(line, dispatcherHandoffOf(updated)?.agent_id);
                const kind = noticeKindOf(text);
                // a wake asked for again after main was told is a new need, not a repeat of the delivered notice
                const told = text === line
                    ? 0
                    : handbacksOf(updated.context).filter(h => h.acked !== undefined && h.text === text)
                        .length;
                await this.recordHandback(sessionId, {
                    id: `${kind}:${textId(text)}${told ? `:${told}` : ""}`,
                    kind,
                    session: sessionId,
                    text,
                });
            }
        }
        // the dispatcher's `owed_handed` (the ids it handed to the parent) is recorded on the queue lines themselves
        const queueFile = session.context.queue_file;
        if (key === "owed_handed" && typeof value === "string" && typeof queueFile === "string")
            for (const id of value.split(/\s+/).filter(Boolean))
                await markOwedHanded(queueFile, id).catch(() => false);
        if (key === "dead_after_handed" && typeof value === "string" && typeof queueFile === "string")
            for (const id of value.split(/\s+/).filter(Boolean))
                await markDeadAfterHanded(queueFile, id).catch(() => false);
        const last = keyed.history[keyed.history.length - 1];
        return {
            derived: last.event === "model" ? last.detail : undefined,
            ...(delivery ? { delivery, note: this._deliveryNote(updated, delivery) } : {}),
        };
    }
    /**
     * Whether a `parent_answer` of `retry` on `sessionId` is a plain answer: `retry` is a transition of its state
     * and it stands at no Codex limit wait, which the same value would interrupt instead.
     */
    offersRetryRoute(sessionId) {
        const session = this._storage.read(sessionId);
        const frame = session?.stack[session.active_frame];
        if (!session || !frame || codexWaitLine(frame.current_state, session.context))
            return false;
        return this._transitionNames(session).includes("retry");
    }
    /** The transitions of the state `session` stands at; none when its stack or workflow is gone. */
    _transitionNames(session) {
        const frame = session.stack[session.active_frame];
        if (!frame)
            return [];
        try {
            const state = this._resolveState(session, frame.workflow, frame.current_state);
            return Object.keys(state?.transitions ?? {});
        }
        catch {
            return [];
        }
    }
    /** Interrupt the recorded wait without queueing behind the transition that is waiting. */
    async _retryCodexWait(sessionId) {
        const waiting = await this._storage.update(sessionId, cur => {
            if (!cur || cur.suspended_at || this._aborting.has(sessionId))
                return null;
            const frame = cur.stack[cur.active_frame];
            if (typeof cur.context.task !== "string" ||
                !codexWaitLine(frame?.current_state, cur.context) ||
                this._resolveState(cur, frame.workflow, frame.current_state)?.type !== "exec")
                return null;
            return { ...cur, codex_retry_requested: true };
        });
        if (!waiting) {
            const current = this._storage.read(sessionId);
            const state = current?.stack[current.active_frame]?.current_state ?? "(none)";
            const routes = (current && this._transitionNames(current).join("|")) || "(none)";
            throw new Error(`retry refused: the session must be at an active Codex limit wait, or at a state with a \`retry\` transition; it is at "${state}", routes=${routes}`);
        }
        Engine._stopCodexWait(waiting);
        if (this._orphanedExec(waiting))
            void this.serializeSession(sessionId, () => this.adoptOrphanedExec(sessionId)).catch(err => console.error(`Could not resume Codex wait for ${sessionId}:`, err));
    }
    static _stopCodexWait(session) {
        const run = session.running_exec;
        if (run?.state === "codex_wait" &&
            run.frame === session.active_frame &&
            Executor.sameBoot(run) &&
            !fs.existsSync(run.rc))
            killProcessGroup(run.pgid);
    }
    /** `session` with the delivery this write of `key` made, when it is the `delivers:` key of its step and not empty. */
    _withDelivered(session, key, value) {
        if (session.stack.length === 0 || value === undefined || value === null || value === "")
            return session;
        const frame = session.stack[session.active_frame];
        let state;
        try {
            state = frame && this._resolveState(session, frame.workflow, frame.current_state);
        }
        catch {
            return session; // a frame whose workflow is gone has no state to deliver at
        }
        return withDelivery(session, state, key, new Date().toISOString(), agent => agentReadingOf(agent, session.claude_session_id).context);
    }
    /**
     * What the agent that made `delivery` is told: it is recorded and the driver goes on without the end of its turn,
     * plus the warning when its session still owns a live pool waiter or lease.
     */
    _deliveryNote(session, delivery) {
        const held = this._poolEntries(session, false);
        const head = `Delivery of "${delivery.key}" recorded: the driver takes the next step without waiting for your turn to end${delivery.tokens
            ? `; \`${delivery.tokens.key}\` = ${delivery.tokens.value} set from your transcript`
            : ""}.`;
        return [head, waiterWarning(delivery.key, held)].filter(Boolean).join("\n");
    }
    /**
     * One `DELIVERY:` line per session of `sessionId`'s active sub-tree (itself included) that stands at a step whose
     * agent has delivered: what the driver of the session and the dispatcher above it see at their next `status` /
     * `transition`, so a delivery needs no notification to be noticed.
     */
    deliveryLines(sessionId) {
        const lines = [];
        for (const id of activeSubtree(this._storage, sessionId)) {
            const s = this._storage.read(id);
            if (!s || s.stack.length === 0 || !liveDelivery(s))
                continue;
            const frame = s.stack[s.active_frame];
            let routes = [];
            try {
                routes = Object.keys(this._resolveState(s, frame.workflow, frame.current_state)?.transitions ?? {});
            }
            catch {
                routes = [];
            }
            const line = deliveryLine(s, routes);
            if (line)
                lines.push(line);
        }
        return lines;
    }
    /**
     * `session` with one context key written: its `context_set` history line, and what its
     * `model_table` derives from it. Pure — nothing is stored; a refused key throws.
     */
    _withKey(session, key, value, actor) {
        if (key === "tasks")
            this._assertTaskDrivers(session, value);
        if (key === MODEL_KEYS.difficulty &&
            parseDifficulty(value) === null &&
            this._modelTableOf(session) !== null)
            throw new Error(`${difficultyError(value)} (the workflow's model_table maps it)`);
        const now = new Date().toISOString();
        const context = withAnswerKept(session.context, key, value);
        const reports = context[LANDED_REPORTS_KEY];
        if (key === "lessons_handed" && typeof value === "string" && typeof reports === "string") {
            const handed = new Set(value.split("\n"));
            context[LANDED_REPORTS_KEY] = reports
                .split("\n")
                .filter(line => !handed.has(line))
                .join("\n");
        }
        // an ack answers the question open when it was written: a new question starts unanswered
        if (key === ASK_KEY && typeof value === "string" && value.trim() !== "")
            delete context[ANSWER_ACK_KEY];
        return this._withModel({
            ...session,
            context,
            updated_at: now,
            history: [
                ...session.history,
                { frame: session.active_frame, event: "context_set", at: now, actor, detail: key },
            ],
        }, new Set([key]));
    }
    /**
     * A dispatcher's `tasks` value names, per task session below it, the task's DRIVER: an entry whose `driver=` is another
     * agent (the worker, say) sends every later answer past the driver, so it is refused, with the linked driver named.
     * A session with no linked driver, one whose workflow declares none, and `driver=-` are not checked.
     */
    _assertTaskDrivers(session, value) {
        const wrong = [];
        for (const e of taskEntries(value)) {
            if (e.driver === "-")
                continue;
            const task = this._storage.read(e.session);
            if (!task || task.parent_session_id !== session.session_id)
                continue;
            if (!task.agent_id || task.agent_id === e.driver || !this._declaresDriver(task))
                continue;
            wrong.push(`${e.label}=${e.session} driver=${e.driver} is not the driver of ${e.session}: write driver=${task.agent_id}`);
        }
        if (wrong.length > 0)
            throw new Error(`\`tasks\` refused, nothing written: ${wrong.join("; ")} (the agent linked with role "driver")`);
    }
    /** The `model_table` the session runs under — the nearest frame's workflow down the stack that declares one — and that frame's visits. */
    _modelTableOf(session) {
        for (let i = Math.min(session.active_frame, session.stack.length - 1); i >= 0; i--) {
            const frame = session.stack[i];
            let wf;
            try {
                wf = this._getWorkflow(session.session_id, frame.workflow);
            }
            catch {
                continue; // a frame whose workflow is gone has no table; the move itself reports it
            }
            if (wf.model_table)
                return {
                    ...this._heldSettingsTable(session, frame.workflow, wf, wf.model_table),
                    visits: this._taskAttemptVisits(frame),
                };
        }
        return null;
    }
    /**
     * `own`, the table of `wf`, with the project's settings rows laid over it (`rows` picks how) and
     * the default Codex rows of an opted-in task.
     */
    _settingsTable(session, name, wf, own, rows) {
        const cwd = Engine._cwdOf(session) ?? process.cwd();
        const codexMode = projectCodexWhenAllLimited(cwd);
        const wait = codexMode === "wait";
        const optedIn = codexOn(session.context, wait);
        // Claude mode applies the default Codex rows before settings overrides. Wait mode fills
        // Claude bands after those overrides so every opted-in stage keeps a Codex route.
        const defaults = optedIn && !wait ? projectCodexDefaults(cwd, own) : { table: own };
        const table = rows(cwd, name, defaults.table, wf, () => this._diskStages(cwd, name));
        return {
            table: wait && optedIn ? projectCodexDefaults(cwd, table, wait).table : table,
            codexMode,
            ...(defaults.notice !== undefined ? { notice: defaults.notice } : {}),
        };
    }
    /**
     * The table a call runs under. A settings error refuses only the start of a session: a saved one
     * keeps the table it last ran under (after a restart, the template with the rows it can take) and
     * the error goes to its next reply.
     */
    _heldSettingsTable(session, name, wf, own) {
        const id = session.session_id;
        const starting = id === this._startingSession;
        const held = this._settingsTables.get(id) ?? new Map();
        this._settingsTables.set(id, held);
        const key = [name, codexOn(session.context), codexOn(session.context, true)].join(" ");
        let found;
        let failed;
        try {
            found = this._settingsTable(session, name, wf, own, projectModelTable);
            held.set(key, found);
        }
        catch (err) {
            if (starting)
                throw err;
            failed = err;
            found = held.get(key);
        }
        if (!found) {
            try {
                found = this._settingsTable(session, name, wf, own, salvageModelTable);
            }
            catch {
                // the settings do not read at all
                found = { table: own, codexMode: "claude" };
            }
        }
        try {
            this._assertSettingsTables(session);
        }
        catch (err) {
            if (starting)
                throw err;
            failed ??= err;
        }
        this._noteSettingsError(id, name, failed);
        return found;
    }
    /** Keep `error` for the session's next reply, once per change of its text; no error forgets it. */
    _noteSettingsError(sessionId, name, error) {
        const told = this._settingsErrors.get(sessionId) ?? new Map();
        this._settingsErrors.set(sessionId, told);
        if (error === undefined) {
            told.delete(name);
            return;
        }
        const message = error.message.replace(/\s*\n\s*/g, " ");
        if (told.get(name)?.message !== message)
            told.set(name, { message, pending: true });
    }
    /**
     * The one-line warning about a settings error that a running session went on without, when no
     * reply has carried it yet; reading it marks it told.
     */
    takeSettingsWarning(sessionId) {
        try {
            const session = this._storage.read(sessionId);
            if (session)
                this._modelTableOf(session);
        }
        catch {
            // a notice never fails the call it rides on
        }
        const pending = [...(this._settingsErrors.get(sessionId)?.values() ?? [])].filter(e => e.pending);
        if (pending.length === 0)
            return undefined;
        for (const e of pending)
            e.pending = false;
        const messages = [...new Set(pending.map(e => e.message))].join("; ");
        return `WARNING: ${messages}. This call went on with the session's model table: fix or remove that settings row.`;
    }
    /**
     * A settings `model_table` key that names no loaded workflow with a table is a typo: refuse it.
     * Sessions running a table check the other configured workflow names against their catalogue.
     */
    _assertSettingsTables(session) {
        const cwd = Engine._cwdOf(session) ?? process.cwd();
        const workflows = this._snapshots.get(session.session_id) ?? this._loader.getAll();
        const unknown = projectModelTableWorkflows(cwd).filter(name => !workflows.get(name)?.model_table);
        if (unknown.length > 0)
            throw new Error(unknown
                .map(name => `${modelTableSources(cwd, name)}: model_table names "${name}", ` +
                `which is not a loaded workflow with a model_table`)
                .join("; "));
        assertProjectCodexStages(cwd, workflows);
    }
    /**
     * `session` with what its `model_table` derives from this write (`changed` = the context keys it
     * set; an entered state may move the row up), plus a `model` history line; the same object when
     * nothing changes.
     */
    _withModel(session, changed = new Set(), tableChanged = false) {
        if (session.stack.length === 0)
            return session;
        const found = this._modelTableOf(session);
        if (!found)
            return session;
        // The state now entered fixes the rows of the stages it reads: those are the rows they run on.
        const frame = session.stack[session.active_frame];
        let state;
        try {
            state = frame && this._resolveState(session, frame.workflow, frame.current_state);
        }
        catch {
            state = undefined; // a frame whose workflow is gone has no state to read; the move itself reports it
        }
        const r = applyModelTable(session.context, found.table, found.visits, changed, found.notice, found.codexMode, state?.claude_fallback, tableChanged);
        const derived = r
            ? {
                ...session,
                context: r.context,
                history: [
                    ...session.history,
                    { frame: session.active_frame, event: "model", detail: r.note, at: session.updated_at },
                ],
            }
            : session;
        const used = state ? recordStagesUsed(derived.context, stagesSpawned(state)) : null;
        return used ? { ...derived, context: used } : derived;
    }
    /** Apply the model, resume choice, and any dispatch wake before persisting a state entry. */
    _withEntry(session, changed = new Set(), tableChanged = false) {
        if (session.context[MAIN_WAKE_OWED_KEY] !== undefined ||
            session.context[OWNER_WAKE_CLAIM_KEY] !== undefined) {
            const context = { ...session.context };
            delete context[MAIN_WAKE_OWED_KEY];
            delete context[OWNER_WAKE_CLAIM_KEY];
            session = { ...session, context };
        }
        return this._withDispatchWake(this._withResume(this._withModel(session, changed, tableChanged)));
    }
    /** Carry the automatic pick's wake intent through automatic steps, including a resumed exec. */
    _withDispatchWake(session) {
        if (!session.wake_on_dispatch)
            return session;
        const frame = session.stack[session.active_frame];
        if (frame.current_state === "dispatch") {
            return this._withKey({ ...session, wake_on_dispatch: undefined }, WAKE_OWED_KEY, session.updated_at, "engine");
        }
        const state = this._resolveState(session, frame.workflow, frame.current_state);
        if (state?.terminal) {
            if (session.active_frame > 0 && !Object.keys(state.transitions ?? {}).length)
                return session;
        }
        else if (this._isActionState(state) || this._isSkillGate(state) || state?.sub_workflow) {
            return session;
        }
        return { ...session, wake_on_dispatch: undefined };
    }
    /**
     * The old agent's id while its replacement is not yet bound: `link_agent` recorded `dispatcher_replaced` when it linked
     * a different dispatcher, and the linked agent has not recorded `dispatcher_rebound`.
     */
    static _rebinding(session) {
        const old = session.context[REPLACED_KEY];
        const agent = dispatcherHandoffOf(session)?.agent_id;
        return typeof old === "string" &&
            old !== "" &&
            agent &&
            old !== agent &&
            session.context[REBOUND_KEY] !== agent
            ? old
            : undefined;
    }
    /** The lines `{{rebind}}` renders and a reply appends: the fresh dispatcher's REBIND list until it records the rebind. */
    rebindingLines(sessionId) {
        const s = this._storage.read(sessionId);
        if (!s)
            return [];
        const old = Engine._rebinding(s);
        if (!old)
            return [];
        return rebindLines({
            session: sessionId,
            old,
            fresh: dispatcherHandoffOf(s)?.agent_id ?? "",
            drivers: taskEntries(s.context.tasks)
                .filter(e => isAgentId(e.driver))
                .map(e => ({ task: e.label, session: e.session, driver: e.driver })),
        });
    }
    /** The workflow and `resume:` step of the state `session` is in, when both are declared. */
    _resumeStepOf(session) {
        if (session.stack.length === 0)
            return undefined;
        const frame = session.stack[session.active_frame];
        let spec;
        let state;
        try {
            spec = this._getWorkflow(session.session_id, frame.workflow).resume;
            state = this._resolveState(session, frame.workflow, frame.current_state);
        }
        catch {
            return undefined; // a frame whose workflow is gone has no step to read; the move itself reports it
        }
        if (!spec || !state?.resume)
            return undefined;
        return {
            spec,
            step: state.resume,
            frame: session.active_frame,
            workflow: frame.workflow,
            state: frame.current_state,
            visit: frame.state_visits[frame.current_state] ?? 0,
        };
    }
    /** The choice for the `resume:` step `session` is in, from the agent's transcript now (pure: nothing is stored). */
    _resumeChoice(session, found) {
        const { spec, step } = found;
        const now = Date.now();
        const vars = this._buildTemplateVars(session, false);
        const text = (key) => {
            const v = key === undefined ? undefined : session.context[key];
            return typeof v === "string" || typeof v === "number" ? String(v).trim() : "";
        };
        const agent = text(spec.agent);
        let reading = {};
        if (agent !== "" && isAgentId(agent))
            reading = agentReadingOf(agent, session.claude_session_id);
        const keyed = text(spec.tokens);
        const context = reading.context ??
            (keyed !== "" && Number.isFinite(Number(keyed)) ? Number(keyed) : undefined);
        const idleMs = reading.activeAt === undefined ? undefined : Math.max(0, now - reading.activeAt);
        const decided = decideResume(spec, step, { agent, idleMs, context });
        const partial = { choice: decided.choice, agent, reason: decided.reason };
        return {
            frame: found.frame,
            workflow: found.workflow,
            state: found.state,
            visit: found.visit,
            ...partial,
            ...(idleMs === undefined ? {} : { idle_minutes: Math.floor(idleMs / 60_000) }),
            ...(context === undefined
                ? {}
                : { context, context_source: reading.context === undefined ? "tokens" : "transcript" }),
            at: new Date(now).toISOString(),
            instruction: resumeInstruction(partial, spec, {
                message: render(step.message, vars),
                brief: step.brief === undefined ? undefined : render(step.brief, vars),
                model: spec.model === undefined ? undefined : render(spec.model, vars).trim(),
                effort: spec.effort === undefined ? undefined : render(spec.effort, vars).trim(),
                after: spec.after_respawn === undefined ? undefined : render(spec.after_respawn, vars),
            }),
        };
    }
    /** `session` with the choice of the `resume:` step it just entered recorded; the same object when its state has none. */
    _withResume(session) {
        const found = this._resumeStepOf(session);
        return found ? { ...session, resume_choice: this._resumeChoice(session, found) } : session;
    }
    /** What `{{resume}}` renders to: the choice recorded at entry, else one made now (a session stored before the step was declared). */
    _resumeInstruction(session) {
        const found = this._resumeStepOf(session);
        if (!found)
            return "";
        const rec = session.resume_choice;
        return rec && sameStep(rec, found)
            ? rec.instruction
            : this._resumeChoice(session, found).instruction;
    }
    /** The line `status` shows for the recorded choice of the state the session is in (empty when none). */
    resumeChoiceLine(sessionId) {
        const s = this._storage.read(sessionId);
        const rec = s?.resume_choice;
        if (!s || !rec)
            return undefined;
        const found = this._resumeStepOf(s);
        if (!found || !sameStep(rec, found))
            return undefined;
        return `RESUME CHOICE at ${rec.state} (visit ${rec.visit}): ${rec.choice} agent ${rec.agent === "" ? "(none)" : rec.agent} — ${rec.reason}${rec.context_source ? ` [context from ${rec.context_source}]` : ""} at ${rec.at}`;
    }
    _isActionState(state) {
        return state?.type === "exec" || state?.type === "fetch";
    }
    _isSkillGate(state) {
        return (state?.skills?.length ?? 0) > 0;
    }
    async _handleSkillGate(session, state, taskOps, depth = 0, actionPrompt) {
        const epoch = session.skill_epoch ?? 0;
        const loaded = session.loaded_skills ?? {};
        const missing = state.skills.filter(s => (loaded[stripOptionalPrefix(s)] ?? -1) < epoch);
        if (missing.length > 0) {
            const required = [];
            const optional = [];
            for (const s of missing) {
                if (s.startsWith("?"))
                    optional.push(stripOptionalPrefix(s));
                else
                    required.push(s);
            }
            const lines = [];
            if (required.length > 0) {
                lines.push(`Load the following skills before proceeding:\n${required.map(s => `  - Skill("${s}")`).join("\n")}`);
            }
            if (optional.length > 0) {
                lines.push(`Load these skills if available (skip if not found):\n${optional.map(s => `  - Skill("${s}")`).join("\n")}`);
            }
            lines.push(`After loading all skills, transition to continue with set: {"${SKILLS_LOADED_KEY}": "<every skill you loaded, those a selector skill picked included, comma-separated>"}.`);
            const parts = [];
            if (actionPrompt)
                parts.push(actionPrompt);
            if (state.prompt)
                parts.push(state.prompt);
            parts.push(lines.join("\n\n"));
            return this._buildStatus(session, taskOps, parts.join("\n\n"));
        }
        // All skills loaded — auto-transition through
        const transitions = state.transitions ?? {};
        const transitionNames = Object.keys(transitions);
        if (transitionNames.length === 0) {
            throw new Error(`Skill gate state has no transitions defined`);
        }
        const transitionName = transitionNames[0];
        // the states up to here are taken: stop at this gate, whose own transition continues the chain
        if (depth >= MAX_ACTION_CHAIN) {
            const note = `[auto-transition chain paused here: ${MAX_ACTION_CHAIN} automatic steps ran in one call, the limit. ` +
                `Nothing failed: the skills of this state are loaded, take "${transitionName}" to continue]`;
            const parts = [actionPrompt, state.prompt, note].filter(Boolean);
            return { ...this._buildStatus(session, taskOps, parts.join("\n\n")), forcePrompt: true };
        }
        const frame = session.stack[session.active_frame];
        const wf = this._getWorkflow(session.session_id, frame.workflow);
        const { name: targetStateName, state: resolvedTarget, visits: targetVisits, exhausted, skipped, } = this._enterTarget(session, frame, transitions[transitionName]);
        const maxTransitions = wf.max_transitions ?? DEFAULT_MAX_TRANSITIONS;
        if (frame.total_transitions >= maxTransitions &&
            !isClosingMove(wf, skipped.length ? targetStateName : transitions[transitionName])) {
            throw new Error(`Max transitions (${maxTransitions}) reached for workflow "${frame.workflow}"`);
        }
        const now = new Date().toISOString();
        const updatedFrame = {
            ...frame,
            current_state: targetStateName,
            ...this._visitsOnEntry(frame, resolvedTarget, targetStateName, targetVisits),
            total_transitions: frame.total_transitions + 1,
        };
        const historyEntry = {
            frame: session.active_frame,
            from: frame.current_state,
            to: targetStateName,
            event: "skill_gate",
            at: now,
            ...(exhausted ? { detail: exhausted } : {}),
        };
        const globalKey = `${frame.workflow}:${targetStateName}`;
        const prevGlobal = session.global_state_visits ?? {};
        let updated = this._withEntry({
            ...session,
            stack: session.stack.map((f, i) => (i === session.active_frame ? updatedFrame : f)),
            updated_at: now,
            history: [
                ...session.history,
                ...skipHistory(skipped, session.active_frame, now),
                historyEntry,
            ],
            global_state_visits: { ...prevGlobal, [globalKey]: (prevGlobal[globalKey] ?? 0) + 1 },
        });
        await this._storage.write(session.session_id, updated);
        if (resolvedTarget?.terminal) {
            const hasTransitions = resolvedTarget.transitions && Object.keys(resolvedTarget.transitions).length > 0;
            if (!hasTransitions) {
                const outcome = resolvedTarget.outcome === "fail" ? "fail" : "complete";
                return this._popStack(updated, outcome, taskOps);
            }
            updated = { ...updated, soft_terminal: true };
            await this._storage.write(session.session_id, updated);
            return this._buildStatus(updated, taskOps, actionPrompt);
        }
        if (this._isSkillGate(resolvedTarget)) {
            return this._handleSkillGate(updated, resolvedTarget, taskOps, depth + 1, actionPrompt);
        }
        if (resolvedTarget?.sub_workflow) {
            return this._pushSubWorkflow(updated, resolvedTarget, taskOps);
        }
        if (this._isActionState(resolvedTarget)) {
            return this._executeActionState(updated, resolvedTarget, taskOps);
        }
        return this._buildStatus(updated, taskOps, skipped.length ? undefined : actionPrompt);
    }
    _visitsOnEntry(frame, state, name, visits) {
        const stateVisits = { ...frame.state_visits, [name]: visits };
        if (!state?.resets_visits?.length)
            return { state_visits: stateVisits };
        const visitBase = { ...frame.visit_base };
        for (const reset of state.resets_visits)
            visitBase[reset] = stateVisits[reset] ?? 0;
        return { state_visits: stateVisits, visit_base: visitBase };
    }
    /** Follow stage skips and visit limits before counting or entering the final state. */
    _enterTarget(session, frame, requested, checkVisits = true) {
        const passed = new Set();
        const exhaustedStates = [];
        const skipped = [];
        const difficulty = parseDifficulty(session.context[MODEL_KEYS.difficulty]);
        let found;
        let name = requested;
        while (true) {
            const state = this._resolveState(session, frame.workflow, name);
            const visits = (frame.state_visits[name] ?? 0) + 1;
            let next;
            const stageReads = state && difficulty !== null ? stageModelsRead(state) : [];
            if (state && difficulty !== null && stageReads.length > 0) {
                if (found === undefined)
                    found = this._modelTableOf(session);
                const missing = found ? absentStages(found.table, stageReads, difficulty) : [];
                if (missing.length > 0) {
                    const reason = missing.map(stage => `stage ${stage} has no model for difficulty ${difficulty}`);
                    skipped.push(`skipped ${name}: ${reason.join(", ")}`);
                    next = state.on_skip;
                    if (!next)
                        throw new Error(`State "${name}" needs on_skip: ${reason.join(", ")}`);
                }
            }
            // A human wait's cap ignores answer rounds. An explicit reset starts a new budget.
            const budgetVisits = visits -
                Math.max(frame.visit_base?.[name] ?? 0, state?.human ? 0 : (frame.round_base?.[name] ?? 0));
            if (!next && checkVisits && state?.max_visits && budgetVisits > state.max_visits) {
                next = state.on_exhausted;
                if (!next)
                    throw new Error(`State "${name}" max_visits (${state.max_visits}) exceeded`);
                exhaustedStates.push(name);
            }
            if (!next) {
                const exhausted = exhaustedStates.length
                    ? `max_visits exhausted: ${exhaustedStates.join(", ")} → ${name}`
                    : undefined;
                return { name, state, visits, exhausted, skipped };
            }
            passed.add(name);
            if (passed.has(next)) {
                const route = skipped.length ? "on_skip/on_exhausted" : "on_exhausted";
                throw new Error(`${route} routes loop: ${[...passed, next].join(" → ")}`);
            }
            name = next;
        }
    }
    /**
     * The pick summary a dispatcher shows at `collect` (`Last pick:`), headed by when it was computed and the window it was
     * computed under; once the queue header's window differs it says `stale: header changed since`, so an agent never reads
     * the old counts as current. Any other stderr, or a session outside `collect`, is returned unchanged.
     */
    _labelLastPick(session, stderr) {
        const frame = session.stack[session.active_frame];
        const was = pickSummaryWindow(stderr);
        if (!was || frame.current_state !== "collect")
            return stderr;
        // `last_action_result` is the stderr's source: the newest action entry stamped it, whatever state it led to
        const entry = [...session.history].reverse().find(h => h.event === "action");
        const windowText = (w) => pickWindowText(w.batchSize, w.reserveSlots, w.cloudSlots);
        const head = `(computed ${entry?.at ?? "at an unknown time"} under ${windowText(was)})`;
        const file = session.context.queue_file;
        let now;
        try {
            now = typeof file === "string" ? readQueue(file) : undefined;
        }
        catch {
            now = undefined;
        }
        if (!now || windowText(now) === windowText(was))
            return `${head}\n${stderr}`;
        return (`${head} stale: header changed since — it is now ${windowText(now)}; ` +
            `the counts below describe the old window: take \`refill\` for a current pick, never read them as the state now\n${stderr}`);
    }
    _buildTemplateVars(session, withResume = true) {
        const frame = session.stack[session.active_frame];
        // visits/root_workflow let action states route on engine-known facts
        // (fix loops taken, running as a spawned sub-agent) with no agent turn.
        const vars = {
            session_id: session.session_id,
            parent_session_id: session.parent_session_id ?? "",
            context: session.context,
            visits: this._taskAttemptVisits(frame),
            root_workflow: session.stack[0].workflow,
            // the main checkout of the session's cwd, as `start` resolved it; a session
            // stored before the key existed maps its cwd now (a removed worktree then falls back)
            project_root: typeof session.context.project_root === "string"
                ? session.context.project_root
                : projectRoot(typeof session.context.cwd === "string" ? session.context.cwd : process.cwd()),
        };
        Object.defineProperty(vars, "cycle_visits", {
            get: () => Object.fromEntries(Object.entries(frame.state_visits).map(([name, visits]) => [
                name,
                visits - (frame.visit_base?.[name] ?? 0),
            ])),
        });
        // read only by a template that names it: it walks the session's sub-tree
        Object.defineProperty(vars, "stale_sessions", {
            get: () => this.staleLines(session.session_id, true).join("\n") || "none",
        });
        // the resume-or-respawn instruction of the state now entered (a `resume:` step): ONE of the two, never both
        if (withResume)
            Object.defineProperty(vars, "resume", {
                get: () => this._resumeInstruction(session),
            });
        // the skills this session loaded (as reported at its skill gate): a state that spawns a read-only sub-agent renders them into its prompt
        Object.defineProperty(vars, "loaded_skills", {
            get: () => loadedSkillsText(session),
        });
        // the parent's recorded answers the dispatcher has not relayed yet
        Object.defineProperty(vars, "parent_answers", {
            get: () => this.parentAnswerLines(session.session_id).join("\n") || "none",
        });
        // the fresh dispatcher's list of drivers to tell (after a manual replacement of the dispatcher agent)
        Object.defineProperty(vars, "rebind", {
            get: () => this.rebindingLines(session.session_id).join("\n") || "none",
        });
        vars.landed_reports = session.context[LANDED_REPORTS_KEY] || "none";
        // the owed steps of lines that ended, not yet handed to the parent
        Object.defineProperty(vars, "owed_steps", {
            get: () => this.owedLines(session.session_id).join("\n") || "none",
        });
        // the waiting lines whose after: names a failed or dropped line, not yet handed to the parent
        Object.defineProperty(vars, "dead_afters", {
            get: () => this.deadAfterLines(session.session_id).join("\n") || "none",
        });
        // the lines an overlap keeps out while the parent does not know (`starvedLines`)
        Object.defineProperty(vars, "starved_lines", {
            get: () => this.starvedAlertLines(session.session_id).join("\n") || "none",
        });
        const ar = session.last_action_result;
        if (ar) {
            if (ar.stdout !== undefined)
                vars.stdout = ar.stdout;
            Object.defineProperty(vars, "stdout_lines", { get: () => ar.stdout?.split(/\r?\n/) });
            if (ar.stderr !== undefined)
                vars.stderr = this._labelLastPick(session, ar.stderr);
            if (ar.exit_code !== undefined)
                vars.exit_code = ar.exit_code;
            if (ar.status !== undefined)
                vars.status = ar.status;
            if (ar.body !== undefined)
                vars.body = ar.body;
            if (ar.error !== undefined)
                vars.error = ar.error;
            if (ar.pid !== undefined)
                vars.pid = ar.pid;
            if (ar.wait_ms !== undefined)
                vars.wait_ms = ar.wait_ms;
        }
        return vars;
    }
    _taskAttemptVisits(frame) {
        const base = frame.task_retry_base;
        if (!base)
            return frame.state_visits;
        return Object.fromEntries(Object.entries(frame.state_visits).map(([state, visits]) => [
            state,
            visits - (base[state] ?? 0),
        ]));
    }
    /**
     * Run an action state and route its result. `adopt` = the foreground exec
     * a previous server left running in this state (`resume`): its result is
     * taken over, and the state runs again only when it left none.
     */
    async _executeActionState(session, state, taskOps, depth = 0, adopt) {
        const id = session.session_id;
        // the outermost call of a chain owns the mark until its routed write is done
        if (this._inFlight.has(id))
            return this._runActionState(session, state, taskOps, depth, adopt);
        this._inFlight.add(id);
        try {
            return await this._runActionState(session, state, taskOps, depth, adopt);
        }
        finally {
            this._inFlight.delete(id);
        }
    }
    /**
     * The chain took its limit of steps in one call: leave the session at the action state it reached, not run yet,
     * and answer with it. The states before are taken, so this is a status, never an error; the next `status`,
     * `transition` or `resume` continues from here (`_orphanedExec`).
     */
    async _pauseActionChain(session, taskOps) {
        const frame = session.active_frame;
        const state = session.stack[frame].current_state;
        const pending = {
            frame,
            state,
            at: new Date().toISOString(),
            chain_paused: true,
        };
        const paused = await this._storage.update(session.session_id, cur => cur && cur.stack.length > 0 ? { ...cur, pending_action: pending } : null);
        const status = this._buildStatus(paused ?? session, taskOps, chainPausedNote(state));
        // `taskOps` as they stand: the paused step is not presented as a task of the agent's
        return { ...status, taskOps, forcePrompt: true };
    }
    async _runActionState(session, state, taskOps, depth, adopt) {
        if (depth >= MAX_ACTION_CHAIN)
            return this._pauseActionChain(session, taskOps);
        const vars = this._buildTemplateVars(session);
        const frameIndex = session.active_frame;
        const frame = session.stack[frameIndex];
        const stateName = frame.current_state;
        const saved = session.capped_action_result;
        const savedResult = saved?.frame === frameIndex && saved.state === stateName ? saved.result : undefined;
        const retryAt = session.context.codex_retry_at;
        const codexWait = stateName === "codex_wait";
        const scheduledCodexWait = !!codexWaitLine(stateName, session.context) &&
            (!retryAt || (typeof retryAt === "string" && Date.parse(retryAt) > Date.now()));
        // Recorded in the session while it runs, so a server that exits mid-exec
        // leaves a resume what it needs to take the run over.
        let run;
        // A lease granted after the session left this server (suspended, picked up
        // by another process) is given back: the new owner runs the step.
        let refused = false;
        const phaseSink = {};
        // A starved pool wait is written on the session (its ancestors' status and transition
        // list it) until no wait of the step is starved any more, and cleared when the step
        // starts and ends — a mark a crashed server left behind never outlives the next step.
        let starvedWrite;
        let runAtWrite;
        const clearStarved = () => this._storage
            .update(session.session_id, cur => cur?.pool_starved ? { ...cur, pool_starved: undefined } : null)
            .catch(() => undefined);
        const marked = () => {
            try {
                return !!this._storage.read(session.session_id)?.pool_starved;
            }
            catch {
                return false;
            }
        };
        const execCtx = {
            ...this._execContext(session),
            ...this._estimate(session, state),
            onPhase: phase => {
                phaseSink.set?.(phase);
                // the first granted lease starts the step's run: its stall clock counts from here
                if (phase !== "run" || runAtWrite)
                    return;
                const runAt = new Date().toISOString();
                runAtWrite = this._storage
                    .update(session.session_id, cur => cur?.pending_action?.frame === frameIndex &&
                    cur.pending_action.state === stateName &&
                    cur.pending_action.run_at === undefined
                    ? { ...cur, pending_action: { ...cur.pending_action, run_at: runAt } }
                    : null)
                    .catch(() => undefined);
            },
            onStarved: note => {
                phaseSink.note?.(note);
                const record = note !== undefined ? { since: new Date().toISOString(), note } : undefined;
                const write = () => record
                    ? this._storage
                        .update(session.session_id, cur => cur && cur.stack.length > 0 ? { ...cur, pool_starved: record } : null)
                        .catch(() => undefined)
                    : clearStarved();
                // ast-grep-ignore: then-without-catch -- the write catches its own failure
                starvedWrite = starvedWrite ? starvedWrite.then(write) : write();
            },
            mayStart: () => {
                const cur = this._storage.read(session.session_id);
                const mine = !!cur &&
                    cur.stack.length > 0 &&
                    !cur.suspended_at &&
                    cur.context.claude_code_pid === session.context.claude_code_pid;
                if (!mine)
                    refused = true;
                return mine;
            },
            onDetached: async (detached) => {
                run = detached;
                const record = {
                    ...detached,
                    frame: frameIndex,
                    state: stateName,
                    server: thisServer(),
                };
                const recorded = await this._storage.update(session.session_id, cur => cur && cur.stack.length > 0 ? { ...cur, running_exec: record } : null);
                if (codexWait) {
                    if (!recorded || this._aborting.has(session.session_id))
                        killProcessGroup(record.pgid);
                    else if (recorded.codex_retry_requested)
                        Engine._stopCodexWait(recorded);
                }
            },
        };
        const own = adopt && adopt.frame === frameIndex && adopt.state === stateName ? adopt : undefined;
        // Recorded before the exec waits for a lease or spawns: a server gone before
        // `running_exec` is written leaves its new owner the step to run again.
        const mark = session.pending_action;
        if (mark?.frame !== frameIndex || mark.state !== stateName) {
            const pending = {
                frame: frameIndex,
                state: stateName,
                at: new Date().toISOString(),
                server: thisServer(),
            };
            await this._storage.update(session.session_id, cur => cur && cur.stack.length > 0 ? { ...cur, pending_action: pending } : null);
        }
        else if ((mark.run_at !== undefined && !own) || mark.server?.pid !== process.pid) {
            // a step run again waits for its own lease: its clock starts at that lease, not the old run's;
            // and the step is this server's now, so no other server of its owner takes it while it runs
            await this._storage.update(session.session_id, cur => {
                const p = cur?.pending_action;
                if (!cur || cur.stack.length === 0 || p?.frame !== frameIndex || p.state !== stateName)
                    return null;
                const runAt = own && p.run_at !== undefined ? { run_at: p.run_at } : {};
                return {
                    ...cur,
                    pending_action: {
                        frame: p.frame,
                        state: p.state,
                        at: p.at,
                        ...runAt,
                        server: thisServer(),
                    },
                };
            });
        }
        if (own && own.server?.pid !== process.pid)
            await this._storage.update(session.session_id, cur => cur?.running_exec?.frame === frameIndex && cur.running_exec.state === stateName
                ? { ...cur, running_exec: { ...cur.running_exec, server: thisServer() } }
                : null);
        let result;
        // tells the waiting tool call's client the exec is alive (only when it asked for progress)
        const beat = startHeartbeat(currentProgress(), stateName);
        phaseSink.set = beat.setPhase;
        phaseSink.note = beat.setNote;
        if (marked())
            await clearStarved();
        try {
            // A pre-upgrade engine-task sleeper used the old account limit files.
            // Reap it immediately and let the current wait state retry the chain.
            const legacyWait = own &&
                frame.workflow === "engine-task" &&
                codexWait &&
                !retryAt &&
                !session.context.codex_limit_wait;
            const waiting = codexWait ? this._storage.read(session.session_id) : null;
            if (waiting?.codex_retry_requested)
                Engine._stopCodexWait(waiting);
            result =
                savedResult ??
                    (own
                        ? await this._executor.adopt(own, legacyWait ? { ...state, timeout: 0 } : state, execCtx)
                        : null);
            if (!result || (!savedResult && (state.recheck_on_resume || legacyWait))) {
                if (own) {
                    // Keep the action pending, but clear the old group before deleting its
                    // exit code. Recovery and abort use that file to recognize a finished run.
                    const cleared = await this._storage.update(session.session_id, cur => cur?.running_exec?.rc === own.rc ? { ...cur, running_exec: undefined } : null);
                    if (cleared)
                        Executor.discardRun(own);
                }
                if (this._aborting.has(session.session_id))
                    throw new Error(`Session "${session.session_id}" ended while its action state ran (aborting)`);
                if (state.detach) {
                    // a step that is no longer this server's starts no job, as it starts no exec
                    if (execCtx.mayStart())
                        result = await this._detached.launch(session.session_id, state, vars, execCtx, () => this._aborting.has(session.session_id));
                }
                else if (!codexWait || !this._storage.read(session.session_id)?.codex_retry_requested)
                    result = await this._executor.execute(state, vars, execCtx);
            }
            else {
                run = own;
            }
        }
        catch (err) {
            // the step failed in this live server: nothing for a later owner to run again
            await this._storage.update(session.session_id, cur => cur?.pending_action &&
                !cur.suspended_at &&
                cur.context.claude_code_pid === session.context.claude_code_pid
                ? { ...cur, pending_action: undefined }
                : null);
            throw err;
        }
        finally {
            beat.stop();
            if (runAtWrite)
                await runAtWrite;
            if (starvedWrite)
                await starvedWrite;
            if (starvedWrite || marked())
                await clearStarved();
        }
        // its aborted-wait result must not route: the session is another owner's now
        if (refused)
            throw new Error(`Session "${session.session_id}" is no longer this server's to run: its step was not started; the owner that took it over runs it`);
        // An exec can run for seconds, and other writers land meanwhile: a
        // parent's abort cascade (writing the pre-exec copy back would resurrect
        // an abandoned session) or a context_set for this session. Narrows the
        // race to one write's latency; a storage-level compare-and-set would
        // close it.
        const current = this._storage.read(session.session_id);
        const aborting = this._aborting.has(session.session_id);
        if (!current || current.stack.length === 0 || aborting) {
            if (result?.pid)
                killProcessGroup(result.pid);
            if (run)
                Executor.discardRun(run);
            const why = !current ? "deleted" : current.stack.length === 0 ? current.outcome : "aborting";
            throw new Error(`Session "${session.session_id}" ended while its action state ran (${why})`);
        }
        // Suspended, or resumed by another process meanwhile: the run's files stay
        // for whoever resumes it — routing here would race that process.
        if (current.suspended_at ||
            current.context.claude_code_pid !== session.context.claude_code_pid) {
            const why = current.suspended_at
                ? "suspended"
                : `taken over by PID ${current.context.claude_code_pid}`;
            throw new Error(`Session "${session.session_id}" was ${why} while its action state ran; resume() takes its result over`);
        }
        // Determine target state
        const retryRequested = codexWait && current.codex_retry_requested === true;
        if (retryRequested)
            result = { type: "exec", success: true, exit_code: 0, stdout: "", stderr: "" };
        if (!result)
            throw new Error(`Action state "${stateName}" finished without a result`);
        const { target: routedName, detail } = retryRequested
            ? { target: state.on_success, detail: "parent requested Codex retry" }
            : actionRoute(state, result);
        // Apart from the transition cap, an unroutable result is not kept for resume.
        const unroutable = async (err) => {
            if (run)
                Executor.discardRun(run);
            await this._storage.update(session.session_id, cur => cur?.running_exec || cur?.pending_action || cur?.capped_action_result
                ? {
                    ...cur,
                    running_exec: undefined,
                    pending_action: undefined,
                    capped_action_result: undefined,
                }
                : null);
            throw err;
        };
        if (!routedName) {
            return unroutable(new Error(`Action state has no target for result: ${detail}. ` +
                `Configure cases/default or on_success/on_error.`));
        }
        const now = new Date().toISOString();
        // Auto context_set from action state definition (rendered with action result vars).
        // Based on the re-read copy: a context_set that landed during the exec survives.
        const changed = actionContextSet(state, vars, result);
        const setKeys = new Set(Object.keys(changed));
        const ctx = setKeys.size ? { ...current.context, ...changed } : current.context;
        if (changed.codex_brief !== undefined)
            ctx.codex_brief = withParentAnswers(changed.codex_brief, ctx.codex_stage, ctx[KEPT_ANSWERS_KEY]);
        let entered;
        try {
            entered = this._enterTarget({ ...session, context: ctx }, frame, routedName);
        }
        catch (err) {
            return unroutable(err);
        }
        const { name: targetStateName, state: enteredState, visits: targetVisits, exhausted, skipped, } = entered;
        // Check max_transitions
        const wf = this._getWorkflow(session.session_id, frame.workflow);
        const maxTransitions = wf.max_transitions ?? DEFAULT_MAX_TRANSITIONS;
        if (frame.total_transitions >= maxTransitions &&
            !isClosingMove(wf, skipped.length ? targetStateName : routedName)) {
            await this._storage.update(session.session_id, cur => cur
                ? {
                    ...cur,
                    capped_action_result: { frame: frameIndex, state: stateName, result },
                    running_exec: undefined,
                    pending_action: undefined,
                }
                : null);
            if (run)
                Executor.discardRun(run);
            throw new Error(`Max transitions (${maxTransitions}) reached for workflow "${frame.workflow}"`);
        }
        // If entry routing changes the destination, present the state we actually entered.
        const promptTemplate = exhausted || skipped.length
            ? undefined
            : result.success
                ? state.success_prompt
                : state.error_prompt;
        const actionPrompt = promptTemplate
            ? render(promptTemplate, withResult(vars, result))
            : undefined;
        // A host with no shell to run the command in: the reply says so whatever state the exec routes to (a failure
        // terminal with no prompt would answer only "Workflow failed.").
        const shellNote = (status) => result.error === SHELL_MISSING
            ? {
                ...status,
                prompt: [SHELL_MISSING, status.prompt].join(TERMINAL_PROMPT_DIVIDER),
                forcePrompt: true,
            }
            : status;
        const updatedFrame = {
            ...frame,
            current_state: targetStateName,
            ...this._visitsOnEntry(frame, enteredState, targetStateName, targetVisits),
            total_transitions: frame.total_transitions + 1,
        };
        const historyEntry = {
            frame: session.active_frame,
            from: frame.current_state,
            to: targetStateName,
            event: "action",
            detail: [state.detach ? `detached: ${state.detach.result_key}` : detail, exhausted]
                .filter(Boolean)
                .join("; "),
            at: now,
            ...(result.type === "exec" && result.exit_code !== undefined && !state.detach
                ? { exit_code: result.exit_code }
                : {}),
            ...(result.duration_ms !== undefined ? { duration_ms: result.duration_ms } : {}),
            ...(result.wait_ms !== undefined ? { wait_ms: result.wait_ms } : {}),
            ...(result.threads_granted !== undefined ? { threads_granted: result.threads_granted } : {}),
            // The time-model key of a leased step: project (the session cwd's git root) | workflow | state.
            ...(state.resource || state.fanout
                ? { step_key: `${execCtx.project}|${frame.workflow}|${frame.current_state}` }
                : {}),
            ...(result.shards ? { shards: result.shards } : {}),
        };
        const globalKey = `${frame.workflow}:${targetStateName}`;
        const prevGlobal = session.global_state_visits ?? {};
        // Save background PID if applicable
        let bgPids = session.background_pids;
        if (result.pid) {
            bgPids = { ...(bgPids ?? {}), [`${frame.current_state}:${Date.now()}`]: result.pid };
        }
        let updated = this._withEntry({
            ...session,
            context: ctx,
            // set_priority runs outside the session's queue: the level written during the exec wins.
            ...(current.priority ? { priority: current.priority } : {}),
            // so do link_agent and the conversation id a resume stamps
            agent_id: current.agent_id,
            agent_step: current.agent_step,
            linked_agents: current.linked_agents,
            agent_links: current.agent_links,
            claude_session_id: current.claude_session_id,
            pending_pickup_from: current.pending_pickup_from,
            // a job this step started, and the ends written while it ran
            detached_jobs: current.detached_jobs,
            stack: current.stack.map((f, i) => i === session.active_frame ? { ...updatedFrame, dispatcher: f.dispatcher } : f),
            updated_at: now,
            history: [
                ...session.history,
                ...skipHistory(skipped, session.active_frame, now),
                historyEntry,
            ],
            global_state_visits: { ...prevGlobal, [globalKey]: (prevGlobal[globalKey] ?? 0) + 1 },
            last_action_result: result,
            background_pids: bgPids,
            running_exec: undefined,
            pending_action: undefined,
            capped_action_result: undefined,
            ...(codexWait ? { codex_retry_requested: undefined } : {}),
        }, setKeys);
        if (codexWait) {
            const stillWaiting = (cur) => cur?.active_frame === frameIndex &&
                cur.stack[frameIndex]?.current_state === stateName &&
                cur.stack[frameIndex].total_transitions === frame.total_transitions &&
                !this._aborting.has(session.session_id) &&
                !cur.suspended_at &&
                cur.context.claude_code_pid === session.context.claude_code_pid;
            const written = await this._storage.update(session.session_id, cur => stillWaiting(cur) && (cur.codex_retry_requested === true) === retryRequested
                ? updated
                : null);
            if (!written) {
                const latest = this._storage.read(session.session_id);
                if (stillWaiting(latest) && latest.codex_retry_requested && !retryRequested)
                    return this._runActionState(latest, state, taskOps, depth, latest.running_exec);
                if (run && (!latest?.stack.length || this._aborting.has(session.session_id)))
                    Executor.discardRun(run);
                throw new Error(`Session "${session.session_id}" changed while its Codex wait ended`);
            }
        }
        else {
            await this._storage.write(session.session_id, updated);
        }
        if (run)
            Executor.discardRun(run);
        // Check target state
        const targetState = this._resolveState(updated, frame.workflow, targetStateName);
        if (targetState?.terminal) {
            const hasTransitions = targetState.transitions && Object.keys(targetState.transitions).length > 0;
            if (!hasTransitions) {
                const outcome = targetState.outcome === "fail" ? "fail" : "complete";
                return shellNote(await this._popStack(updated, outcome, taskOps));
            }
            updated = { ...updated, soft_terminal: true };
            await this._storage.write(session.session_id, updated);
            return shellNote(this._buildStatus(updated, taskOps, actionPrompt));
        }
        if (this._isSkillGate(targetState)) {
            return this._handleSkillGate(updated, targetState, taskOps, 0, actionPrompt);
        }
        if (targetState?.sub_workflow) {
            return this._pushSubWorkflow(updated, targetState, taskOps);
        }
        // Chain: if target is also an action state, recurse
        if (this._isActionState(targetState)) {
            // A scheduled Codex reset wait separates attempts. The workflow's
            // transition cap still bounds retries, and immediate retries count toward chain depth.
            const nextDepth = scheduledCodexWait && result.success ? 0 : depth + 1;
            return this._executeActionState(updated, targetState, taskOps, nextDepth);
        }
        if (targetState?.human)
            return this._enterHuman(updated, targetState, taskOps, actionPrompt);
        return shellNote(this._buildStatus(updated, taskOps, actionPrompt));
    }
    async _pushSubWorkflow(session, state, taskOps) {
        const subName = canonicalWorkflowName(state.sub_workflow, "a sub_workflow");
        const wf = this._getWorkflow(session.session_id, subName);
        if (session.stack.length >= MAX_STACK_DEPTH) {
            throw new Error(`Max stack depth (${MAX_STACK_DEPTH}) reached — cannot push "${subName}"`);
        }
        const now = new Date().toISOString();
        const dispatcher = wf.dispatcher && dispatcherOn(wf.dispatcher) ? wf.dispatcher : undefined;
        const newFrame = {
            workflow: subName,
            current_state: wf.initial,
            state_visits: {},
            total_transitions: 0,
        };
        const active_frame = session.stack.length;
        const pending = { ...session, stack: [...session.stack, newFrame], active_frame };
        const target = this._enterTarget(pending, newFrame, wf.initial);
        const enteredFrame = {
            ...newFrame,
            current_state: target.name,
            ...this._visitsOnEntry(newFrame, target.state, target.name, target.visits),
            ...(dispatcher
                ? {
                    dispatcher: {
                        call: this._dispatcherCall(session, dispatcher),
                        after: dispatcher.after,
                    },
                }
                : {}),
        };
        const globalKey = `${subName}:${target.name}`;
        const prevGlobal = session.global_state_visits ?? {};
        const updated = {
            ...pending,
            stack: [...session.stack, enteredFrame],
            updated_at: now,
            history: [
                ...session.history,
                ...skipHistory(target.skipped, active_frame, now),
                { frame: active_frame, event: "push", workflow: subName, to: target.name, at: now },
            ],
            global_state_visits: { ...prevGlobal, [globalKey]: (prevGlobal[globalKey] ?? 0) + 1 },
        };
        const modelled = this._withModel(updated, undefined, wf.model_table !== undefined);
        const entered = this._withDispatchWake(this._withResume(modelled));
        await this._storage.write(session.session_id, entered);
        return this._enterInitial(entered, subName, target.name, taskOps ?? [], target.skipped.length > 0);
    }
    /**
     * Pop after entering a hard terminal state. Renders the terminal state's
     * prompt (if any) and prepends it to the resulting status prompt so final
     * instructions (report contracts, push steps) are not discarded — both on
     * pop-to-parent and on root completion.
     */
    async _popStack(session, outcome, taskOps) {
        session = this.migrateNestedDispatcher(session);
        const frame = session.stack[session.active_frame];
        const terminalState = this._resolveState(session, frame.workflow, frame.current_state);
        const report = outcome === "complete" && terminalState?.prompt?.includes("{{landed_report}}")
            ? this._landedReport(session)
            : undefined;
        const terminalPrompt = terminalState?.prompt
            ? render(terminalState.prompt, Object.assign(this._buildTemplateVars(session), {
                landed_report: report ?? "No landed SHA is recorded on this task's queue line.",
            }))
            : undefined;
        // A root close or stop decision survives cleanup transitions until an in-place retry clears it.
        const mark = terminalState?.queue_mark ??
            (session.active_frame === 0 && session.fail_queue_on_terminal ? "failed" : undefined);
        const queueNote = await this._markQueueLine(session, mark, frame.current_state);
        if (queueNote)
            session = {
                ...session,
                history: [
                    ...session.history,
                    {
                        frame: session.active_frame,
                        event: "queue_mark_skipped",
                        detail: queueNote,
                        at: session.updated_at,
                    },
                ],
            };
        const result = await this._popStackCore(session, outcome, taskOps, report);
        if (!terminalPrompt && !queueNote)
            return result;
        // Parked (pending_pop): the status already shows the terminal state's own
        // prompt — prepending would duplicate it. The retry re-enters this wrapper.
        if (this._storage.read(session.session_id)?.pending_pop)
            return result;
        return {
            ...result,
            prompt: [terminalPrompt, queueNote, result.prompt]
                .filter(Boolean)
                .join(TERMINAL_PROMPT_DIVIDER),
            // The terminal prompt is new information even when the parent state is
            // a revisit — bypass the revisit compression in the tool formatter.
            forcePrompt: true,
        };
    }
    /** Render the queue's recorded land, including for a task already archived during cleanup. */
    _landedReport(session) {
        const { task, queue_file: file, lessons_out: summary, land_decision_file: decision, } = session.context;
        if (typeof task !== "string" || typeof file !== "string")
            return undefined;
        let sha;
        try {
            const line = readQueue(file).lines.find(l => l.id === task) ??
                readQueue(archivePath(file)).lines.find(l => l.id === task);
            if (line?.status === "done" &&
                (!line.meta.claim_session || line.meta.claim_session === session.session_id))
                sha = landedShaOf(line);
        }
        catch {
            // A missing or unreadable queue must not prevent a terminal state from completing.
        }
        if (!sha)
            return undefined;
        const frame = session.stack[session.active_frame];
        const { tokens_worker: worker, tokens_review: review } = session.context;
        const tokens = (value) => typeof value === "number" || (typeof value === "string" && value.trim()) ? value : 0;
        const rounds = this._taskAttemptVisits(frame).work ?? 0;
        const lessons = typeof summary === "string" ? summary.trim() : "";
        const decided = typeof decision === "string" && decision ? ` decided=${decision}` : "";
        return `LANDED ${sha} task=${task} tokens worker=${tokens(worker)} review=${tokens(review)} rounds=${rounds} ${lessons || "lessons=not run"}${decided}`;
    }
    /**
     * A terminal mark (declared by the state or supplied by the close fallback): a still-running line owned by this session goes to
     * `failed` / `released` (a mark that leaves `running` also ends a temporary window set until it). Never
     * throws: a missing queue or line must not keep the session from ending.
     */
    async _markQueueLine(session, mark, ended) {
        const file = session.context.queue_file;
        const task = session.context.task;
        if (mark === undefined || typeof file !== "string" || typeof task !== "string")
            return;
        try {
            const reason = session.context.fail_note;
            const note = typeof reason === "string" && reason.trim() ? reason.trim() : "the pipeline made no mark";
            const result = await markQueue(file, task, mark, `ended ${ended}: ${note}`, {
                ifRunning: true,
                from: "engine",
                session: this._queueSession(session, file, task),
            });
            if (result.otherSession)
                return `Skipped the terminal queue mark for ${task}: session ${result.otherSession} owns the line.`;
        }
        catch {
            // no queue file, no such line, a held lock: the end of the session stands
        }
    }
    /** Find the most recent session for a queue and task saved before queue claims were recorded. */
    _legacyQueueOwner(file, task) {
        const canonical = fs.realpathSync(file);
        let owner;
        for (const candidate of this._storage.readAll()) {
            const other = candidate.context.queue_file;
            if (candidate.context.task !== task || typeof other !== "string")
                continue;
            if (owner && candidate.started_at <= owner.started_at)
                continue;
            try {
                if (fs.realpathSync(other) === canonical)
                    owner = candidate;
            }
            catch {
                // A session of a removed queue cannot own this line.
            }
        }
        return owner?.session_id;
    }
    _queueSession(session, file, task) {
        return { id: session.session_id, legacyOwner: () => this._legacyQueueOwner(file, task) };
    }
    async _claimTask(session, previous) {
        const { queue_file: file, task } = session.context;
        if (typeof file === "string" &&
            typeof task === "string" &&
            (file !== previous?.context.queue_file || task !== previous?.context.task))
            await claimQueueLine(file, task, session.session_id);
    }
    /** Explain how to reuse the current task session after queue_mark retries its line. */
    queueRetryNote(file, task) {
        try {
            const line = readQueue(file).lines.find(l => l.id === task);
            if (line?.status !== "running")
                return "";
            const id = line.meta.claim_session || this._legacyQueueOwner(file, task);
            const session = id && this._storage.read(id);
            if (!session || session.active_frame !== 0 || session.stack[0].current_state !== "blocked")
                return "";
            const frame = session.stack[0];
            const retry = this._resolveState(session, frame.workflow, "blocked")?.transitions?.retry;
            if (retry !== this._getWorkflow(session.session_id, frame.workflow).initial)
                return "";
            return `\nSession ${session.session_id} is at blocked. Reuse it with transition({session_id: "${session.session_id}", transition: "retry"}).`;
        }
        catch {
            // The queue mark succeeded even if its session cannot be inspected.
            return "";
        }
    }
    async _popStackCore(session, outcome, taskOps, report) {
        const now = new Date().toISOString();
        if (session.stack.length <= 1) {
            // Guard: block completion if child sessions are still active
            const activeChildren = this._getActiveChildren(session.session_id);
            if (activeChildren.length > 0) {
                const parked = {
                    ...session,
                    pending_pop: { outcome },
                    updated_at: now,
                };
                await this._storage.write(session.session_id, parked);
                throw new Error(this._formatChildrenBlockError(session.session_id, activeChildren));
            }
            // Top-level workflow ended: a failure terminal keeps its outcome
            const updated = {
                ...session,
                stack: [],
                active_frame: -1,
                updated_at: now,
                history: [...session.history, { frame: 0, event: outcome, at: now }],
                outcome: outcome === "fail" ? "failed" : "completed",
            };
            await this._storage.write(session.session_id, updated);
            await this._endHuman(session, outcome);
            await this._finalize(updated);
            await this._cascadeAbandonChildren(session.session_id);
            const recorded = outcome === "complete" && (await this._dropEndedTask(updated, report));
            await this._noteEnd(updated, session.stack[session.active_frame]?.current_state ?? "", outcome === "complete" ? report : undefined).catch(() => undefined);
            this._pruneTerminal();
            const result = this._buildStatus(updated, taskOps);
            return recorded
                ? {
                    ...result,
                    prompt: `The engine saved the LANDED line for the dispatcher. Send it as a RECORDED LAND report.\n\n${result.prompt}`,
                }
                : result;
        }
        // Pop current frame, return to parent
        const newStack = session.stack.slice(0, -1);
        const parentIdx = newStack.length - 1;
        const parentFrame = newStack[parentIdx];
        const parentWf = this._getWorkflow(session.session_id, parentFrame.workflow);
        const parentState = this._resolveState(session, parentFrame.workflow, parentFrame.current_state);
        // Determine next state in parent
        const requested = outcome === "complete" ? parentState?.on_complete : parentState?.on_fail;
        if (!requested) {
            // Parent doesn't have on_complete/on_fail yet — park as pending_pop.
            // modify can add it later, which will retry the pop.
            const parked = {
                ...session,
                pending_pop: { outcome },
                updated_at: now,
            };
            await this._storage.write(session.session_id, parked);
            return this._buildStatus(parked, taskOps);
        }
        const { name: nextStateName, state: nextState, visits: nextVisits, skipped, } = this._enterTarget({ ...session, stack: newStack, active_frame: parentIdx }, parentFrame, requested, false);
        const updatedParent = {
            ...parentFrame,
            current_state: nextStateName,
            ...this._visitsOnEntry(parentFrame, nextState, nextStateName, nextVisits),
            total_transitions: parentFrame.total_transitions + 1,
        };
        newStack[parentIdx] = updatedParent;
        const globalKey = `${parentFrame.workflow}:${nextStateName}`;
        const prevGlobal = session.global_state_visits ?? {};
        const context = { ...session.context };
        if (session.stack[session.active_frame].dispatcher) {
            delete context[REPLACED_KEY];
            delete context[REBOUND_KEY];
            delete context[LANDED_REPORTS_KEY];
            delete context[WAKE_OWED_KEY];
            delete context[SLOT_OWED_KEY];
        }
        const childWf = this._getWorkflow(session.session_id, session.stack[session.active_frame].workflow);
        const updated = this._withEntry({
            ...session,
            context,
            stack: newStack,
            active_frame: parentIdx,
            updated_at: now,
            history: [
                ...session.history,
                { frame: session.active_frame, event: "pop", at: now },
                ...skipHistory(skipped, parentIdx, now),
                {
                    frame: parentIdx,
                    from: parentFrame.current_state,
                    to: nextStateName,
                    via: `on_${outcome}`,
                    at: now,
                },
            ],
            global_state_visits: { ...prevGlobal, [globalKey]: (prevGlobal[globalKey] ?? 0) + 1 },
        }, undefined, childWf.model_table !== undefined);
        await this._storage.write(session.session_id, updated);
        // Check if the new parent state is also a sub_workflow or terminal
        if (nextState?.terminal) {
            const hasTransitions = nextState.transitions && Object.keys(nextState.transitions).length > 0;
            if (!hasTransitions) {
                // Pre-check: if recursive pop would reach top-level, guard children
                if (updated.stack.length === 1) {
                    const activeChildren = this._getActiveChildren(session.session_id);
                    if (activeChildren.length > 0) {
                        const nextOutcome = nextState.outcome === "fail" ? "fail" : "complete";
                        const parked = {
                            ...updated,
                            pending_pop: { outcome: nextOutcome },
                            updated_at: now,
                        };
                        await this._storage.write(session.session_id, parked);
                        throw new Error(this._formatChildrenBlockError(session.session_id, activeChildren));
                    }
                }
                const nextOutcome = nextState.outcome === "fail" ? "fail" : "complete";
                return this._popStack(updated, nextOutcome, taskOps);
            }
            // Soft terminal in parent after pop
            const softUpdated = { ...updated, soft_terminal: true };
            await this._storage.write(session.session_id, softUpdated);
            return this._buildStatus(softUpdated, taskOps);
        }
        if (this._isSkillGate(nextState)) {
            return this._handleSkillGate(updated, nextState, taskOps ?? []);
        }
        if (nextState?.sub_workflow) {
            return this._pushSubWorkflow(updated, nextState, taskOps);
        }
        if (this._isActionState(nextState)) {
            return this._executeActionState(updated, nextState, taskOps ?? []);
        }
        return this._buildStatus(updated, taskOps);
    }
    _formatChildrenBlockError(parentSessionId, activeChildren) {
        const children = activeChildren ?? this._getActiveChildren(parentSessionId);
        const details = children
            .map(c => {
            const f = c.stack[c.active_frame];
            return `  - ${c.session_id}: ${f.workflow} @ ${f.current_state} (${f.total_transitions} transitions)`;
        })
            .join("\n");
        return (`Cannot complete: ${children.length} child session(s) still active:\n${details}\n` +
            `Abort them via abort or investigate why they didn't finish.`);
    }
    _getActiveChildren(parentSessionId) {
        return this._storage
            .readAll()
            .filter(s => s.parent_session_id === parentSessionId && s.stack.length > 0);
    }
    async _cascadeAbandonChildren(parentSessionId) {
        const now = new Date().toISOString();
        const children = this._getActiveChildren(parentSessionId);
        for (const child of children) {
            this._aborting.add(child.session_id);
            this._killSessionProcesses(child);
            const updated = {
                ...child,
                stack: [],
                active_frame: -1,
                updated_at: now,
                history: [
                    ...child.history,
                    { frame: child.active_frame, event: "cascade_abandon", at: now },
                ],
                outcome: "abandoned",
                running_exec: undefined,
                pending_action: undefined,
                codex_retry_requested: undefined,
            };
            await this._storage.write(child.session_id, updated);
            await this._detached.settle(child.session_id);
            await this._endHuman(child, "cascade_abandon");
            await this._finalize(updated);
            await this._cascadeAbandonChildren(child.session_id);
        }
    }
    /**
     * A session just ended (its final state is written): drop its cached
     * snapshot and append its ledger line. A ledger failure never fails the end.
     */
    async _finalize(session) {
        this._snapshots.delete(session.session_id);
        this._settingsTables.delete(session.session_id);
        this._aborting.delete(session.session_id);
        // one line at a time: a task line's parent stretch starts where the line before it ended
        const before = this._ledgerTurn;
        const turn = (async () => {
            await before;
            try {
                const entry = ledgerEntry(session, this._spendOf(session));
                await this._storage.appendLedger(this._withParentSpend(session, entry));
            }
            catch (err) {
                console.error(`Ledger append failed for ${session.session_id}:`, err);
            }
        })();
        this._ledgerTurn = turn;
        await turn;
    }
    /** A task's line also records what the top-level conversation spent in its own turns since the ledger's latest line for it; never throws. */
    _withParentSpend(session, entry) {
        const conversation = session.claude_session_id;
        if (entry.task === undefined || !conversation)
            return entry;
        try {
            const parent = measureParentSpend(conversation, session.started_at, session.updated_at, this._storage.readLedger());
            return parent ? { ...entry, parent_spend: parent } : entry;
        }
        catch (err) {
            console.error(`Parent spend of ${session.session_id} not measured:`, err);
            return entry;
        }
    }
    /** The real spend of an ended session's agents (itself and its descendants); never throws. */
    _spendOf(session) {
        try {
            const tree = subtreeOf(session, this._storage.readAll());
            return measureSpend(tree, session.started_at, session.updated_at);
        }
        catch (err) {
            console.error(`Spend of ${session.session_id} not measured:`, err);
            return undefined;
        }
    }
    /** The ledger's estimate of a leased step's run, read by the requester (never under the pool lock). */
    _estimate(session, state) {
        const stateDir = this._options.stateDir;
        if (!stateDir || !state.resource || state.fanout)
            return {};
        const frame = session.stack[session.active_frame];
        const cwd = typeof session.context.cwd === "string" ? session.context.cwd : process.cwd();
        const key = `${projectRoot(cwd)}|${frame.workflow}|${frame.current_state}`;
        this._estimates ??= new Estimates(path.join(stateDir, LEDGER_FILE));
        const estimates = this._estimates;
        return {
            estimate: threads => estimates.lookup(key, threads),
            // a history that cannot cover the range still hands over the sizes it has: the pool takes the lease's end from them
            estimateCurve: (min, max) => estimates.curve(key, min, max) ?? estimates.known(key),
        };
    }
    _execContext(session) {
        const cwd = typeof session.context.cwd === "string" ? session.context.cwd : undefined;
        const frame = session.stack[session.active_frame];
        return {
            sessionId: session.session_id,
            parentSessionId: session.parent_session_id,
            rootSessionId: rootSessionIdOf(session),
            cwd,
            level: session.priority ?? DEFAULT_PRIORITY_LEVEL,
            taskOffset: session.task_offset,
            project: projectRoot(cwd ?? process.cwd()),
            step: `${frame.workflow}/${frame.current_state}`,
            agentContext: () => agentContextOf(session),
        };
    }
    /**
     * Cap retained terminal sessions so the state dir keeps only the most
     * recent few for history. Call once after a finalize + its cascade, not
     * per child — a full STATE_DIR scan per child is quadratic.
     */
    _pruneTerminal() {
        this._storage.pruneTerminal(KEEP_TERMINAL_SESSIONS);
    }
    _getProjectWorkflows(sessionId) {
        const snapshot = this._snapshots.get(sessionId);
        const workflows = snapshot ?? this._loader.getAll();
        const result = [];
        for (const [name, wf] of workflows) {
            if (!Engine.GLOBAL_WORKFLOWS.has(name))
                result.push({ name, description: wf.description });
        }
        return result.sort((a, b) => a.name.localeCompare(b.name));
    }
    _getWorkflow(sessionId, name) {
        // Try snapshot first, fallback to loader. No snapshot (a session this server neither started nor
        // resumed) and a project of its own: that project's workflows become its snapshot.
        let snapshot = this._snapshots.get(sessionId);
        if (!snapshot) {
            const session = this._storage.read(sessionId);
            const own = session ? this._projectLoaderAt(Engine._cwdOf(session)) : undefined;
            if (own)
                this._snapshots.set(sessionId, (snapshot = this._overlay(own)));
        }
        const wf = snapshot?.get(name) ?? this._loader.get(name);
        if (!wf) {
            const session = this._storage.read(sessionId);
            const broken = this.brokenNote(name, session ? Engine._cwdOf(session) : undefined);
            throw new Error(broken ? `Workflow "${name}" failed to load: ${broken}` : `Workflow "${name}" not found`);
        }
        return wf;
    }
    /**
     * The workflows a session started in `cwd` sees: the server's, with the workflows the project of
     * `cwd` defines itself laid over them by name — when that project (a worktree counts as its main
     * checkout) has a `.claude/workflows/` that is neither the server's project tier nor its global one.
     */
    _workflowsAt(cwd) {
        const own = this._projectLoaderAt(cwd);
        return own ? this._overlay(own) : this._loader.getAll();
    }
    /**
     * Why the project's own file of `workflow` (or any project file, with no name) is not what a session
     * runs: it declares exec/fetch states and its project is not trusted. Empty when nothing was left out.
     */
    untrustedNote(workflow, cwd) {
        const own = this._projectLoaderAt(cwd);
        return [this._loader, ...(own ? [own] : [])]
            .map(l => l.untrustedNote(workflow))
            .filter(n => n !== "")
            .join(" ");
    }
    /**
     * Why a start of `workflow` in `cwd` must be refused: two files define it in the tier that would
     * serve it, and running either (or the bundled one) would be a silent guess.
     */
    clashNote(workflow, cwd) {
        const own = this._projectLoaderAt(cwd);
        const mine = own?.clashNote(workflow) ?? "";
        if (mine !== "" || own?.projectWorkflows().has(workflow))
            return mine;
        return this._loader.clashNote(workflow);
    }
    /** The workflow files a session in `cwd` reads that still use the entry workflow's old name. */
    legacyUses(cwd) {
        const own = this._projectLoaderAt(cwd);
        const uses = [this._loader, ...(own ? [own] : [])].flatMap(l => l.legacyUses());
        return [...new Map(uses.map(u => [u.file, u])).values()];
    }
    /** The load failures of the files that define `workflow` (every failed file with no name), the loader's own reason each. */
    brokenNote(workflow, cwd) {
        const own = this._projectLoaderAt(cwd);
        const lines = [this._loader, ...(own ? [own] : [])].flatMap(l => l.brokenNote(workflow).split("\n"));
        return [...new Set(lines.filter(n => n !== ""))].join("\n");
    }
    _overlay(own) {
        const all = this._loader.getAll();
        for (const [name, wf] of own.projectWorkflows())
            all.set(name, wf);
        return all;
    }
    /** `Loader.diskStages` of the loader `_workflowsAt(cwd)` takes `name` from. */
    _diskStages(cwd, name) {
        const own = this._projectLoaderAt(cwd);
        return (own?.projectWorkflows().has(name) ? own : this._loader).diskStages(name);
    }
    /** The loader of `cwd`'s project when it has workflows of its own the server does not load. */
    _projectLoaderAt(cwd) {
        if (cwd === undefined)
            return undefined;
        const dir = path.join(projectRoot(cwd), ".claude", "workflows");
        if (dir === this._loader.projectDir || dir === this._loader.globalDir)
            return undefined;
        return fs.existsSync(dir) ? this._loader.forProject(dir) : undefined;
    }
    static _cwdOf(session) {
        return typeof session.context.cwd === "string" ? session.context.cwd : undefined;
    }
    _resolveState(session, workflowName, stateName) {
        // Check added states first (they may not exist in base YAML)
        const overrides = session.overrides?.[workflowName];
        if (overrides?.add_states?.[stateName]) {
            return Engine._noActionFromOverlay(stateName, overrides.add_states[stateName]);
        }
        const wf = this._getWorkflow(session.session_id, workflowName);
        const base = wf.states[stateName];
        if (!base)
            return undefined;
        // Apply overrides
        if (!overrides)
            return base;
        // Check modified states
        const mods = overrides.modify_states?.[stateName];
        if (!mods) {
            // Apply transition overrides
            return this._applyTransitionOverrides(base, workflowName, stateName, overrides);
        }
        const merged = Engine._noActionFromOverlay(stateName, { ...base, ...mods }, base);
        return this._applyTransitionOverrides(merged, workflowName, stateName, overrides);
    }
    /**
     * A session's overlay (`modify`) never brings an exec/fetch state or a human wait's `stop` or `resume`, nor changes what one runs, whatever
     * its stored file says: the command would run with no one's approval. A state the workflow itself
     * defines as an action state (`base`) keeps what it runs; its routing may still be overlaid.
     */
    static _noActionFromOverlay(stateName, state, base) {
        if (!runsCommand(state))
            return state;
        const runs = (d) => JSON.stringify([
            d?.type,
            d?.human?.stop,
            d?.human?.resume,
            d?.command,
            d?.cwd,
            d?.env,
            d?.fanout,
            d?.url,
            d?.method,
            d?.headers,
            d?.body,
        ]);
        if (base === undefined || runs(state) !== runs(base))
            throw new Error(actionStateRefusal(`State "${stateName}"`));
        return state;
    }
    _applyTransitionOverrides(state, _workflowName, stateName, overrides) {
        let transitions = { ...(state.transitions ?? {}) };
        // Add transitions
        if (overrides.add_transitions) {
            for (const t of overrides.add_transitions) {
                if (t.from === stateName)
                    transitions[t.name] = t.to;
            }
        }
        // Remove transitions
        if (overrides.remove_transitions) {
            for (const t of overrides.remove_transitions) {
                if (t.from === stateName)
                    delete transitions[t.name];
            }
        }
        return { ...state, transitions };
    }
    /** What a session sitting in an action state is doing there: an action state has no prompt of its own. */
    _actionNote(session, state) {
        const frame = session.stack[session.active_frame];
        const head = `[${state.type} state "${frame.current_state}"`;
        if (this._inFlight.has(session.session_id))
            return `${head}: running in this server — its result moves the session on]`;
        const here = (at) => at?.frame === session.active_frame && at.state === frame.current_state;
        const owner = session.context.claude_code_pid;
        if (here(session.pending_action) && session.pending_action?.chain_paused)
            return chainPausedNote(frame.current_state);
        if (here(session.running_exec) || here(session.pending_action)) {
            const server = here(session.running_exec)
                ? session.running_exec?.server
                : session.pending_action?.server;
            if (!session.suspended_at && otherServerAlive(server))
                return `${head}: running in another server of this owner (server PID ${server.pid})]`;
            if (!session.suspended_at &&
                typeof owner === "number" &&
                owner !== ownerPid() &&
                ownerAlive(session.context))
                return `${head}: running in PID ${owner}]`;
            return `${head}: begun by a server that is gone — ${session.suspended_at ? "resume()" : "status() / transition() of this session"} takes it over or runs it again]`;
        }
        return `${head}: not running — its last run was not routed; status() or transition() runs it again]`;
    }
    _capWarning(session, frame) {
        const wf = this._getWorkflow(session.session_id, frame.workflow);
        const max = wf.max_transitions ?? DEFAULT_MAX_TRANSITIONS;
        const left = max - frame.total_transitions;
        if (left > max * 0.05)
            return undefined;
        if (this._resolveState(session, frame.workflow, frame.current_state)?.terminal)
            return undefined;
        return (`${frame.total_transitions} of ${max} transitions used in "${frame.workflow}"` +
            (left > 0 ? `, ${left} left` : `, none left`) +
            `. At the cap only a move that closes the run (into a terminal, or a state that leads on to one without a way back) is accepted: ` +
            `end the run cleanly now (a stop / report route), or raise max_transitions in the workflow file and call resume() on this session.`);
    }
    _buildStatus(session, taskOps, actionPrompt) {
        session = this.migrateNestedDispatcher(session);
        const parent = session.parent_session_id && typeof session.context.task === "string"
            ? this._storage.read(session.parent_session_id)
            : null;
        // Read the current link even when replacement races a task's terminal write.
        const dispatcherAgent = parent && dispatcherHandoffOf(parent)?.agent_id;
        const context = { ...session.context };
        if (dispatcherAgent)
            context[DISPATCHER_AGENT_KEY] = dispatcherAgent;
        else if (parent)
            delete context[DISPATCHER_AGENT_KEY];
        if (session.stack.length === 0) {
            const outcome = session.outcome ?? "completed";
            const msg = `Workflow ${outcome}.`;
            const stateName = `(${outcome})`;
            return {
                sessionId: session.session_id,
                stack: [],
                activeFrame: -1,
                currentState: { prompt: msg, terminal: true },
                currentStateName: stateName,
                currentWorkflow: "(none)",
                availableTransitions: {},
                prompt: msg,
                history: session.history,
                context,
                taskOps: taskOps ?? [],
                visitCount: 0,
            };
        }
        const frame = session.stack[session.active_frame];
        const state = this._resolveState(session, frame.workflow, frame.current_state);
        const vars = this._buildTemplateVars(session);
        const rawPrompt = actionPrompt ??
            state?.prompt ??
            (this._isActionState(state)
                ? this._actionNote(session, state)
                : `[sub_workflow: ${state?.sub_workflow ?? "unknown"}]`);
        if (state?.terminal && rawPrompt.includes("{{landed_report}}"))
            vars.landed_report =
                this._landedReport(session) ?? "No landed SHA is recorded on this task's queue line.";
        let prompt = render(rawPrompt, vars);
        const wait = state?.human ? liveHumanWait(session) : undefined;
        if (wait !== undefined) {
            const a = wait.answer;
            const passes = a !== undefined && (state.human.passes ?? [a.route]).includes(a.route);
            const movedTo = passes ? this._movedTo(session, state.human.moved, wait) : undefined;
            prompt += `\n\n${humanWaitBlock(session, wait, answerKeyOf(state.human), movedTo)}`;
        }
        if (state?.include_workflows) {
            const projectWorkflows = this._getProjectWorkflows(session.session_id);
            if (projectWorkflows.length > 0) {
                prompt +=
                    "\n\nAvailable workflows:\n" +
                        projectWorkflows
                            .map(w => `- ${w.name} — ${w.description ?? "(no description)"}`)
                            .join("\n");
            }
        }
        const currentTaskOps = [...(taskOps ?? [])];
        if (state?.task) {
            currentTaskOps.push({ action: "create", subject: state.task });
        }
        const dispatcher = this._activeDispatcher(session);
        const agent = dispatcher && dispatcherHandoffOf(session)?.agent_id;
        const dispatcherHandoff = dispatcher && !agent && ["report", "collect", "dispatch"].includes(frame.current_state)
            ? dispatcher.call
            : undefined;
        return {
            sessionId: session.session_id,
            stack: session.stack,
            activeFrame: session.active_frame,
            currentState: state ?? { prompt: "Unknown state" },
            currentStateName: frame.current_state,
            currentWorkflow: frame.workflow,
            availableTransitions: state?.transitions ?? {},
            prompt,
            history: session.history,
            context: dispatcher
                ? {
                    ...session.context,
                    [DISPATCHER_CALL_KEY]: dispatcher.call,
                    ...(agent ? { [DISPATCHER_AGENT_KEY]: agent } : {}),
                }
                : context,
            taskOps: currentTaskOps,
            visitCount: session.global_state_visits?.[`${frame.workflow}:${frame.current_state}`] ??
                frame.state_visits[frame.current_state] ??
                0,
            // a human wait's block (the answer, or what to do without one) is new on every visit
            forcePrompt: actionPrompt !== undefined ||
                wait !== undefined ||
                (frame.task_retry_base !== undefined &&
                    frame.state_visits[frame.current_state] ===
                        (frame.task_retry_base[frame.current_state] ?? 0) + 1),
            capWarning: this._capWarning(session, frame),
            codexStages: codexStagesLine(session.context),
            revisitPrompt: state?.revisit_prompt === undefined ? undefined : render(state.revisit_prompt, vars),
            signalNotices: signalNoticeLines(state?.signal_vars ?? (frame.current_state === "work" ? WORK_SIGNAL_VARS : undefined), vars),
            dispatcherHandoff,
        };
    }
}
