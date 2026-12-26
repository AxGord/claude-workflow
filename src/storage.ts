import fs from "node:fs";
import path from "node:path";
import lockfile from "proper-lockfile";
import type { SessionState } from "./types.js";
import type { EngineBuild } from "./engine-build.js";
import { CLAUDE_LIMIT_WAKE_KEY, LOCK_STALE_MS } from "./types.js";
import { EventLog } from "./event-log.js";
import { ENTRY_WORKFLOW, LEGACY_ENTRY_WORKFLOW, canonicalWorkflowName } from "./entry-alias.js";
import { parseLedger, taskCostRows, type LedgerEntry } from "./ledger.js";
import { TRUST_FILE } from "./trust.js";
import type { WatchClock } from "./stale.js";
import { hasLiveDetached, keepDetachedResults } from "./detached-result.js";

export const LEDGER_FILE = "ledger.jsonl";
/**
 * The `*.json` files of the state directory that are not sessions (an operator's consent list): every reader that
 * enumerates sessions skips them, so a new such file is named here once.
 */
export const NON_SESSION_FILES: ReadonlySet<string> = new Set([TRUST_FILE]);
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
type ConversationHandover = readonly [from: string, to: string, lastUsed: number];
type StoredHandover = readonly [from: string, to: string, lastUsed?: number];

/** What a scan over every session asks first, so that it parses only the files it needs. */
export interface SessionHead {
  readonly queueFile: unknown;
  /** The stack is not empty: the session has not ended. */
  readonly live: boolean;
  readonly parent: string | undefined;
  /** A `detach:` job's result is not written yet. */
  readonly detached: boolean;
}

export function sessionHead(state: SessionState): SessionHead {
  return {
    queueFile: state.context?.queue_file,
    live: (state.stack?.length ?? 0) > 0,
    parent: state.parent_session_id,
    detached: hasLiveDetached(state),
  };
}

export class Storage {
  private readonly _stateDir: string;
  private _taskRows: { stamp: string; rows: Map<string, string[]> } | undefined;
  private _heads = new Map<string, { stamp: string; head: SessionHead }>();
  /** What sessions did in this server run: derived from every session write. */
  public readonly events: EventLog;
  /** Set by a server process only: stamped on every session it writes. */
  public engineBuild: EngineBuild | undefined;

  /** `eventLog: false` = a short-lived reader (session-cli): memory-only log, no files, no pruning. */
  constructor(stateDir: string, options: { readonly eventLog?: boolean } = {}) {
    this._stateDir = stateDir;
    this.events = new EventLog(options.eventLog === false ? undefined : stateDir);
    fs.mkdirSync(this._stateDir, { recursive: true });
  }

  private _filePath(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this._stateDir, `${safe}.json`);
  }

  public read(sessionId: string): SessionState | null {
    const fp = this._filePath(sessionId);
    if (!fs.existsSync(fp)) return null;
    const raw = fs.readFileSync(fp, "utf-8");
    return Storage._renamedWorkflows(JSON.parse(raw) as SessionState);
  }

  /** A session saved while the entry workflow was still called `master` resumes as `entry` (deprecated name, logged once). */
  private static _renamedWorkflows(state: SessionState): SessionState {
    const frames = state.stack;
    if (!Array.isArray(frames) || frames.every(f => f.workflow !== LEGACY_ENTRY_WORKFLOW))
      return state;
    // modify's overrides are keyed by workflow name: they move with the frame, or a paused
    // `master @ run_project_sub` loses its return route when the child ends
    const { [LEGACY_ENTRY_WORKFLOW]: legacyOverrides, ...otherOverrides } = state.overrides ?? {};
    return {
      ...state,
      stack: frames.map(f =>
        f.workflow === LEGACY_ENTRY_WORKFLOW
          ? { ...f, workflow: canonicalWorkflowName(f.workflow, "a saved session") }
          : f,
      ),
      ...(legacyOverrides === undefined
        ? {}
        : { overrides: { [ENTRY_WORKFLOW]: legacyOverrides, ...otherOverrides } }),
    };
  }

  public async write(sessionId: string, state: SessionState): Promise<void> {
    await this._locked(sessionId, previous => {
      // Engine transitions can hold a snapshot from before the external limit hook wrote.
      const limit = previous?.context[CLAUDE_LIMIT_WAKE_KEY];
      if (!state.stack.length) return state;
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
  public async withParentLock<T>(
    sessionId: string,
    reserve: (parent: SessionState | null) => Promise<T>,
  ): Promise<T> {
    const fp = this._filePath(sessionId);
    if (!fs.existsSync(fp)) return reserve(null);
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
  public async update(
    sessionId: string,
    change: (current: SessionState | null) => SessionState | null,
    recordPickup = false,
  ): Promise<SessionState | null> {
    if (!fs.existsSync(this._filePath(sessionId)) && change(null) === null) return null;
    return this._locked(
      sessionId,
      () => {
        const current = this.read(sessionId);
        // write()'s `{}` placeholder of a session being created is no session yet
        return change(current?.session_id ? current : null);
      },
      recordPickup,
    );
  }

  /** The stored session; null when absent, unreadable or the `{}` placeholder of one being created. */
  private _current(sessionId: string): SessionState | null {
    try {
      const cur = this.read(sessionId);
      return cur?.session_id ? cur : null;
    } catch {
      return null;
    }
  }

  private async _locked(
    sessionId: string,
    next: (previous: SessionState | null) => SessionState | null,
    recordPickup = false,
  ): Promise<SessionState | null> {
    const fp = this._filePath(sessionId);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    // proper-lockfile locks an existing file; update() reads this placeholder as no session.
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, "{}");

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
        } else {
          write();
        }
        if (state.session_id)
          this.events.observe(
            prev,
            state,
            state.parent_session_id ? this._current(state.parent_session_id) : null,
          );
      }
      return state;
    });
  }

  private async _withFileLock<T>(fp: string, run: () => T | Promise<T>): Promise<T> {
    const release = await lockfile.lock(fp, { stale: LOCK_STALE_MS, retries: LOCK_RETRIES });
    try {
      return await run();
    } finally {
      await release();
    }
  }

  private async _withConversationHandovers<T>(
    use: (handovers: ConversationHandover[], save: (next: ConversationHandover[]) => void) => T,
  ): Promise<T> {
    const fp = path.join(this._stateDir, CONVERSATION_HANDOVERS_FILE);
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, "", { flag: "a" });
    const release = await lockfile.lock(fp, { stale: LOCK_STALE_MS, retries: LOCK_RETRIES });
    try {
      const stored = JSON.parse(fs.readFileSync(fp, "utf8") || "[]") as StoredHandover[];
      // Older records shared a file timestamp. Preserve that age when upgrading them.
      const modifiedAt = fs.statSync(fp).mtimeMs;
      const handovers = stored.map(
        ([from, to, lastUsed]): ConversationHandover => [from, to, lastUsed ?? modifiedAt],
      );
      return use(handovers, next => {
        const tmp = fp + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(next));
        fs.renameSync(tmp, fp);
      });
    } finally {
      await release();
    }
  }

  /** Follow and refresh unexpired handovers under the lock used to move pickup roots. */
  public async pickupSnapshot(resumedConversation: string): Promise<{
    sessions: SessionState[];
    conversations: Set<string>;
  }> {
    return this._withConversationHandovers((handovers, save) => {
      const now = Date.now();
      const retained = handovers.filter(
        ([, , lastUsed]) => now - lastUsed <= HANDOVER_RETENTION_MS,
      );
      const sessions = this.readAll();
      const next = new Map<string, Set<string>>();
      const add = (from: string, to: string) => {
        const owners = next.get(from) ?? new Set<string>();
        owners.add(to);
        next.set(from, owners);
      };
      for (const [from, to] of retained) add(from, to);
      for (const s of sessions) {
        if (s.stack?.length && s.pending_pickup_from && s.claude_session_id)
          add(s.pending_pickup_from, s.claude_session_id);
      }

      const conversations = new Set([resumedConversation]);
      for (const from of conversations) {
        for (const to of next.get(from) ?? []) conversations.add(to);
      }

      const refreshed = retained.map(
        (record): ConversationHandover =>
          conversations.has(record[0]) ? [record[0], record[1], now] : record,
      );
      if (
        refreshed.length !== handovers.length ||
        refreshed.some((record, i) => record !== retained[i])
      )
        save(refreshed);
      return { sessions, conversations };
    });
  }

  /**
   * Append one JSON line to `$STATE_DIR/ledger.jsonl` under the same lock
   * discipline as session writes. The ledger is never pruned: it outlives the
   * terminal-session cap.
   */
  public async appendLedger(entry: object): Promise<void> {
    const fp = path.join(this._stateDir, LEDGER_FILE);
    fs.mkdirSync(this._stateDir, { recursive: true });
    if (!fs.existsSync(fp)) fs.writeFileSync(fp, "", { flag: "a" });

    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(fp, { stale: LOCK_STALE_MS, retries: LOCK_RETRIES });
      fs.appendFileSync(fp, JSON.stringify(entry) + "\n");
      this._writeLedgerRecent(fp);
    } finally {
      if (release) await release();
    }
  }

  /**
   * Rewrite `ledger-recent.jsonl` from the ledger (caller holds the ledger lock): the lines that ended within the
   * window, cut to the fields the plan pane reads (task runs and parent stretches only), and never over
   * `LEDGER_RECENT_MAX_BYTES`: past it the oldest lines are dropped.
   */
  private _writeLedgerRecent(ledgerFile: string): void {
    const since = Date.now() - LEDGER_RECENT_DAYS * 86_400_000;
    const keep: string[] = [];
    for (const line of fs.readFileSync(ledgerFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line) as Record<string, unknown>;
        if (!(Date.parse(typeof j.ended_at === "string" ? j.ended_at : "") >= since)) continue;
        if (typeof j.task !== "string" && !j.parent_spend) continue;
        const spend = j.spend as { usd?: unknown; usd_partial?: unknown } | undefined;
        const ps = j.parent_spend as { to?: unknown; project?: unknown; usd?: unknown } | undefined;
        keep.push(
          JSON.stringify({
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
          }),
        );
      } catch {
        // a damaged line is not a run
      }
    }
    let bytes = 0;
    let from = keep.length;
    while (from > 0 && bytes + keep[from - 1].length + 1 <= LEDGER_RECENT_MAX_BYTES)
      bytes += keep[--from].length + 1;
    const out = path.join(this._stateDir, LEDGER_RECENT_FILE);
    fs.writeFileSync(
      `${out}.tmp`,
      keep
        .slice(from)
        .map(l => `${l}\n`)
        .join(""),
    );
    fs.renameSync(`${out}.tmp`, out);
  }

  /** Every line of the ledger (a damaged line is skipped); none when it was never written. */
  public readLedger(): LedgerEntry[] {
    const fp = path.join(this._stateDir, LEDGER_FILE);
    return fs.existsSync(fp) ? parseLedger(fs.readFileSync(fp, "utf8")) : [];
  }

  /** The cost rows (`taskCostRows`) of the queue lines `tasks` over the WHOLE ledger, not its recent window: the plan pane's Failed header counts a line whose runs are older than `ledger-recent.jsonl`. The index is rebuilt only when the ledger's size or mtime moved. */
  public readLedgerTaskRows(tasks: readonly string[]): string[] {
    const fp = path.join(this._stateDir, LEDGER_FILE);
    let st: fs.Stats;
    try {
      st = fs.statSync(fp);
    } catch {
      return [];
    }
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (this._taskRows?.stamp !== stamp)
      this._taskRows = { stamp, rows: taskCostRows(fs.readFileSync(fp, "utf8")) };
    return tasks.flatMap(t => this._taskRows?.rows.get(t) ?? []);
  }

  /** The queue files sessions name through `context.queue_file`, sorted: the dashboard asks on every queue poll. */
  public queueFiles(): string[] {
    const files = [...this._scanHeads().values()].map(h => h.head.queueFile);
    return [...new Set(files.filter((f): f is string => typeof f === "string" && f !== ""))].sort();
  }

  /**
   * The sessions whose head is `wanted`, read now. For a repeated scan (a queue poll, the watchdog): a file is parsed
   * only when it changed or its session is wanted, not for every finished session of the directory.
   */
  public readWhere(wanted: (head: SessionHead) => boolean): SessionState[] {
    return [...this._scanHeads()]
      .filter(([, h]) => wanted(h.head))
      .map(([id]) => this._readListed(id))
      .filter((s): s is SessionState => s !== null);
  }

  /** Every session's head by id; a session file is parsed for it only when its stamp moved. */
  private _scanHeads(): ReadonlyMap<string, { stamp: string; head: SessionHead }> {
    const next = new Map<string, { stamp: string; head: SessionHead }>();
    for (const id of this.list()) {
      try {
        const st = fs.statSync(this._filePath(id));
        const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
        const hit = this._heads.get(id);
        if (hit?.stamp === stamp) next.set(id, hit);
        else {
          const state = this.read(id);
          if (state !== null) next.set(id, { stamp, head: sessionHead(state) });
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw this._unreadable(id, err);
      }
    }
    this._heads = next;
    return next;
  }

  /** A listed session; null when it was deleted since. */
  private _readListed(id: string): SessionState | null {
    try {
      return this.read(id);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw this._unreadable(id, err);
    }
  }

  private _unreadable(id: string, err: unknown): Error {
    const message = `Cannot read session ${id}: ${err instanceof Error ? err.message : String(err)}`;
    console.error(message);
    return new Error(message, { cause: err });
  }

  /** A JSON file of the state directory (an operator's setting), or null when absent or damaged. */
  public readStateJson(name: string): unknown {
    try {
      return JSON.parse(fs.readFileSync(path.join(this._stateDir, name), "utf8"));
    } catch {
      return null;
    }
  }

  /** The watchdog's clock, shared by every server of this state directory; undefined when none or damaged. */
  public readWatchClock(): WatchClock | undefined {
    const raw = this.readStateJson(WATCH_CLOCK_FILE) as Partial<WatchClock> | null;
    return typeof raw?.last === "number" && Array.isArray(raw.gaps)
      ? { last: raw.last, gaps: raw.gaps }
      : undefined;
  }

  public writeWatchClock(clock: WatchClock): void {
    const fp = path.join(this._stateDir, WATCH_CLOCK_FILE);
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.mkdirSync(this._stateDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(clock));
    fs.renameSync(tmp, fp);
  }

  public list(): string[] {
    if (!fs.existsSync(this._stateDir)) return [];
    return fs
      .readdirSync(this._stateDir)
      .filter(f => f.endsWith(".json") && !NON_SESSION_FILES.has(f))
      .map(f => f.replace(/\.json$/, ""));
  }

  public delete(sessionId: string): boolean {
    const fp = this._filePath(sessionId);
    if (!fs.existsSync(fp)) return false;
    fs.unlinkSync(fp);
    return true;
  }

  public readAll(): SessionState[] {
    return this.list()
      .map(id => this._readListed(id))
      .filter((s): s is SessionState => s !== null);
  }

  /**
   * Keep only the `keep` most recently updated terminal sessions; delete older ones.
   * Active sessions are untouched. Corrupt/unreadable session files are also deleted.
   *
   * No plan-referenced-session guard is needed here (unlike workflow-cleanup.mjs):
   * plan resume requires an active stack, while this only prunes empty-stack
   * (terminal) sessions, so the two sets can never collide.
   */
  public pruneTerminal(keep: number): void {
    const sessions: SessionState[] = [];
    for (const id of this.list()) {
      try {
        const s = this.read(id);
        if (s) sessions.push(s);
      } catch (e) {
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
export function prunePolicy(
  sessions: SessionState[],
  keep: number,
  del: (sessionId: string) => void,
): void {
  if (keep < 0) throw new Error(`prunePolicy: keep must be >= 0, got ${keep}`);
  const terminal = sessions.filter(s => s.stack?.length === 0);
  // A terminal child of a parent that is not itself terminal (still running)
  // stays: the parent's ledger spend sums its children's agents when it ends,
  // and a pruned child would drop out of that sum. A parent with no session file
  // counts as terminal, so its orphan children age out as usual.
  const allIds = new Set(sessions.map(s => s.session_id));
  const terminalIds = new Set(terminal.map(s => s.session_id));
  // A session whose `detach:` job has not ended stays too: its result has nowhere else to go.
  const retainable = terminal.filter(
    s =>
      !hasLiveDetached(s) &&
      (!s.parent_session_id ||
        terminalIds.has(s.parent_session_id) ||
        !allIds.has(s.parent_session_id)),
  );
  retainable.sort(
    (a, b) => b.updated_at.localeCompare(a.updated_at) || b.session_id.localeCompare(a.session_id),
  );
  for (const s of retainable.slice(keep)) del(s.session_id);
}
