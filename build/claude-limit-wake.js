import { currentStep } from "./agent-link.js";
import { readQueue, STALE_TASK_AFTER_DEFAULT_MIN, staleTaskAfter } from "./queue.js";
import { dispatcherHandoffOf } from "./takeover.js";
import { CLAUDE_LIMIT_WAKE_KEY, DRIVER_ROLE } from "./types.js";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 86_400_000;
export function claudeLimitReset(text, now) {
    const match = /\bresets\s+(?:(\w{3})\s+(\d{1,2})\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^()]+)\)/i.exec(text);
    if (!match)
        return;
    const [, month, day, hours, minutes = "0", period, zone] = match;
    const hour = Number(hours);
    const minute = Number(minutes);
    const monthIndex = MONTHS.findIndex(m => m.toLowerCase() === month?.toLowerCase());
    if (hour < 1 || hour > 12 || minute > 59 || (month && monthIndex < 0))
        return;
    let local;
    try {
        const format = new Intl.DateTimeFormat("en-GB", {
            timeZone: zone,
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric",
            hourCycle: "h23",
        });
        local = value => {
            const fields = Object.fromEntries(format.formatToParts(value).map(p => [p.type, Number(p.value)]));
            return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute);
        };
    }
    catch {
        return;
    }
    const today = new Date(local(now));
    const y = today.getUTCFullYear();
    const m = today.getUTCMonth();
    const d = today.getUTCDate();
    const h = (hour % 12) + (period.toLowerCase() === "pm" ? 12 : 0);
    const wall = month
        ? Date.UTC(y, monthIndex, Number(day), h, minute)
        : Date.UTC(y, m, d, h, minute);
    if (month && new Date(wall).getUTCDate() !== Number(day))
        return;
    // A clock-only reset can cross midnight, and a weekly reset can cross New Year.
    // Limit the rollover to the reported window. Reject ambiguous/nonexistent DST times.
    const walls = month
        ? [wall, Date.UTC(y + 1, monthIndex, Number(day), h, minute)]
        : [wall, wall + DAY_MS];
    for (const candidate of walls) {
        const instants = new Set([candidate - DAY_MS, candidate, candidate + DAY_MS]
            .map(probe => candidate - (local(probe) - probe))
            .filter(instant => local(instant) === candidate));
        if (instants.size !== 1)
            continue;
        const [reset] = instants;
        if (reset >= now && reset - now <= (month ? 7 * DAY_MS : 5 * 3600_000))
            return reset;
        // The host can report the stop in the last minute of the window.
        if (now - reset < 60_000 && reset < now)
            return reset;
    }
}
function reportedReset(rateLimits, now) {
    if (!rateLimits || typeof rateLimits !== "object")
        return;
    const times = Object.values(rateLimits).flatMap(window => {
        if (!window || typeof window !== "object")
            return [];
        const { used_percentage, resets_at } = window;
        return typeof used_percentage === "number" &&
            used_percentage >= 100 &&
            typeof resets_at === "number" &&
            Number.isFinite(resets_at) &&
            resets_at * 1000 >= now
            ? [resets_at * 1000]
            : [];
    });
    // When both windows are exhausted, both have to reset.
    if (times.length)
        return Math.max(...times);
}
function linkedTo(session, agent) {
    if (session.agent_id === agent || dispatcherHandoffOf(session)?.agent_id === agent)
        return true;
    const link = session.agent_links
        ?.slice()
        .reverse()
        .find(row => row.agent_id === agent);
    if (!link?.role || link.role === DRIVER_ROLE || !link.step)
        return false;
    const step = currentStep(session);
    return (link.step.workflow === step?.workflow &&
        link.step.state === step.state &&
        link.step.visit === step.visit);
}
/** Store an exhausted window for a later linked stop, or refine a pending fallback. */
export async function recordClaudeStatusline(storage, input, now = Date.now()) {
    if (!input || typeof input !== "object")
        return;
    const { session_id: owner, rate_limits } = input;
    if (typeof owner !== "string" || !owner)
        return;
    const resetAt = reportedReset(rate_limits, now);
    if (resetAt === undefined)
        return;
    for (const session of storage.readAll()) {
        if (session.claude_session_id !== owner || session.suspended_at)
            continue;
        if (!dispatcherHandoffOf(session)?.agent_id)
            continue;
        await storage.update(session.session_id, current => {
            if (!current || current.claude_session_id !== owner || current.suspended_at)
                return null;
            const dispatcher = dispatcherHandoffOf(current)?.agent_id;
            if (!dispatcher)
                return null;
            const previous = current.context[CLAUDE_LIMIT_WAKE_KEY];
            const pendingFallback = previous?.dispatcher === dispatcher &&
                previous.resetAt === undefined &&
                previous.claim === undefined;
            if (!pendingFallback &&
                current.claude_statusline_reset?.owner === owner &&
                current.claude_statusline_reset.resetAt === resetAt)
                return null;
            return {
                ...current,
                claude_statusline_reset: { owner, resetAt },
                context: pendingFallback
                    ? { ...current.context, [CLAUDE_LIMIT_WAKE_KEY]: { dispatcher, dueAt: resetAt, resetAt } }
                    : current.context,
            };
        });
    }
}
function staleDelay(session) {
    const file = session.context.queue_file;
    if (typeof file === "string") {
        try {
            const minutes = staleTaskAfter(readQueue(file));
            if (minutes !== undefined && Number.isFinite(minutes * 60_000))
                return minutes * 60_000;
        }
        catch {
            // The queue may be unavailable to the hook; use the standard stale window.
        }
    }
    return STALE_TASK_AFTER_DEFAULT_MIN * 60_000;
}
export async function recordClaudeLimit(storage, input, now = Date.now()) {
    if (!input || typeof input !== "object")
        return;
    const { session_id: owner, agent_id: agent, error, last_assistant_message: message, rate_limits, } = input;
    if (typeof owner !== "string" || !owner || typeof agent !== "string" || !agent)
        return;
    const text = typeof message === "string" ? message : "";
    if (error !== "rate_limit" &&
        !/^(?:you['’]ve hit your (?:session |usage )?limit\b|(?:api error: )?rate limit reached\b|usage limit reached\b)/i.test(text.trim()))
        return;
    const stopReset = reportedReset(rate_limits, now) ?? claudeLimitReset(text, now);
    const sessions = storage
        .readAll()
        .filter(s => s.claude_session_id === owner && !s.suspended_at && s.stack.length);
    const byId = new Map(sessions.map(s => [s.session_id, s]));
    const roots = new Set();
    for (const linked of sessions) {
        if (!linkedTo(linked, agent))
            continue;
        const visited = new Set();
        for (let s = linked; s && !visited.has(s.session_id); s = byId.get(s.parent_session_id ?? "")) {
            if (dispatcherHandoffOf(s)?.agent_id) {
                roots.add(s.session_id);
                break;
            }
            visited.add(s.session_id);
        }
    }
    for (const id of roots) {
        await storage.update(id, current => {
            if (!current || current.suspended_at || current.claude_session_id !== owner)
                return null;
            const dispatcher = dispatcherHandoffOf(current)?.agent_id;
            if (!dispatcher || dispatcher !== dispatcherHandoffOf(byId.get(id))?.agent_id)
                return null;
            const status = current.claude_statusline_reset;
            const resetAt = stopReset ??
                (status?.owner === owner && status.resetAt >= now ? status.resetAt : undefined);
            const previous = current.context[CLAUDE_LIMIT_WAKE_KEY];
            if (previous?.dispatcher === dispatcher) {
                if (resetAt === undefined) {
                    // Other stopped agents can report the same limit without a timestamp.
                    // Start a new fallback episode only after the dispatcher has carried on.
                    if (previous.deliveredHistory === undefined ||
                        current.history.length <= previous.deliveredHistory)
                        return null;
                }
                else if (previous.resetAt !== undefined && resetAt <= previous.resetAt)
                    return null;
            }
            const wake = {
                dispatcher,
                dueAt: resetAt ?? now + staleDelay(current),
                resetAt,
            };
            return { ...current, context: { ...current.context, [CLAUDE_LIMIT_WAKE_KEY]: wake } };
        });
    }
}
