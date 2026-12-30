// The SessionStart hook's access to the sessions — hooks/workflow-start.mjs runs:
//   node build/session-cli.js pickup <state-dir> <resumed-conversation-id> <claude-pid>
//   node build/session-cli.js active <state-dir> <claude-pid>
//   node build/session-cli.js restamp <state-dir> <old-id> <new-id> <claude-pid>
//   node build/session-cli.js record-turn <state-dir> ended|running   (hook payload on stdin)
//   node build/session-cli.js claim-owner-notice|release-owner-notice <state-dir> <line-id> <session> <since>   (the pane)
//   node build/session-cli.js claim|prepare|release|confirm-handback <state-dir> <conversation> <session> <hand-back id> [token]   (the pane)
//   node build/session-cli.js claim|prepare|release|confirm|refuse-driver-wake <state-dir> <conversation> <session> <key> [token] [reason]   (the pane)
//   node build/session-cli.js claim-pickup-wake <state-dir> <conversation> [now-ms [idle|busy]]   (the pane)
//   node build/session-cli.js settle-pickup-wake <state-dir> <conversation>   (the pane)
//   node build/session-cli.js prepare|release|confirm-pickup-wake <state-dir> <conversation> <token>   (the pane)
// and prints what it prints. No server is involved: the hook runs before the
// new process's server answers, and writes go through Storage's file locks.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import lockfile from "proper-lockfile";
import { isCloudAnswer, takeCloudAnswer } from "./cloud-question.js";
import { recordCloudRun } from "./cloud-status.js";
import { PARENT_ANSWER_KEY } from "./stale.js";
import { ownerConversation } from "./owner-pid.js";
import { Storage } from "./storage.js";
import { CLAUDE_LIMIT_WAKE_KEY, LOCK_STALE_MS, type SessionState } from "./types.js";
import type { IsRoute } from "./agent-link.js";
import type { Loader } from "./loader.js";
import { workflowLoader } from "./workflow-dirs.js";
import { Engine, MAIN_WAKE_OWED_KEY, OWNER_WAKE_CLAIM_KEY, WAKE_OWED_KEY } from "./engine.js";
import {
  recordClaudeLimit,
  recordClaudeStatusline,
  type ClaudeLimitWake,
} from "./claude-limit-wake.js";
import { Executor } from "./executor.js";
import { handbackWake, type HandbackAction } from "./handback.js";
import { liveHumanWait } from "./human-wait.js";
import { readQueue } from "./queue.js";
import { changeWakeClaim, type WakeAction, type WakeClaim } from "./wake-claim.js";
import {
  PickupFailure,
  STATUS_TOOL,
  activeSubtree,
  dispatcherHandoffOf,
  dispatcherHolds,
  dispatcherSplit,
  drivenByRootAgent,
  pickUpConversation,
  restampConversation,
  stepNote,
  subAgentLines,
  where,
  type MigrateNestedDispatcher,
} from "./takeover.js";

class PickupReportFailure extends Error {
  constructor(
    readonly report: string,
    failure: PickupFailure,
  ) {
    super(failure.message, { cause: failure.cause });
  }
}

function stackOf(s: SessionState): string {
  return s.stack.length > 1
    ? ` (stack: ${s.stack.map(f => `${f.workflow} @ ${f.current_state}`).join(" > ")})`
    : "";
}

function childrenOf(sessions: readonly SessionState[]): Map<string, SessionState[]> {
  const map = new Map<string, SessionState[]>();
  for (const s of sessions) {
    if (!s.parent_session_id) continue;
    const list = map.get(s.parent_session_id) ?? [];
    list.push(s);
    map.set(s.parent_session_id, list);
  }
  return map;
}

/** Below `id`, parents first. */
function descendants(id: string, children: Map<string, SessionState[]>): SessionState[] {
  const out: SessionState[] = [];
  for (const c of children.get(id) ?? []) out.push(c, ...descendants(c.session_id, children));
  return out;
}

/**
 * `source: resume`: take this conversation's sessions over for `pid` and say
 * so — each picked-up root, the exec it stopped in, and its sub-agent sessions
 * with the SendMessage that wakes each agent. Empty when there was nothing.
 */
export async function pickupReport(
  storage: Storage,
  resumedConversation: string,
  pid: number,
  at: string = new Date().toISOString(),
  routeOf?: (parent: SessionState) => IsRoute,
  migrateNestedDispatcher?: MigrateNestedDispatcher,
  ownerId = resumedConversation,
  recordWake?: (roots: readonly SessionState[]) => Promise<void>,
  resumeHuman?: (session: SessionState) => SessionState,
): Promise<string> {
  try {
    const roots = await pickUpConversation(
      storage,
      resumedConversation,
      pid,
      at,
      ownerId,
      migrateNestedDispatcher,
      resumeHuman,
    );
    await recordWake?.(roots);
    return formatPickupReport(storage, roots, pid, ownerId, routeOf);
  } catch (error) {
    if (!(error instanceof PickupFailure)) throw error;
    await recordWake?.(error.completed);
    throw new PickupReportFailure(
      formatPickupReport(storage, error.completed, pid, ownerId, routeOf),
      error,
    );
  }
}

function formatPickupReport(
  storage: Storage,
  roots: readonly SessionState[],
  pid: number,
  ownerId: string,
  routeOf?: (parent: SessionState) => IsRoute,
): string {
  if (roots.length === 0) return "";
  const active = storage.readAll().filter(s => s.stack?.length > 0);
  const children = childrenOf(active);
  const byId = new Map(active.map(s => [s.session_id, s]));
  const lines = [
    "WORKFLOW SESSIONS PICKED UP — this conversation's previous process left them; this process owns them now. Do NOT call start() or resume():",
  ];
  for (const root of roots) {
    lines.push(`  picked up: ${root.session_id} @ ${where(root)}${stackOf(root)}`);
    if (root.human_resume_warning) lines.push(`    ${root.human_resume_warning}`);
    const note = stepNote(root);
    if (note)
      lines.push(
        `    ${note.text}${note.fate === "running" ? " — the first status() / transition() of the session takes it over" : ""}`,
      );
    // a descendant another live process runs was not handed over
    const subs = descendants(root.session_id, children).filter(
      s => !s.suspended_at && s.context.claude_code_pid === pid && s.claude_session_id === ownerId,
    );
    for (const sub of subs)
      if (sub.human_resume_warning)
        lines.push(`    ${sub.session_id}: ${sub.human_resume_warning}`);
    // under a dispatcher agent only the task sessions of its `tasks` key (and what runs below them) are its to wake
    const { lines: dispatcher, mine } = dispatcherSplit(root, subs, byId, "    ");
    if (dispatcher.length > 0) lines.push(...dispatcher);
    if (mine.length > 0) {
      lines.push(
        "    sessions below it continue as they are — wake each sub-agent (only you can: SendMessage is your tool); one no agent drives is yours; an earlier visit's agent of a `driver:` workflow's state is not woken:",
        ...subAgentLines(
          mine,
          STATUS_TOOL,
          "      ",
          s => drivenByRootAgent(s, root.session_id, byId),
          s => (s.parent_session_id ? byId.get(s.parent_session_id) : undefined),
          routeOf,
        ),
      );
    }
  }
  lines.push(
    `Call ${STATUS_TOOL}({ session_id }) of each picked-up session for the full prompt of its state.`,
  );
  return lines.join("\n");
}

/**
 * `source: compact` / `clear`: the active sessions of process `pid` as a tree —
 * the hook's output lands in the new context, so the agent knows where it is.
 * Empty when there are none.
 */
export function activeReport(storage: Storage, pid: number): string {
  const active = storage
    .readAll()
    .filter(s => s.stack?.length > 0 && !s.suspended_at && s.context.claude_code_pid === pid);
  if (active.length === 0) return "";
  const ids = new Set(active.map(s => s.session_id));
  const children = childrenOf(active);
  const lines = ["ACTIVE WORKFLOW SESSIONS of this process — where you are:"];
  const walk = (s: SessionState, depth: number): void => {
    const lead = depth === 0 ? "  " : `${"  ".repeat(depth + 1)}↳ `;
    const agent = s.agent_id ? ` [agent ${s.agent_id}]` : "";
    const note = stepNote(s);
    lines.push(
      `${lead}${s.session_id}: ${where(s)}${stackOf(s)}${agent}${note ? ` [${note.text}]` : ""}`,
    );
    for (const c of children.get(s.session_id) ?? []) walk(c, depth + 1);
  };
  for (const s of active) if (!s.parent_session_id || !ids.has(s.parent_session_id)) walk(s, 0);
  lines.push(`Call ${STATUS_TOOL}({ session_id }) for the full prompt of a session's state.`);
  return lines.join("\n");
}

/** The workflows the server loads (`workflowLoader`), for the route test of each session's own workflow. */
export function cliLoader(): Loader {
  return workflowLoader();
}

// A host ACK only says that the message was queued. Allow two normal pane refresh
// intervals for the dispatcher to act before asking main to resume it.
const DISPATCHER_WAKE_GRACE_MS = 30_000;

/** A delivered wake whose cause still stands this long after is sent again, this many sends in all. */
const WAKE_REDELIVERY_MS = 5 * 60_000;
const WAKE_DELIVERIES = 3;
const WAKE_RETRY_KEY = "owner_wake_retry";

/** The sends of `wake_owed` so far; `due` is when the next is owed, absent once no further one is. */
interface WakeRetry {
  wake: string;
  tries: number;
  due?: number;
  /** The last send arrived: no claim of this wake until `due`, none at all without one, whoever holds the claim slot. */
  delivered?: true;
}

/** `main_wake_owed`: `delivered` is the id main received, so a later rewrite under a new id is owed again. */
interface MainWake {
  id?: string;
  delivered?: string;
  allowAgent?: boolean;
  message?: string;
  baseMessage?: string;
  questions?: unknown[];
  /** The text that says a dispatcher ignored wake `wake`; it goes once that cause does. */
  gaveUp?: { wake: string; text: string };
}

/**
 * `text` added to the main wake under a new id: a delivered one stays in the context, so waiting for the slot to empty
 * could tell main nothing at all. An earlier message survives only while undelivered and meant for a linked agent too.
 */
function withMainMessage(saved: MainWake | undefined, wake: string, text: string): MainWake {
  const owed = saved?.allowAgent === true && saved.delivered !== saved.id ? saved : undefined;
  const base = owed?.baseMessage ?? (owed?.questions ? undefined : owed?.message);
  return {
    ...owed,
    id: randomUUID(),
    allowAgent: true,
    gaveUp: { wake, text },
    baseMessage: [base, text].filter(Boolean).join("\n\n"),
    message: [owed?.message, text].filter(Boolean).join("\n\n"),
  };
}

/** The main wake without its give-up text, under its own id; undefined when nothing else is in it. */
function withoutGiveUp(owed: MainWake): MainWake | undefined {
  const { gaveUp, ...rest } = owed;
  const strip = (s: string | undefined) =>
    s
      ?.split("\n\n")
      .filter(part => part !== gaveUp?.text)
      .join("\n\n") || undefined;
  const message = strip(rest.message);
  return message ? { ...rest, message, baseMessage: strip(rest.baseMessage) } : undefined;
}

/** A wake's cause the engine can tell is still there: a parent answer held, or admitted lines at `dispatch`. */
function wakeCauseStands(storage: Storage, session: SessionState): boolean {
  if (session.stack[session.active_frame]?.current_state === "dispatch") return true;
  return activeSubtree(storage, session.session_id)
    .slice(1)
    .some(id => {
      const answer = storage.read(id)?.context.parent_answer;
      return typeof answer === "string" && answer.trim() !== "";
    });
}

async function ownerWake(
  storage: Storage,
  action: WakeAction,
  owner: string,
  id: string,
  key: string,
  token?: string,
): Promise<string> {
  let reply = "";
  await storage.update(id, current => {
    if (!current?.stack.length || current.claude_session_id !== owner || current.suspended_at)
      return null;
    const context = { ...current.context };
    const main = context[MAIN_WAKE_OWED_KEY] as MainWake | undefined;
    const owed = context[WAKE_OWED_KEY];
    const agentWake = typeof owed === "string" ? owed : "";
    const dispatcher = dispatcherHandoffOf(current);
    const campaign = dispatcher ?? current.stack[current.active_frame]?.dispatcher;
    const agent = campaign ? campaign.agent_id : current.agent_id;
    const directKey = `agent:${agentWake}`;
    const direct = agentWake && agent && key === directKey;
    const handoffKey = `agent-main:${agentWake}`;
    const handoff = agentWake && agent && key === handoffKey;
    const mainWake =
      main?.id &&
      main.delivered !== main.id &&
      (!agent || main.allowAgent === true) &&
      key === `main:${main.id}`;
    if (mainWake && main.gaveUp && (action === "claim" || action === "prepare")) {
      if (main.gaveUp.wake !== agentWake || !wakeCauseStands(storage, current)) {
        const rest = withoutGiveUp(main);
        if (rest) context[MAIN_WAKE_OWED_KEY] = rest;
        else delete context[MAIN_WAKE_OWED_KEY];
        return { ...current, context };
      }
    }
    // Recorded on the message itself: another wake may hold the claim slot by now, and take it again later.
    if (mainWake && action === "confirm")
      context[MAIN_WAKE_OWED_KEY] = { ...main, delivered: main.id };
    const limit = context[CLAUDE_LIMIT_WAKE_KEY] as ClaudeLimitWake | undefined;
    if (limit && limit.dispatcher === dispatcher?.agent_id) {
      const limitKey = `limit:${limit.dueAt}`;
      const saved = context[OWNER_WAKE_CLAIM_KEY];
      if (key === limitKey) {
        if (Date.now() < limit.dueAt) return null;
        const change = changeWakeClaim(limit.claim, action, key, token);
        if (!change) return null;
        reply = change.reply;
        context[CLAUDE_LIMIT_WAKE_KEY] = {
          ...limit,
          claim: change.claim,
          ...(action === "confirm"
            ? { deliveredHistory: current.history.length, coveredWake: agentWake }
            : {}),
        };
        return { ...current, context };
      }
      if (
        (direct || handoff) &&
        (action === "claim" || action === "prepare") &&
        (limit.coveredWake === agentWake || (limit.claim !== limitKey && saved !== handoffKey))
      )
        return null;
    }
    if (!direct && !handoff && !mainWake) return null;
    let saved = context[OWNER_WAKE_CLAIM_KEY];
    const verifiedKey = `agent-moved:${agentWake}`;
    const sent = context[WAKE_RETRY_KEY] as WakeRetry | undefined;
    const retry = sent?.wake === agentWake ? sent : undefined;
    if ((direct || handoff) && action === "claim" && retry?.delivered) {
      if (retry.due === undefined || Date.now() < retry.due) return null;
      const spent: WakeRetry = { wake: agentWake, tries: retry.tries, delivered: true };
      if (!wakeCauseStands(storage, current)) {
        context[WAKE_RETRY_KEY] = spent;
        return { ...current, context };
      }
      if (retry.tries >= WAKE_DELIVERIES) {
        context[WAKE_RETRY_KEY] = spent;
        const text = `The dispatcher agent ${agent} was woken ${retry.tries} times and session ${id} still holds a parent answer it has not relayed or admitted lines it has not started. Send exactly: SendMessage({ to: "${agent}", message: "dispatch" }). If that changes nothing, spawn a replacement from status({ session_id: "${id}", key: "dispatcher_call" }).`;
        context[MAIN_WAKE_OWED_KEY] = withMainMessage(main, agentWake, text);
        return { ...current, context };
      }
      context[WAKE_RETRY_KEY] = { wake: agentWake, tries: retry.tries + 1 };
      if (saved === handoffKey || saved === verifiedKey) {
        delete context[OWNER_WAKE_CLAIM_KEY];
        saved = undefined;
      }
    }
    const claim = saved && typeof saved === "object" ? (saved as WakeClaim) : undefined;
    if ((direct || handoff) && saved === verifiedKey) return null;
    if (direct && saved === handoffKey) return null;
    if (direct && action === "claim" && claim?.key === handoffKey) {
      reply = "fallback";
      return null;
    }
    if (direct && saved === key) saved = undefined; // A legacy ACK without evidence of progress.

    const attempt = claim?.key === directKey ? claim.dispatcher : undefined;
    if ((direct || handoff) && action === "claim" && attempt?.agent === agent) {
      if (
        current.history
          .slice(attempt.history)
          .some(
            h =>
              h.actor !== "engine" &&
              (h.via !== undefined || (h.event === "context_set" && h.actor === agent)),
          )
      ) {
        if (retry) context[WAKE_RETRY_KEY] = { ...retry, delivered: true };
        return { ...current, context: { ...context, [OWNER_WAKE_CLAIM_KEY]: verifiedKey } };
      }
      if (direct && Date.now() >= attempt.deadline) {
        reply = "fallback";
        return null;
      }
    }
    if (direct && action === "confirm") return null;
    if (direct && action === "claim" && attempt && attempt.agent !== agent) saved = undefined;
    const change = changeWakeClaim(
      saved,
      action,
      key,
      token,
      key.startsWith("main:") && typeof context.claude_code_pid === "number"
        ? context.claude_code_pid
        : undefined,
    );
    if (!change) {
      // A confirm of the sent message stands when another wake's claim took the slot meanwhile.
      // `saved` is another wake's claim object, or the key string its confirm left.
      const overtaken = saved !== undefined && (claim?.key ?? saved) !== key;
      if (!mainWake || action !== "confirm" || !overtaken) return null;
      reply = "ok";
      return { ...current, context };
    }
    if ((direct || handoff) && action === "prepare") {
      context[WAKE_RETRY_KEY] = {
        wake: agentWake,
        tries: retry?.tries ?? 1,
        due: Date.now() + WAKE_REDELIVERY_MS,
      };
    }
    if (handoff && action === "confirm" && retry)
      context[WAKE_RETRY_KEY] = { ...retry, delivered: true };
    reply =
      action === "prepare" && main?.questions && key === `main:${main.id}`
        ? `${change.reply}\n${main.message ?? ""}`
        : change.reply;
    if (change.claim === undefined) delete context[OWNER_WAKE_CLAIM_KEY];
    else if (direct && action === "prepare" && agent && typeof change.claim === "object") {
      context[OWNER_WAKE_CLAIM_KEY] = {
        ...change.claim,
        dispatcher: {
          agent,
          history: current.history.length,
          deadline: Date.now() + DISPATCHER_WAKE_GRACE_MS,
        },
      };
      reply = `ok\n${agent}`;
    } else context[OWNER_WAKE_CLAIM_KEY] = change.claim;
    return { ...current, context };
  });
  return reply;
}

/** Whether the session's queue line still awaits a slot: a driver woken then could not take its route. */
function lineStillAwaits(session: SessionState): boolean {
  const { queue_file: file, task } = session.context;
  if (typeof file !== "string" || typeof task !== "string") return false;
  try {
    return readQueue(file).lines.some(l => l.id === task && l.status === "awaiting");
  } catch {
    return true; // an unreadable queue admits nothing: try again at the next refresh
  }
}

/**
 * The wake of the linked driver of an answered human wait (`answer.driver`), sent by the pane once the line runs:
 * `prepare` answers `ok` and the agent, `confirm` records the delivery, `refuse` records that the host delivered
 * nothing (the driver is gone) and wakes whoever spawns drivers at once. `key` is `driver:<answer time>`.
 */
async function driverWake(
  storage: Storage,
  action: WakeAction | "refuse",
  owner: string,
  id: string,
  key: string,
  token?: string,
  reason?: string,
): Promise<string> {
  let reply = "";
  let gone: SessionState | undefined;
  await storage.update(id, current => {
    reply = "";
    gone = undefined;
    if (!current?.stack.length || current.claude_session_id !== owner || current.suspended_at)
      return null;
    const wait = liveHumanWait(current);
    const answer = wait?.answer;
    const driver = answer?.driver;
    if (!wait || !answer || !driver || key !== `driver:${answer.at}`) return null;
    if (driver.agent !== current.agent_id || driver.delivered_at || driver.refused) return null;
    if ((action === "claim" || action === "prepare") && lineStillAwaits(current)) return null;
    const change = changeWakeClaim(
      driver.claim,
      action === "refuse" ? "release" : action,
      key,
      token,
    );
    if (!change) return null;
    reply = action === "prepare" ? `ok\n${driver.agent}` : change.reply;
    const now = new Date().toISOString();
    const next =
      action === "confirm"
        ? { agent: driver.agent, delivered_at: now }
        : action === "refuse"
          ? { agent: driver.agent, refused: { at: now, reason: reason ?? "no reason given" } }
          : { agent: driver.agent, claim: change.claim };
    const updated: SessionState = {
      ...current,
      human_wait: { ...wait, answer: { ...answer, driver: next } },
      // the driver got the wake now: its silence is counted from here
      ...(action === "confirm" ? { updated_at: now } : {}),
    };
    if (action === "refuse") gone = updated;
    return updated;
  });
  if (gone) await wakeSpawner(storage, gone);
  return reply;
}

/** A wake owed to whoever spawns the drivers of `session`: its dispatcher agent, else the main conversation. */
async function wakeSpawner(storage: Storage, session: SessionState): Promise<void> {
  if (!session.parent_session_id) return;
  await storage.update(session.parent_session_id, parent => {
    if (!parent?.stack.length || parent.suspended_at) return null;
    if (dispatcherHandoffOf(parent)?.agent_id)
      return {
        ...parent,
        context: { ...parent.context, [WAKE_OWED_KEY]: `answer:${randomUUID()}` },
      };
    if (parent.context[MAIN_WAKE_OWED_KEY]) return null;
    return {
      ...parent,
      context: {
        ...parent.context,
        [MAIN_WAKE_OWED_KEY]: {
          id: randomUUID(),
          message: `The driver of task session ${session.session_id} is gone. Run status({ session_id: "${parent.session_id}" }) and follow its STALE line.`,
        },
      },
    };
  });
}

type TurnState = "ended" | "running";

const CONVERSATION_ID = /^[a-zA-Z0-9_-]+$/;

function turnStateFile(stateDir: string, conversation: string): string {
  if (!CONVERSATION_ID.test(conversation)) throw new Error("invalid turn conversation ID");
  return path.join(stateDir, `turn-state-${conversation}`);
}

/**
 * The turn boundary hooks (UserPromptSubmit, Stop, StopFailure) record where the conversation's
 * last turn stands, so the next process's pickup can tell a window waiting for the user from a
 * turn the old process was cut off in. The file outlives the process and the SessionEnd hook.
 */
function recordTurn(stateDir: string, state: TurnState, payload: unknown): void {
  const id = (payload as { session_id?: unknown } | null)?.session_id;
  if (typeof id !== "string" || !CONVERSATION_ID.test(id)) return;
  const file = turnStateFile(stateDir, id);
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, state);
  fs.renameSync(tmp, file);
}

/** True only when a recorded turn state of one of the conversations says its last turn ended with Stop. */
function lastTurnEnded(stateDir: string, conversations: readonly string[]): boolean {
  for (const id of new Set(conversations)) {
    if (!CONVERSATION_ID.test(id)) continue;
    try {
      return fs.readFileSync(turnStateFile(stateDir, id), "utf8") === "ended";
    } catch {
      // not recorded under this id: try the next one
    }
  }
  return false;
}

/** Work a picked-up root still carries on: an exec step, a linked agent, a dispatcher campaign or live sessions below it. */
function holdsRunningWork(storage: Storage, root: SessionState): boolean {
  if (root.agent_id || stepNote(root) || dispatcherHolds(root)) return true;
  const active = storage.readAll().filter(s => s.stack?.length > 0);
  return descendants(root.session_id, childrenOf(active)).length > 0;
}

/**
 * The pickup wake starts a turn with no user message: only for a root whose previous process was
 * cut off mid-turn (no Stop recorded, or a StopFailure) or that still has work running.
 */
function pickupWakeRoots(
  storage: Storage,
  stateDir: string,
  conversations: readonly string[],
  roots: readonly SessionState[],
): SessionState[] {
  if (!lastTurnEnded(stateDir, conversations)) return [...roots];
  return roots.filter(root => holdsRunningWork(storage, root));
}

const OWNER_NOTICE_DIR = "owner-notified";
const OWNER_NOTICE_KEEP_MS = 30 * 24 * 3600 * 1000;

function ownerNoticeFile(stateDir: string, id: string, session: string, since: string): string {
  const key = JSON.stringify([id, session, since]);
  return path.join(
    stateDir,
    OWNER_NOTICE_DIR,
    createHash("sha256").update(key).digest("hex").slice(0, 32),
  );
}

/**
 * The record that the owner was told of ONE human wait (a line id, the wait's session and its start).
 * `claim` creates it atomically and answers `claimed` to the one process that did, so a pane refresh,
 * a restarted module and a second window never notify twice; `release` takes it back when the
 * notification itself could not go out. Records older than a month are dropped on a claim.
 */
function ownerNotice(
  stateDir: string,
  action: "claim" | "release",
  id: string,
  session: string,
  since: string,
): string {
  const file = ownerNoticeFile(stateDir, id, session, since);
  if (action === "release") {
    fs.rmSync(file, { force: true });
    return "";
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.closeSync(fs.openSync(file, "wx"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "";
    throw error;
  }
  for (const name of fs.readdirSync(path.dirname(file))) {
    const old = path.join(path.dirname(file), name);
    try {
      if (Date.now() - fs.statSync(old).mtimeMs > OWNER_NOTICE_KEEP_MS)
        fs.rmSync(old, { force: true });
    } catch {
      // a record another process removed meanwhile
    }
  }
  if (id === OWNER_NOTICE_PICKUP)
    logPickupWake(stateDir, "stalled", `session=${session} posted=${since}: owner notified`);
  return "claimed";
}

/** The line id the pane claims its "picked-up campaign stands still" notice under. */
const OWNER_NOTICE_PICKUP = "pickup-wake";

/** The submit being made: claimed at `at`; `roots` and `turn` are set by `prepare`. */
type PickupAttempt = { at: number; retry: boolean; roots?: string[]; turn?: number };
/** Submits the host took that no turn has answered yet; `turn` is the turn state's stamp before the last one. */
type PickupSent = { roots: string[]; tries: number; next: number; turn: number };
/** `roots` are those no turn has answered yet: the record lives until one has. */
type PickupWake = {
  roots: string[];
  posted?: number;
  claim?: unknown;
  attempt?: PickupAttempt;
  sent?: PickupSent;
};

/** The waits between the submits of one unanswered wake; the last one repeats. */
const PICKUP_RETRY_MS = [2, 4, 8, 15, 30].map(minutes => minutes * 60_000);
const PICKUP_LOG_MAX_BYTES = 256 * 1024;

/** One line per step of a pickup wake, kept after its record is gone. */
function logPickupWake(stateDir: string, step: string, detail: string): void {
  const file = path.join(stateDir, "pickup-wake.log");
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > PICKUP_LOG_MAX_BYTES)
      fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${step} ${detail}\n`);
  } catch {
    // the log never fails a wake
  }
}

/** When the conversation's turn state was last written; 0 with none. */
function turnStamp(stateDir: string, conversation: string): number {
  try {
    return fs.statSync(turnStateFile(stateDir, conversation)).mtimeMs;
  } catch {
    return 0;
  }
}

/** A turn of the conversation ended (Stop) after the last submit: a submit's return alone proves no turn. */
function pickupAnswered(stateDir: string, conversation: string, sent: PickupSent): boolean {
  return lastTurnEnded(stateDir, [conversation]) && turnStamp(stateDir, conversation) !== sent.turn;
}

function sentPickup(sent: PickupSent | undefined, attempt: PickupAttempt): PickupSent {
  const tries = (sent?.tries ?? 0) + 1;
  return {
    roots: [...new Set([...(sent?.roots ?? []), ...(attempt.roots ?? [])])],
    tries,
    next: attempt.at + PICKUP_RETRY_MS[Math.min(tries, PICKUP_RETRY_MS.length) - 1],
    turn: attempt.turn ?? 0,
  };
}

function pickupWakeFile(stateDir: string, owner: string, pid: number): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(owner)) throw new Error("invalid pickup wake conversation ID");
  return path.join(stateDir, `pickup-wake-${owner}-${pid}`);
}

function savePickupWake(file: string, wake: PickupWake): void {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(wake));
  fs.renameSync(tmp, file);
}

function lockPickupWake(file: string): Promise<() => Promise<void>> {
  return lockfile.lock(file, {
    realpath: false,
    stale: LOCK_STALE_MS,
    retries: { retries: 100, minTimeout: 5, maxTimeout: 50, randomize: true },
  });
}

async function movePickupWake(
  stateDir: string,
  from: string,
  to: string,
  pid: number,
): Promise<void> {
  const oldFile = pickupWakeFile(stateDir, from, pid);
  const newFile = pickupWakeFile(stateDir, to, pid);
  const files = [oldFile, newFile].sort();
  const unlockFirst = await lockPickupWake(files[0]);
  try {
    const unlockSecond = await lockPickupWake(files[1]);
    try {
      if (!fs.existsSync(oldFile)) return;
      const old = JSON.parse(fs.readFileSync(oldFile, "utf8")) as PickupWake;
      const current = fs.existsSync(newFile)
        ? (JSON.parse(fs.readFileSync(newFile, "utf8")) as PickupWake)
        : undefined;
      // An old claim refers to the previous conversation; let the pane claim again. A submit
      // under way still counts, so the new conversation does not send it twice at once.
      const inFlight = (old.claim as Partial<WakeClaim> | undefined)?.state === "sent-unconfirmed";
      const moved = inFlight && old.attempt?.roots ? sentPickup(old.sent, old.attempt) : old.sent;
      const sent = [moved, current?.sent].filter(s => s !== undefined);
      const posted = [old.posted, current?.posted].filter(p => p !== undefined);
      savePickupWake(newFile, {
        ...current,
        roots: [...new Set([...(current?.roots ?? []), ...old.roots])],
        ...(posted.length ? { posted: Math.min(...posted) } : {}),
        ...(sent.length
          ? {
              sent: {
                roots: [...new Set(sent.flatMap(s => s.roots))],
                tries: Math.max(...sent.map(s => s.tries)),
                next: Math.max(...sent.map(s => s.next)),
                // only a turn of the new conversation answers it from here
                turn: turnStamp(stateDir, to),
              },
            }
          : {}),
      });
      fs.unlinkSync(oldFile);
      logPickupWake(stateDir, "moved", `pid=${pid} conversation=${from} to=${to}`);
    } finally {
      await unlockSecond();
    }
  } finally {
    await unlockFirst();
  }
}

async function postPickupWake(
  stateDir: string,
  owner: string,
  pid: number,
  roots: readonly SessionState[],
): Promise<void> {
  if (roots.length === 0) return;
  const file = pickupWakeFile(stateDir, owner, pid);
  const unlock = await lockPickupWake(file);
  try {
    const previous = fs.existsSync(file)
      ? (JSON.parse(fs.readFileSync(file, "utf8")) as PickupWake)
      : undefined;
    const ids = roots.map(s => s.session_id);
    savePickupWake(file, {
      ...previous,
      posted: previous?.posted ?? Date.now(),
      roots: [...new Set([...(previous?.roots ?? []), ...ids])],
    });
    logPickupWake(stateDir, "posted", `pid=${pid} conversation=${owner} roots=${ids.join(",")}`);
  } finally {
    await unlock();
  }
}

/**
 * Confirms the submits a turn has ended after. Returns the record left to deliver: `wake` itself when
 * nothing was answered, undefined when all was and the record is gone. Call under the record's lock.
 */
function confirmPickup(
  stateDir: string,
  owner: string,
  file: string,
  wake: PickupWake,
  who: string,
): PickupWake | undefined {
  const { sent } = wake;
  if (!sent || !pickupAnswered(stateDir, owner, sent)) return wake;
  const rest = wake.roots.filter(id => !sent.roots.includes(id));
  logPickupWake(
    stateDir,
    "confirmed",
    `${who} roots=${sent.roots.join(",")} a turn ended after submit ${sent.tries}`,
  );
  if (!rest.length) {
    fs.unlinkSync(file);
    return undefined;
  }
  const left = { ...wake, roots: rest, sent: undefined };
  savePickupWake(file, left);
  return left;
}

/** The pane's CLI is a direct child of Claude Code, just like its owner-wake CLI. */
async function pickupWake(
  stateDir: string,
  action: WakeAction | "settle",
  owner: string,
  args: readonly string[],
): Promise<string> {
  const pid = process.ppid;
  const token = action === "claim" ? undefined : args[0];
  const who = `pid=${pid} conversation=${owner}`;
  if (ownerConversation(stateDir, pid) !== owner) return "";
  const file = pickupWakeFile(stateDir, owner, pid);
  if (!fs.existsSync(file)) return "";
  const unlock = await lockPickupWake(file);
  try {
    if (!fs.existsSync(file) || ownerConversation(stateDir, pid) !== owner) return "";
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as PickupWake;
    if (action === "settle")
      return confirmPickup(stateDir, owner, file, saved, who) === saved ? "" : "answered";
    if (action === "claim") {
      const now = Number(args[0] ?? Date.now());
      const wake = confirmPickup(stateDir, owner, file, saved, who);
      if (!wake) return "";
      const fresh = wake.roots.some(id => !wake.sent?.roots.includes(id));
      // a retry waits for its time and for an idle session: the unanswered submit may still be queued
      const retry = !!wake.sent && now >= wake.sent.next && args[1] !== "busy";
      if (!fresh && !retry) return "";
      const change = changeWakeClaim(wake.claim, action, "pickup");
      if (!change) return "";
      savePickupWake(file, { ...wake, claim: change.claim, attempt: { at: now, retry } });
      logPickupWake(stateDir, "claimed", `${who} submit=${(wake.sent?.tries ?? 0) + 1}`);
      return change.reply;
    }
    const wake = saved;
    const change = changeWakeClaim(wake.claim, action, "pickup", token);
    if (!change) return "";
    const { attempt } = wake;
    const kept: PickupWake = { ...wake };
    delete kept.claim;
    delete kept.attempt;
    if (action === "release") {
      savePickupWake(file, kept);
      logPickupWake(stateDir, "released", `${who} the host did not take the prompt`);
      return change.reply;
    }
    // `confirm` says only that the host took the prompt: the record stays until a turn ends
    if (action === "confirm") {
      if (!attempt?.roots) return "";
      const sent = sentPickup(wake.sent, attempt);
      savePickupWake(file, { ...kept, sent });
      logPickupWake(
        stateDir,
        "submitted",
        `${who} roots=${attempt.roots.join(",")} submit=${sent.tries} retry_after=${new Date(sent.next).toISOString()}`,
      );
      return change.reply;
    }
    const storage = new Storage(stateDir, { eventLog: false });
    const asked = wake.roots.filter(id => attempt?.retry || !wake.sent?.roots.includes(id));
    const alive = asked
      .map(id => storage.read(id))
      .filter(
        (s): s is SessionState =>
          !!s?.stack?.length && !s.suspended_at && s.context.claude_code_pid === pid,
      );
    const roots = alive.filter(s => s.claude_session_id === owner);
    if (roots.length === 0) {
      // a handover restamps the sessions before it moves this record: keep it for the move
      if (alive.length) {
        savePickupWake(file, kept);
        logPickupWake(stateDir, "kept", `${who} its sessions moved to another conversation`);
        return "";
      }
      const rest = wake.roots.filter(id => !asked.includes(id));
      if (rest.length) savePickupWake(file, { ...kept, roots: rest });
      else fs.unlinkSync(file);
      logPickupWake(
        stateDir,
        "dropped",
        `${who} roots=${asked.join(",")} none is live in this process (ended, suspended or taken over)`,
      );
      return "";
    }
    const engine = new Engine(storage, cliLoader(), new Executor());
    const report = formatPickupReport(storage, roots, pid, owner, s => engine.routeTest(s));
    savePickupWake(file, {
      ...wake,
      claim: change.claim,
      attempt: {
        at: attempt?.at ?? Date.now(),
        retry: attempt?.retry ?? false,
        roots: roots.map(s => s.session_id),
        turn: turnStamp(stateDir, owner),
      },
    });
    return report;
  } finally {
    await unlock();
  }
}

/** On a cloud machine, the note beside a prompt that carries an answer (`takeCloudAnswer`); undefined for any other prompt. */
async function cloudAnswerNote(stateDir: string, payload: unknown): Promise<string | undefined> {
  if (process.env.CLAUDE_CODE_REMOTE !== "true" || !isCloudAnswer(payload)) return undefined;
  const storage = new Storage(stateDir, { eventLog: false });
  const loader = cliLoader();
  const engine = new Engine(storage, loader, new Executor(), { stateDir });
  const setAnswer = (session: string, value: string) =>
    engine.setContextDelivering(session, PARENT_ANSWER_KEY, value, "parent");
  return takeCloudAnswer({ stateDir, storage, loader, setAnswer }, payload);
}

/** What the hook and pane commands print for `argv`, or "". */
export async function cliReport(argv: readonly string[]): Promise<string> {
  const [command, stateDir, ...rest] = argv;
  if (
    (command === "record-claude-limit" || command === "record-claude-statusline") &&
    stateDir &&
    rest.length === 1
  ) {
    const record = command === "record-claude-limit" ? recordClaudeLimit : recordClaudeStatusline;
    await record(new Storage(stateDir, { eventLog: false }), JSON.parse(rest[0]));
    return "";
  }
  if (command === "record-turn" && stateDir && rest.length === 2) {
    if (rest[0] !== "ended" && rest[0] !== "running")
      throw new Error("usage: session-cli.js record-turn <state-dir> ended|running");
    try {
      const payload: unknown = JSON.parse(rest[1]);
      recordTurn(stateDir, rest[0], payload);
      if (rest[0] === "running") {
        const note = await cloudAnswerNote(stateDir, payload);
        if (note !== undefined) return note;
        // the first prompt of a session a cloud window started names its run
        recordCloudRun(stateDir, payload);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    return "";
  }
  if (command === "settle-pickup-wake") {
    if (!stateDir || rest.length !== 1 || !rest[0])
      throw new Error(`usage: session-cli.js ${command} <state-dir> <conversation>`);
    return pickupWake(stateDir, "settle", rest[0], []);
  }
  if (command === "claim-owner-notice" || command === "release-owner-notice") {
    if (!stateDir || rest.length !== 3 || !rest.every(Boolean))
      throw new Error(`usage: session-cli.js ${command} <state-dir> <line-id> <session> <since>`);
    return ownerNotice(
      stateDir,
      command === "claim-owner-notice" ? "claim" : "release",
      rest[0],
      rest[1],
      rest[2],
    );
  }
  const handback = /^(claim|prepare|release|confirm)-handback$/.exec(command);
  if (handback) {
    const action = handback[1] as HandbackAction;
    if (!stateDir || rest.length !== (action === "claim" ? 3 : 4) || !rest.every(Boolean))
      throw new Error(
        `usage: session-cli.js ${command} <state-dir> <conversation> <session> <hand-back id>${action === "claim" ? "" : " <token>"}`,
      );
    return handbackWake(
      new Storage(stateDir, { eventLog: false }),
      action,
      rest[0],
      rest[1],
      rest[2],
      rest[3],
    );
  }
  const driver = /^(claim|prepare|release|confirm|refuse)-driver-wake$/.exec(command);
  if (driver) {
    const action = driver[1] as WakeAction | "refuse";
    const args = action === "claim" ? 3 : action === "refuse" ? 5 : 4;
    if (!stateDir || rest.length !== args || !rest.slice(0, 3).every(Boolean))
      throw new Error(
        `usage: session-cli.js ${command} <state-dir> <conversation> <session> <key>${action === "claim" ? "" : " <token>"}${action === "refuse" ? " <reason>" : ""}`,
      );
    return driverWake(
      new Storage(stateDir, { eventLog: false }),
      action,
      rest[0],
      rest[1],
      rest[2],
      rest[3],
      rest[4],
    );
  }
  const [, action, kind] =
    /^(claim|prepare|release|confirm)-(owner|pickup)-wake$/.exec(command) ?? [];
  if (action === "claim" || action === "prepare" || action === "release" || action === "confirm") {
    if (kind === "pickup") {
      const [min, max] = action === "claim" ? [1, 3] : [2, 2];
      if (!stateDir || rest.length < min || rest.length > max || !rest.every(Boolean))
        throw new Error(
          `usage: session-cli.js ${command} <state-dir> <conversation>${action === "claim" ? " [now-ms [idle|busy]]" : " <token>"}`,
        );
      return pickupWake(stateDir, action, rest[0], rest.slice(1));
    }
    if (!stateDir || rest.length !== (action === "claim" ? 3 : 4) || !rest.every(Boolean))
      throw new Error(
        `usage: session-cli.js ${command} <state-dir> <conversation> <session> <key>${action === "claim" ? "" : " <token>"}`,
      );
    return ownerWake(
      new Storage(stateDir, { eventLog: false }),
      action,
      rest[0],
      rest[1],
      rest[2],
      rest[3],
    );
  }
  const pid = Number(rest.at(-1));
  if (!stateDir || !Number.isInteger(pid) || pid <= 1)
    throw new Error(
      `usage: session-cli.js pickup|active|restamp <state-dir> … <claude-pid>, got: ${argv.join(" ")}`,
    );
  const storage = new Storage(stateDir, { eventLog: false });
  if (command === "restamp" && rest.length === 3 && rest[0] && rest[1] && rest[0] !== rest[1]) {
    await restampConversation(storage, rest[0], rest[1], pid);
    await movePickupWake(stateDir, rest[0], rest[1], pid);
    return "";
  }
  if (command === "pickup" && rest.length === 2) {
    const engine = new Engine(storage, cliLoader(), new Executor());
    const owner = ownerConversation(stateDir, pid);
    return pickupReport(
      storage,
      rest[0],
      pid,
      undefined,
      s => engine.routeTest(s),
      s => engine.migrateNestedDispatcher(s),
      owner,
      owner
        ? roots => {
            const wanted = pickupWakeRoots(storage, stateDir, [rest[0], owner], roots);
            if (roots.length && !wanted.length)
              logPickupWake(
                stateDir,
                "skipped",
                `pid=${pid} conversation=${owner} the last turn ended and no picked-up root has running work`,
              );
            return postPickupWake(stateDir, owner, pid, wanted);
          }
        : undefined,
      s => engine.resumeHuman(s),
    );
  }
  if (command === "active" && rest.length === 1) return activeReport(storage, pid);
  throw new Error(`usage: session-cli.js pickup|active <state-dir> …, got: ${argv.join(" ")}`);
}

async function main(argv: readonly string[]): Promise<void> {
  const args =
    ((argv[0] === "record-claude-limit" || argv[0] === "record-claude-statusline") &&
      argv.length === 2) ||
    (argv[0] === "record-turn" && argv.length === 3)
      ? [...argv, fs.readFileSync(0, "utf8")]
      : argv;
  const text = await cliReport(args);
  if (text) process.stdout.write(text + "\n");
}

const [, script, ...args] = process.argv;
if (script?.endsWith("session-cli.js")) {
  main(args).catch(err => {
    if (err instanceof PickupReportFailure && err.report) process.stdout.write(err.report + "\n");
    console.error("session-cli:", err);
    process.exitCode = 1;
  });
}
