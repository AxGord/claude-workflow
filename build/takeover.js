import { OWNER_START_KEY, ownerAlive, processStart } from "./process.js";
import { Executor } from "./executor.js";
import { currentStep, listedStanding } from "./agent-link.js";
import { DISPATCHER_AFTER_KEY, DISPATCHER_CALL_KEY, DRIVER_CALL_KEY, MODULE_DISPATCHER_ID, } from "./driver.js";
export const RESUME_TOOL = "mcp__plugin_workflow_wf__resume";
export const STATUS_TOOL = "mcp__plugin_workflow_wf__status";
/** `workflow @ state` of an active session. */
export function where(s) {
    const f = s.stack[s.active_frame];
    return `${f.workflow} @ ${f.current_state}`;
}
/** The session and its active descendants, parents first. */
export function activeSubtree(storage, sessionId) {
    const children = new Map();
    for (const s of storage.readWhere(h => h.live && h.parent !== undefined)) {
        const parent = s.parent_session_id;
        const list = children.get(parent) ?? [];
        list.push(s.session_id);
        children.set(parent, list);
    }
    const ids = [sessionId];
    for (let i = 0; i < ids.length; i++)
        ids.push(...(children.get(ids[i]) ?? []));
    return ids;
}
/** ` (started <time>)` of the owner a session records, empty when it records none. */
function ownedSince(context) {
    const start = context[OWNER_START_KEY];
    return typeof start === "string" && start !== "" ? ` (started ${start})` : "";
}
/**
 * Hand `rootId` and its active descendants to `owner`, each under its own
 * file lock (`Storage.update`) — except a descendant another live process
 * runs unsuspended (`owner.force` takes that one too). `root`: only the root's suspension is cleared —
 * each descendant waits for its agent's `resume`. `tree`: every suspension in
 * the sub-tree is cleared, so the agents continue their sessions as they are.
 * A restart pickup saves the conversation handover in the state directory and
 * keeps a retry marker on the root until all descendant writes finish.
 * Returns the ids written.
 */
export async function takeOver(storage, rootId, owner, at, scope, migrateNestedDispatcher, canTakeRoot, pickupFrom, resumeHuman) {
    const written = [];
    const ownerStart = processStart(owner.pid);
    for (const id of activeSubtree(storage, rootId)) {
        const change = (cur) => {
            if (!cur || cur.stack.length === 0)
                return null;
            if (id === rootId && canTakeRoot && !canTakeRoot(cur))
                return null;
            // a descendant another live process runs is that process's, not part of the handover
            const held = cur.context.claude_code_pid;
            const heldLive = typeof held === "number" && held !== owner.pid && ownerAlive(cur.context);
            if (id !== rootId && !cur.suspended_at && heldLive && !owner.force)
                return null;
            const session = migrateNestedDispatcher?.(cur) ?? cur;
            const forcedFrom = owner.force && heldLive ? held : undefined;
            const wake = scope === "tree" || id === rootId;
            const restamp = wake && !!owner.claudeSessionId && cur.claude_session_id !== owner.claudeSessionId;
            const pendingFrom = pickupFrom === undefined ? undefined : (cur.pending_pickup_from ?? pickupFrom);
            // the same PID recorded under another start time is a recycled number: the new owner re-stamps it
            const recycled = ownerStart !== undefined &&
                typeof cur.context[OWNER_START_KEY] === "string" &&
                cur.context[OWNER_START_KEY] !== ownerStart;
            if (session === cur &&
                cur.context.claude_code_pid === owner.pid &&
                !(wake && cur.suspended_at) &&
                !restamp &&
                !recycled &&
                (id !== rootId || cur.pending_pickup_from === pendingFrom) &&
                forcedFrom === undefined)
                return id === rootId && pickupFrom !== undefined ? cur : null;
            const kept = { ...session.context };
            delete kept[OWNER_START_KEY];
            const picked = wake && resumeHuman ? resumeHuman(session) : session;
            return {
                ...picked,
                context: {
                    ...kept,
                    claude_code_pid: owner.pid,
                    ...(ownerStart === undefined ? {} : { [OWNER_START_KEY]: ownerStart }),
                },
                ...(wake && owner.claudeSessionId ? { claude_session_id: owner.claudeSessionId } : {}),
                ...(id === rootId ? { pending_pickup_from: pendingFrom } : {}),
                ...(wake ? { suspended_at: undefined } : {}),
                updated_at: at,
                history: [
                    ...cur.history,
                    ...(wake && cur.suspended_at ? [{ frame: cur.active_frame, event: "resume", at }] : []),
                    ...(forcedFrom === undefined
                        ? []
                        : [
                            {
                                frame: cur.active_frame,
                                event: "takeover",
                                at,
                                detail: `forced: owner PID ${forcedFrom} looked alive${ownedSince(cur.context)}; taken over by PID ${owner.pid}`,
                            },
                        ]),
                ],
            };
        };
        const set = await storage.update(id, change, id === rootId && pickupFrom !== undefined);
        if (set)
            written.push(id);
        else if (id === rootId && canTakeRoot)
            break;
    }
    return written;
}
export class PickupFailure extends Error {
    completed;
    constructor(completed, cause) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
        this.completed = completed;
    }
}
/** Restamp only active sessions still owned by this process and conversation. */
export async function restampConversation(storage, from, to, pid) {
    for (const session of storage.readAll()) {
        await storage.update(session.session_id, cur => {
            if (!cur?.stack.length ||
                cur.context.claude_code_pid !== pid ||
                cur.claude_session_id !== from)
                return null;
            return { ...cur, claude_session_id: to };
        }, true);
    }
}
/**
 * A resumed conversation picks up its own sessions: those stamped with its id
 * and left suspended (SessionEnd) or owned by a dead process (a crash), with
 * their whole sub-trees. Each pickup writes the new conversation and process
 * together. A session another live process runs is left alone.
 * Returns the picked-up roots as stored afterwards.
 */
export async function pickUpConversation(storage, resumedConversation, pid, at, ownerId = resumedConversation, migrateNestedDispatcher, resumeHuman) {
    const { sessions: all, conversations } = await storage.pickupSnapshot(resumedConversation);
    const canPickUp = (s) => {
        if (!(s.stack?.length > 0))
            return false;
        const currentMatches = !!s.claude_session_id && conversations.has(s.claude_session_id);
        const from = s.pending_pickup_from;
        if (!currentMatches && !(from !== undefined && conversations.has(from)))
            return false;
        if (s.suspended_at)
            return true;
        const owner = s.context.claude_code_pid;
        if (from !== undefined && owner === pid && s.claude_session_id === ownerId)
            return true;
        return typeof owner === "number" && !ownerAlive(s.context);
    };
    // a session with an active parent is that parent's to hand over — e.g. the
    // child an explicit resume() left suspended under a parent another process runs
    const activeIds = new Set(all.filter(s => s.stack?.length > 0).map(s => s.session_id));
    const roots = [];
    for (const root of all) {
        if (root.parent_session_id && activeIds.has(root.parent_session_id))
            continue;
        if (!canPickUp(root))
            continue;
        try {
            const written = await takeOver(storage, root.session_id, { pid, claudeSessionId: ownerId }, at, "tree", migrateNestedDispatcher, canPickUp, resumedConversation, resumeHuman);
            if (written.length === 0)
                continue;
            const picked = await storage.update(root.session_id, cur => {
                if (!cur?.stack.length ||
                    cur.suspended_at ||
                    cur.claude_session_id !== ownerId ||
                    cur.context.claude_code_pid !== pid)
                    return null;
                return { ...cur, pending_pickup_from: undefined };
            });
            if (picked?.stack.length)
                roots.push(picked);
        }
        catch (error) {
            throw new PickupFailure(roots, error);
        }
    }
    return roots;
}
export function stepNote(s) {
    const f = s.stack[s.active_frame];
    const here = (at) => at?.frame === s.active_frame && at.state === f?.current_state;
    if (s.running_exec && here(s.running_exec)) {
        const name = s.running_exec.state;
        const fate = Executor.fate(s.running_exec);
        const text = {
            running: `exec in flight: ${name}`,
            finished: `exec finished while no server ran: ${name} — the session's next call takes its result`,
            lost: `exec killed by the restart: ${name} — the session's next call runs the step again`,
        }[fate];
        return { fate, text };
    }
    if (s.pending_action && here(s.pending_action))
        return {
            fate: "unstarted",
            text: s.pending_action.chain_paused
                ? `action chain paused at its limit before ${s.pending_action.state} — the session's next call continues it`
                : `step interrupted before its exec started: ${s.pending_action.state} — the session's next call runs it again`,
        };
    return undefined;
}
/**
 * No agent is linked to `s` nor to any session between it and `rootId`: the
 * conversation's own agent, which drives the root, drives it too. A session
 * whose chain to the root is not in `byId` is not known to be.
 */
export function drivenByRootAgent(s, rootId, byId) {
    for (let cur = s; cur;) {
        if (cur.agent_id)
            return false;
        const parent = cur.parent_session_id;
        if (parent === rootId)
            return true;
        cur = parent ? byId.get(parent) : undefined;
    }
    return false;
}
/**
 * The abort call a note offers for `s`: it names its parent as the caller, so the abort guard
 * passes even when `s` has active descendants (the one reading the note is the parent's agent).
 */
function abortHint(s, parent) {
    return `abort({ session_id: '${s.session_id}', caller_session_id: '${parent.session_id}' })`;
}
/**
 * The agent of `s` was linked at an earlier visit of the state its parent stands at now (a fix
 * round re-entered it): the note that says so, else undefined (also when the parent's state is
 * not at hand: the note compares against it and names it as the abort's caller). Such an agent is not this visit's.
 */
export function earlierVisitNote(s, parent, isRoute = () => false) {
    if (!parent || parent.stack.length === 0)
        return undefined;
    const now = currentStep(parent);
    const standing = now && listedStanding(s, now, parent, isRoute);
    if (!now || !s.agent_id || !s.agent_step)
        return undefined;
    if (!standing) {
        const at = s.agent_step;
        return `linked at its parent's ${at.state} visit ${at.visit}, the parent is now at ${now.state}: an earlier step's agent — not woken; ${abortHint(s, parent)} once it is not needed`;
    }
    if (standing === "current" || standing === "spawned")
        return undefined;
    return `linked at its parent's ${now.state} visit ${s.agent_step.visit}, the parent is now at visit ${now.visit}: an earlier visit's agent — not woken; ${abortHint(s, parent)} once it is not needed`;
}
/** The current campaign's saved handoff. Root campaigns also support the original session-level keys. */
export function dispatcherHandoffOf(session) {
    const frame = session.stack[session.active_frame];
    if (!frame || session.active_frame > 0)
        return frame?.dispatcher;
    const call = session.context[DISPATCHER_CALL_KEY];
    if (typeof call !== "string" || call === "")
        return undefined;
    const after = session.context[DISPATCHER_AFTER_KEY];
    return { call, after: typeof after === "string" ? after : undefined, agent_id: session.agent_id };
}
/** Whether the current campaign is linked or has left the main conversation's last setup state. */
export function dispatcherHolds(root) {
    const handoff = dispatcherHandoffOf(root);
    if (!handoff)
        return false;
    if (handoff.agent_id || !handoff.after)
        return true;
    for (let i = root.history.length - 1; i >= 0; i--) {
        const entry = root.history[i];
        if (entry.frame !== root.active_frame)
            continue;
        if (entry.event === "push")
            break;
        if (entry.from === handoff.after)
            return true;
    }
    return false;
}
/** The `ID=P driver=<agent or ->` entries of a dispatcher's `tasks` value (an entry with no `driver=` is not listed). */
export function taskEntries(tasks) {
    if (typeof tasks !== "string")
        return [];
    return [...tasks.matchAll(/(?:^|\s)([^\s=]+)=([0-9a-f]{8})\s+driver=(\S+)/g)].map(m => ({
        label: m[1],
        session: m[2],
        driver: m[3],
    }));
}
/** The task sessions a dispatcher's `tasks` key names (`ID=P driver=<agent>` entries): the P ids. */
export function dispatcherTaskSessions(root) {
    const tasks = root.context.tasks;
    const ids = new Set();
    if (typeof tasks !== "string")
        return ids;
    for (const m of tasks.matchAll(/(?:^|\s)[^\s=]+=([0-9a-f]{8})(?=\s|$)/g))
        ids.add(m[1]);
    return ids;
}
/**
 * A picked-up root a dispatcher agent holds (`dispatcherHolds`): the lines that tell the conversation
 * to wake that agent only — it wakes the `below` task sessions of its `tasks` key. Empty for any other root.
 */
export function dispatcherWakeLines(root, indent, below) {
    if (!dispatcherHolds(root))
        return [];
    const id = root.session_id;
    const agent = dispatcherHandoffOf(root)?.agent_id;
    if (agent === MODULE_DISPATCHER_ID)
        return [
            `${indent}DISPATCH MODULE — this conversation's workflow module drives ${id}: it wakes the drivers of the ${below} session(s) of its \`tasks\` key and below them itself (a send, else a fresh driver from \`driver_call\`); wake none of them and send nothing.`,
        ];
    const head = `${indent}DISPATCHER — a dispatcher agent drives ${id}: wake ONLY it; the ${below} session(s) of its \`tasks\` key and below them are its to wake, never yours:`;
    if (!agent)
        return [
            head,
            `${indent}  no agent linked — spawn it from ${STATUS_TOOL}({ session_id: '${id}', key: '${DISPATCHER_CALL_KEY}' }), link_agent it (role "driver"), then SendMessage it "restarted: wake the task drivers"`,
        ];
    return [
        head,
        `${indent}  SendMessage({ to: "${agent}", message: "Continue — the run was restarted: call ${STATUS_TOOL}({ session_id: '${id}' }) — NOT start(), NOT resume() — then wake each task driver of its \`tasks\` key as your instructions' § After a restart say." })`,
        `${indent}  that SendMessage fails → spawn a fresh one from ${STATUS_TOOL}({ session_id: '${id}', key: '${DISPATCHER_CALL_KEY}' }), link_agent it (role "driver"), and send it the same message`,
    ];
}
/**
 * The sessions below a root `subs` split for the conversation that picked the root up: under a dispatcher
 * agent (`dispatcherHolds`) the task sessions of its `tasks` key and what runs below them are the agent's to
 * wake — and a child of the root that carries a `task` but is not in `tasks` yet (the dispatcher died between `start` and
 * `dispatched`) — (`lines` says so, `mine` leaves them out); any other root leaves `lines` empty and `mine` whole.
 * One owner of the split for the SessionStart pickup and the `resume` reply.
 */
export function dispatcherSplit(root, subs, byId, indent) {
    const taskIds = dispatcherTaskSessions(root);
    const underTask = (s) => {
        for (let cur = s; cur && cur.session_id !== root.session_id;) {
            if (taskIds.has(cur.session_id))
                return true;
            // a task session the dispatcher started and died before it wrote `tasks` is still its own: its repeated `dispatch` finds it
            // (only with a driver call: a task the main conversation drives itself stays listed to it)
            if (cur.parent_session_id === root.session_id &&
                typeof cur.context.task === "string" &&
                typeof cur.context[DRIVER_CALL_KEY] === "string")
                return true;
            cur = cur.parent_session_id ? byId.get(cur.parent_session_id) : undefined;
        }
        return false;
    };
    const its = subs.filter(underTask);
    const lines = dispatcherWakeLines(root, indent, its.length);
    return { lines, mine: lines.length > 0 ? subs.filter(s => !underTask(s)) : [...subs] };
}
/**
 * Per session below a root: one the root's own agent drives (`yours`) — one
 * line with the call to make on it; one whose agent is an earlier visit's of its
 * parent's current state (`parentOf` finds the parent) — one line, no wake; any
 * other — agent → session → state, and the `SendMessage` that wakes its agent to
 * call `call` on its OWN session.
 */
export function subAgentLines(sessions, call, indent, yours = () => false, parentOf = () => undefined, routeOf = () => () => false) {
    const lines = [];
    const how = call === RESUME_TOOL
        ? "your own session, NOT start()"
        : "your own session, picked up after a restart — NOT start(), NOT resume()";
    for (const c of sessions) {
        const note = stepNote(c);
        const step = note ? ` [${note.text}]` : "";
        if (yours(c)) {
            lines.push(`${indent}${c.session_id} → ${where(c)}${step} — no agent linked — yours, unless a sub-agent you spawned runs it (then link_agent + SendMessage) → ${call}({ session_id: '${c.session_id}' })`);
            continue;
        }
        const parent = parentOf(c);
        const earlier = earlierVisitNote(c, parent, parent ? routeOf(parent) : undefined);
        if (earlier) {
            lines.push(`${indent}${c.agent_id} → ${c.session_id} → ${where(c)}${step} — ${earlier}`);
            continue;
        }
        const agent = c.agent_id ?? "(not linked — find the agent by its task; link_agent records it)";
        lines.push(`${indent}${agent} → ${c.session_id} → ${where(c)}${step}`);
        lines.push(`${indent}  SendMessage({ to: "${c.agent_id ?? "<agent>"}", message: "Continue: call ${call}({ session_id: '${c.session_id}' }) — ${how} — then carry on from the state it returns." })`);
    }
    return lines;
}
