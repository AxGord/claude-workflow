import fs from "node:fs";
import path from "node:path";
import lockfile from "proper-lockfile";
import { CLAUDE_LIMIT_WAKE_KEY, LOCK_STALE_MS } from "./types.js";
import { EventLog } from "./event-log.js";
import { ENTRY_WORKFLOW, LEGACY_ENTRY_WORKFLOW, canonicalWorkflowName } from "./entry-alias.js";
import { parseLedger, taskCostRows } from "./ledger.js";
import { TRUST_FILE } from "./trust.js";
import { hasLiveDetached, keepDetachedResults } from "./detached-result.js";
export const LEDGER_FILE = "ledger.jsonl";
/**
 * The `*.json` files of the state directory that are not sessions (an operator's consent list): every reader that
 * enumerates sessions skips them, so a new such file is named here once.
 */
export const NON_SESSION_FILES = new Set([TRUST_FILE]);
/** Not named `*.json`: every `*.json` of the state directory is read as a session. */
const WATCH_CLOCK_FILE = "watch-clock";
/** The ledger lines of the last `LEDGER_RECENT_DAYS` days: the plan pane reads this one, since the plugin API rejects a read of a file over 4 MiB and the ledger is never pruned. */
export const LEDGER_RECENT_FILE = "ledger-recent.jsonl";
export const LEDGER_RECENT_DAYS = 30;
/** Under the plugin API's 4 MiB read cap, with room to spare (a line is ASCII or near it). */
export const LEDGER_RECENT_MAX_BYTES = 3 * 1024 * 1024;
// A contended lock waits its turn instead of failing: a session file is
// written by its own transitions and, outside their queue, by set_priority;
// the ledger is shared by every session and process.
const LOCK_RETRIES = { retries: 100, minTimeout: 5, maxTimeout: 50, randomize: true };
// Outside the session-file glob used by both the server and the hooks.
const CONVERSATION_HANDOVERS_FILE = "conversation-handovers";
const HANDOVER_RETENTION_MS = 30 * 86_400_000;
export function sessionHead(state) {
    return {
        queueFile: state.context?.queue_file,
        live: (state.stack?.length ?? 0) > 0,
        parent: state.parent_session_id,
        detached: hasLiveDetached(state),
    };
}
export class Storage {
    _stateDir;
    _taskRows;
    _heads = new Map();
    /** What sessions did in this server run: derived from every session write. */
    events;
    /** Set by a server process only: stamped on every session it writes. */
    engineBuild;
    /** `eventLog: false` = a short-lived reader (session-cli): memory-only log, no files, no pruning. */
    constructor(stateDir, options = {}) {
        this._stateDir = stateDir;
        this.events = new EventLog(options.eventLog === false ? undefined : stateDir);
        fs.mkdirSync(this._stateDir, { recursive: true });
    }
    _filePath(sessionId) {
        const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
        return path.join(this._stateDir, `${safe}.json`);
    }
    read(sessionId) {
        const fp = this._filePath(sessionId);
        if (!fs.existsSync(fp))
            return null;
        const raw = fs.readFileSync(fp, "utf-8");
        return Storage._renamedWorkflows(JSON.parse(raw));
    }
    /** A session saved while the entry workflow was still called `master` resumes as `entry` (deprecated name, logged once). */
    static _renamedWorkflows(state) {
        const frames = state.stack;
        if (!Array.isArray(frames) || frames.every(f => f.workflow !== LEGACY_ENTRY_WORKFLOW))
            return state;
        // modify's overrides are keyed by workflow name: they move with the frame, or a paused
        // `master @ run_project_sub` loses its return route when the child ends
        const { [LEGACY_ENTRY_WORKFLOW]: legacyOverrides, ...otherOverrides } = state.overrides ?? {};
        return {
            ...state,
            stack: frames.map(f => f.workflow === LEGACY_ENTRY_WORKFLOW
                ? { ...f, workflow: canonicalWorkflowName(f.workflow, "a saved session") }
                : f),
            ...(legacyOverrides === undefined
                ? {}
                : { overrides: { [ENTRY_WORKFLOW]: legacyOverrides, ...otherOverrides } }),
        };
    }
    async write(sessionId, state) {
        await this._locked(sessionId, previous => {
            // Engine transitions can hold a snapshot from before the external limit hook wrote.
            const limit = previous?.context[CLAUDE_LIMIT_WAKE_KEY];
            if (!state.stack.length)
                return state;
            const status = previous?.claude_statusline_reset;
            return {
                ...state,
                ...(status ? { claude_statusline_reset: status } : {}),
                ...(limit === undefined
                    ? {}
                    : { context: { ...state.context, [CLAUDE_LIMIT_WAKE_KEY]: limit } }),
            };
        });
    }
    /** Hold an existing parent's lock while validating and publishing a new child. */
    async withParentLock(sessionId, reserve) {
        const fp = this._filePath(sessionId);
        if (!fs.existsSync(fp))
            return reserve(null);
        return this._withFileLock(fp, () => {
            const current = this.read(sessionId);
            return reserve(current?.session_id ? current : null);
        });
    }
    /**
     * Read-modify-write under the session file's lock: `change` gets the
     * session as stored now (null when there is none) and returns the state to
     * write, or null to leave it as it is; it must be pure (an absent session
     * may see it called twice). For a writer outside the session's transition
     * queue, whose earlier snapshot may be stale by the time it writes.
     * `recordPickup` persists a restart pickup root's conversation change.
     */
    async update(sessionId, change, recordPickup = false) {
        if (!fs.existsSync(this._filePath(sessionId)) && change(null) === null)
            return null;
        return this._locked(sessionId, () => {
            const current = this.read(sessionId);
            // write()'s `{}` placeholder of a session being created is no session yet
            return change(current?.session_id ? current : null);
        }, recordPickup);
    }
    /** The stored session; null when absent, unreadable or the `{}` placeholder of one being created. */
    _current(sessionId) {
        try {
            const cur = this.read(sessionId);
            return cur?.session_id ? cur : null;
        }
        catch {
            return null;
        }
    }
    async _locked(sessionId, next, recordPickup = false) {
        const fp = this._filePath(sessionId);
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        // proper-lockfile locks an existing file; update() reads this placeholder as no session.
        if (!fs.existsSync(fp))
            fs.writeFileSync(fp, "{}");
        return this._withFileLock(fp, async () => {
            const prev = this._current(sessionId);
            const wanted = next(prev);
            const state = wanted && keepDetachedResults(prev, wanted);
            if (state) {
                const write = () => {
                    const tmp = fp + ".tmp";
                    const stamped = this.engineBuild ? { ...state, engine_build: this.engineBuild } : state;
                    fs.writeFileSync(tmp, JSON.stringify(stamped, null, 2));
                    fs.renameSync(tmp, fp);
                };
                const from = prev?.claude_session_id;
                const to = state.claude_session_id;
                if (recordPickup && from && to && from !== to) {
                    await this._withConversationHandovers((handovers, save) => {
                        save([...handovers.filter(([a, b]) => a !== from || b !== to), [from, to, Date.now()]]);
                        // Write the handover first so a root can never move without its durable link.
                        write();
                    });
                }
                else {
                    write();
                }
                if (state.session_id)
                    this.events.observe(prev, state, state.parent_session_id ? this._current(state.parent_session_id) : null);
            }
            return state;
        });
    }
    async _withFileLock(fp, run) {
        const release = await lockfile.lock(fp, { stale: LOCK_STALE_MS, retries: LOCK_RETRIES });
        try {
            return await run();
        }
        finally {
            await release();
        }
    }
    async _withConversationHandovers(use) {
        const fp = path.join(this._stateDir, CONVERSATION_HANDOVERS_FILE);
        if (!fs.existsSync(fp))
            fs.writeFileSync(fp, "", { flag: "a" });
        const release = await lockfile.lock(fp, { stale: LOCK_STALE_MS, retries: LOCK_RETRIES });
        try {
            const stored = JSON.parse(fs.readFileSync(fp, "utf8") || "[]");
            // Older records shared a file timestamp. Preserve that age when upgrading them.
            const modifiedAt = fs.statSync(fp).mtimeMs;
            const handovers = stored.map(([from, to, lastUsed]) => [from, to, lastUsed ?? modifiedAt]);
            return use(handovers, next => {
                const tmp = fp + ".tmp";
                fs.writeFileSync(tmp, JSON.stringify(next));
                fs.renameSync(tmp, fp);
            });
        }
        finally {
            await release();
        }
    }
    /** Follow and refresh unexpired handovers under the lock used to move pickup roots. */
    async pickupSnapshot(resumedConversation) {
        return this._withConversationHandovers((handovers, save) => {
            const now = Date.now();
            const retained = handovers.filter(([, , lastUsed]) => now - lastUsed <= HANDOVER_RETENTION_MS);
            const sessions = this.readAll();
            const next = new Map();
            const add = (from, to) => {
                const owners = next.get(from) ?? new Set();
                owners.add(to);
                next.set(from, owners);
            };
            for (const [from, to] of retained)
                add(from, to);
            for (const s of sessions) {
                if (s.stack?.length && s.pending_pickup_from && s.claude_session_id)
                    add(s.pending_pickup_from, s.claude_session_id);
            }
            const conversations = new Set([resumedConversation]);
            for (const from of conversations) {
                for (const to of next.get(from) ?? [])
                    conversations.add(to);
            }
            const refreshed = retained.map((record) => conversations.has(record[0]) ? [record[0], record[1], now] : record);
            if (refreshed.length !== handovers.length ||
                refreshed.some((record, i) => record !== retained[i]))
                save(refreshed);
            return { sessions, conversations };
        });
    }
    /**
     * Append one JSON line to `$STATE_DIR/ledger.jsonl` under the same lock
     * discipline as session writes. The ledger is never pruned: it outlives the
     * terminal-session cap.
     */
    async appendLedger(entry) {
        const fp = path.join(this._stateDir, LEDGER_FILE);
        fs.mkdirSync(this._stateDir, { recursive: true });
        if (!fs.existsSync(fp))
            fs.writeFileSync(fp, "", { flag: "a" });
        let release;
        try {
            release = await lockfile.lock(fp, { stale: LOCK_STALE_MS, retries: LOCK_RETRIES });
            fs.appendFileSync(fp, JSON.stringify(entry) + "\n");
            this._writeLedgerRecent(fp);
        }
        finally {
            if (release)
                await release();
        }
    }
    /**
     * Rewrite `ledger-recent.jsonl` from the ledger (caller holds the ledger lock): the lines that ended within the
     * window, cut to the fields the plan pane reads (task runs and parent stretches only), and never over
     * `LEDGER_RECENT_MAX_BYTES`: past it the oldest lines are dropped.
     */
    _writeLedgerRecent(ledgerFile) {
        const since = Date.now() - LEDGER_RECENT_DAYS * 86_400_000;
        const keep = [];
        for (const line of fs.readFileSync(ledgerFile, "utf8").split("\n")) {
            if (!line.trim())
                continue;
            try {
                const j = JSON.parse(line);
                if (!(Date.parse(typeof j.ended_at === "string" ? j.ended_at : "") >= since))
                    continue;
                if (typeof j.task !== "string" && !j.parent_spend)
                    continue;
                const spend = j.spend;
                const ps = j.parent_spend;
                keep.push(JSON.stringify({
                    task: j.task,
                    workflow: j.workflow,
                    started_at: j.started_at,
                    ended_at: j.ended_at,
                    outcome: j.outcome,
                    visits: j.visits,
                    difficulty: j.difficulty,
                    ...(spend && spend.usd !== undefined
                        ? {
                            spend: {
                                usd: spend.usd,
                                ...(spend.usd_partial === true ? { usd_partial: true } : {}),
                            },
                        }
                        : {}),
                    ...(ps ? { parent_spend: { to: ps.to, project: ps.project, usd: ps.usd } } : {}),
                }));
            }
            catch {
                // a damaged line is not a run
            }
        }
        let bytes = 0;
        let from = keep.length;
        while (from > 0 && bytes + keep[from - 1].length + 1 <= LEDGER_RECENT_MAX_BYTES)
            bytes += keep[--from].length + 1;
        const out = path.join(this._stateDir, LEDGER_RECENT_FILE);
        fs.writeFileSync(`${out}.tmp`, keep
            .slice(from)
            .map(l => `${l}\n`)
            .join(""));
        fs.renameSync(`${out}.tmp`, out);
    }
    /** Every line of the ledger (a damaged line is skipped); none when it was never written. */
    readLedger() {
        const fp = path.join(this._stateDir, LEDGER_FILE);
        return fs.existsSync(fp) ? parseLedger(fs.readFileSync(fp, "utf8")) : [];
    }
    /** The cost rows (`taskCostRows`) of the queue lines `tasks` over the WHOLE ledger, not its recent window: the plan pane's Failed header counts a line whose runs are older than `ledger-recent.jsonl`. The index is rebuilt only when the ledger's size or mtime moved. */
    readLedgerTaskRows(tasks) {
        const fp = path.join(this._stateDir, LEDGER_FILE);
        let st;
        try {
            st = fs.statSync(fp);
        }
        catch {
            return [];
        }
        const stamp = `${st.size}:${st.mtimeMs}`;
        if (this._taskRows?.stamp !== stamp)
            this._taskRows = { stamp, rows: taskCostRows(fs.readFileSync(fp, "utf8")) };
        return tasks.flatMap(t => this._taskRows?.rows.get(t) ?? []);
    }
    /** The queue files sessions name through `context.queue_file`, sorted: the dashboard asks on every queue poll. */
    queueFiles() {
        const files = [...this._scanHeads().values()].map(h => h.head.queueFile);
        return [...new Set(files.filter((f) => typeof f === "string" && f !== ""))].sort();
    }
    /**
     * The sessions whose head is `wanted`, read now. For a repeated scan (a queue poll, the watchdog): a file is parsed
     * only when it changed or its session is wanted, not for every finished session of the directory.
     */
    readWhere(wanted) {
        return [...this._scanHeads()]
            .filter(([, h]) => wanted(h.head))
            .map(([id]) => this._readListed(id))
            .filter((s) => s !== null);
    }
    /** Every session's head by id; a session file is parsed for it only when its stamp moved. */
    _scanHeads() {
        const next = new Map();
        for (const id of this.list()) {
            try {
                const st = fs.statSync(this._filePath(id));
                const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
                const hit = this._heads.get(id);
                if (hit?.stamp === stamp)
                    next.set(id, hit);
                else {
                    const state = this.read(id);
                    if (state !== null)
                        next.set(id, { stamp, head: sessionHead(state) });
                }
            }
            catch (err) {
                if (err.code !== "ENOENT")
                    throw this._unreadable(id, err);
            }
        }
        this._heads = next;
        return next;
    }
    /** A listed session; null when it was deleted since. */
    _readListed(id) {
        try {
            return this.read(id);
        }
        catch (err) {
            if (err.code === "ENOENT")
                return null;
            throw this._unreadable(id, err);
        }
    }
    _unreadable(id, err) {
        const message = `Cannot read session ${id}: ${err instanceof Error ? err.message : String(err)}`;
        console.error(message);
        return new Error(message, { cause: err });
    }
    /** A JSON file of the state directory (an operator's setting), or null when absent or damaged. */
    readStateJson(name) {
        try {
            return JSON.parse(fs.readFileSync(path.join(this._stateDir, name), "utf8"));
        }
        catch {
            return null;
        }
    }
    /** The watchdog's clock, shared by every server of this state directory; undefined when none or damaged. */
    readWatchClock() {
        const raw = this.readStateJson(WATCH_CLOCK_FILE);
        return typeof raw?.last === "number" && Array.isArray(raw.gaps)
            ? { last: raw.last, gaps: raw.gaps }
            : undefined;
    }
    writeWatchClock(clock) {
        const fp = path.join(this._stateDir, WATCH_CLOCK_FILE);
        const tmp = `${fp}.${process.pid}.tmp`;
        fs.mkdirSync(this._stateDir, { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(clock));
        fs.renameSync(tmp, fp);
    }
    list() {
        if (!fs.existsSync(this._stateDir))
            return [];
        return fs
            .readdirSync(this._stateDir)
            .filter(f => f.endsWith(".json") && !NON_SESSION_FILES.has(f))
            .map(f => f.replace(/\.json$/, ""));
    }
    delete(sessionId) {
        const fp = this._filePath(sessionId);
        if (!fs.existsSync(fp))
            return false;
        fs.unlinkSync(fp);
        return true;
    }
    readAll() {
        return this.list()
            .map(id => this._readListed(id))
            .filter((s) => s !== null);
    }
    /**
     * Keep only the `keep` most recently updated terminal sessions; delete older ones.
     * Active sessions are untouched. Corrupt/unreadable session files are also deleted.
     *
     * No plan-referenced-session guard is needed here (unlike workflow-cleanup.mjs):
     * plan resume requires an active stack, while this only prunes empty-stack
     * (terminal) sessions, so the two sets can never collide.
     */
    pruneTerminal(keep) {
        const sessions = [];
        for (const id of this.list()) {
            try {
                const s = this.read(id);
                if (s)
                    sessions.push(s);
            }
            catch (e) {
                console.error(`Deleting corrupt session file ${id}:`, e);
                this.delete(id);
            }
        }
        prunePolicy(sessions, keep, id => this.delete(id));
    }
}
/**
 * Shared terminal-session retention policy. Deletes all but the `keep` most
 * recently updated terminal (empty-stack) sessions via `del`.
 *
 * Secondary sort by session_id: _cascadeAbandonChildren stamps every child
 * with one identical updated_at, so a stable tiebreak is required for the
 * retained set to be deterministic and to match workflow-cleanup.mjs.
 * The `s.stack?.length` guard skips transient `{}` placeholder files that
 * write() creates before its lock+rename completes.
 */
export function prunePolicy(sessions, keep, del) {
    if (keep < 0)
        throw new Error(`prunePolicy: keep must be >= 0, got ${keep}`);
    const terminal = sessions.filter(s => s.stack?.length === 0);
    // A terminal child of a parent that is not itself terminal (still running)
    // stays: the parent's ledger spend sums its children's agents when it ends,
    // and a pruned child would drop out of that sum. A parent with no session file
    // counts as terminal, so its orphan children age out as usual.
    const allIds = new Set(sessions.map(s => s.session_id));
    const terminalIds = new Set(terminal.map(s => s.session_id));
    // A session whose `detach:` job has not ended stays too: its result has nowhere else to go.
    const retainable = terminal.filter(s => !hasLiveDetached(s) &&
        (!s.parent_session_id ||
            terminalIds.has(s.parent_session_id) ||
            !allIds.has(s.parent_session_id)));
    retainable.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.session_id.localeCompare(a.session_id));
    for (const s of retainable.slice(keep))
        del(s.session_id);
}
