import { codexWaitLine, isCodexRetryAnswer } from "./codex-wait.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Engine, ResumeResult, StatusResult } from "./engine.js";
import type { Modifier } from "./modifier.js";
import type { Loader } from "./loader.js";
import {
  ENTRY_WORKFLOW,
  canonicalWorkflowName,
  legacyEntryNote,
  type LegacyEntryUse,
} from "./entry-alias.js";
import type { Storage } from "./storage.js";
import {
  PriorityLevelSchema,
  PRIORITY_LEVELS,
  StateDefinitionSchema,
  START_CWD_DESCRIPTION,
  START_PRIORITY_DESCRIPTION,
  STATUS_KEY_DESCRIPTION,
  STATUS_ROUTES_KEY,
  STATUS_QUEUE_LINE_KEY,
  ROLE_NAME,
  type SessionState,
} from "./types.js";
import {
  Pool,
  describeHeld,
  describeRequest,
  formatStatus as formatPoolStatus,
  projectRoot,
  resolvePoolDir,
} from "./pool.js";
import { withProgress, type ProgressSink } from "./progress.js";
import {
  dispatcherSessionsOf,
  dispatcherWakeNote,
  startDispatcherMessage,
  windowNudge,
} from "./window-nudge.js";
import { activeParents, askStanding, askStandingNote, staleNote } from "./stale.js";
import { scopeVerdict } from "./session-scope.js";
import { ownerPid } from "./owner-pid.js";
import {
  CLOUD_ASK_PREFIX,
  HANDBACKS_KEY,
  HANDBACK_STATUS_PREFIX,
  handbackDetails,
  handbacksOf,
} from "./handback.js";
import { MODULE_DISPATCHER_ID } from "./driver.js";
import { MODULE_DISPATCH_KEY } from "./module-dispatch.js";
import {
  dispatcherHandoffOf,
  RESUME_TOOL,
  activeSubtree,
  dispatcherSplit,
  drivenByRootAgent,
  subAgentLines,
  where,
} from "./takeover.js";
import {
  LAND_MODES,
  MARK_TARGETS,
  MINUTE_HEADER_KEYS,
  QueueError,
  addQueueLine,
  addQueueLines,
  filledNote,
  formatAddBatch,
  editQueueLine,
  queueLineText,
  replacedNote,
  formatHeaderKey,
  formatMark,
  formatWindow,
  formatPickSummary,
  listedKeys,
  markQueue,
  pickQueue,
  planPick,
  readQueue,
  resolveQueueFile,
  setQueueHeader,
  type HeaderValue,
  type MarkTarget,
  type PickResult,
  type Raise,
} from "./queue.js";

/**
 * The sessions of `sessionId`'s active sub-tree (itself included) whose exec
 * waits for a pool lease past the pool's `starve_after`: what a parent sees at
 * its next `status` / `transition`, while the starved child's own call is blocked.
 */
export function starvationLines(storage: Storage, sessionId: string): string[] {
  const lines: string[] = [];
  try {
    for (const id of activeSubtree(storage, sessionId)) {
      const s = storage.read(id);
      if (!s?.pool_starved || s.stack.length === 0) continue;
      lines.push(
        `POOL STARVED: session ${id} (${where(s)}) waits for a pool lease since ${s.pool_starved.since} — ${s.pool_starved.note}. pool_status shows the pool.`,
      );
    }
  } catch {
    // a notice never fails the call it rides on
  }
  return lines;
}

/**
 * The STALE sessions below `sessionId` (`Engine.staleLines`), with what to do about them once: what a
 * parent sees at its next `status` / `transition`. The session itself is its parent's to see, and `sessions`'.
 */
export function staleNotice(engine: Engine, sessionId: string): string[] {
  try {
    const lines = engine.staleLines(sessionId, true);
    if (lines.length === 0) return [];
    // a hold's lines (`NEEDS-PARENT … reason=hold`) are not a stalled agent, and a `driver gone` line says its own
    // remedy: the advice below is for the other STALE ones
    if (!lines.some(l => l.startsWith("STALE:") && !l.includes(") — driver gone: "))) return lines;
    return [
      ...lines,
      "A STALE session's agent may be dead or stuck: SendMessage it; only a SendMessage that fails with an error means it is gone (no answer, or an ended-without-report notice, is not) → abort its session, or have a new agent continue it from status (the session holds the step).",
    ];
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/**
 * The `DELIVERY:` lines of `sessionId`'s active sub-tree (`Engine.deliveryLines`): an agent whose state declares
 * `delivers:` has written its deliverable, so the session's driver and the dispatcher above it see at their next
 * `status` / `transition` that the step may be taken without the agent's notification.
 */
export function deliveryNotice(engine: Engine, sessionId: string): string[] {
  try {
    return engine.deliveryLines(sessionId);
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/**
 * The driver questions below `sessionId` that no move has answered for `ASK_UNANSWERED_AFTER_S`
 * (`Engine.unansweredAskLines`): what a parent sees at its next `status` / `transition`, so an answer
 * that never reached its driver does not leave the task idle unseen. No clock, no polling: it rides on
 * an event the session has anyway.
 */
export function unansweredNotice(engine: Engine, sessionId: string): string[] {
  try {
    return engine.unansweredAskLines(sessionId);
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/**
 * The `PARENT-ANSWER:` lines a dispatching session still holds, unless `body` already shows them (a revisit's
 * short reply does not render `{{parent_answers}}`): a lost wake leaves the held answer in view on the next reply.
 */
function unshownParentAnswers(engine: Engine, sessionId: string, body: string): string[] {
  try {
    return engine.parentAnswerLines(sessionId).filter(line => !body.includes(line));
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/** Counts the condition-met hold lines in `text` as handed (`Engine.markHoldsHanded`): called with the reply that is returned. */
function markHeld(engine: Engine, sessionId: string, text: string): void {
  try {
    engine.markHoldsHanded(sessionId, text);
  } catch {
    // a notice never fails the call it rides on
  }
}

/** The `OWED-DUE:` lines a dispatching session holds, unless `body` already shows them: an owed step stays in view until handed to the parent. */
function unshownOwed(engine: Engine, sessionId: string, body: string): string[] {
  try {
    return engine.owedLines(sessionId).filter(line => !body.includes(line));
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/** The `DEAD-AFTER-DUE:` lines a dispatching session holds, unless `body` already shows them. */
function unshownDeadAfter(engine: Engine, sessionId: string, body: string): string[] {
  try {
    return engine.deadAfterLines(sessionId).filter(line => !body.includes(line));
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/** The `CURATOR-DUE:` line of a task session that just ended with no dispatcher above it: the main session starts the run. */
function curatorDue(engine: Engine, sessionId: string): string[] {
  try {
    return engine.curatorDueLines(sessionId);
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/** The `REBIND:` lines a dispatching session holds, unless `body` already shows them: a replaced dispatcher's list of drivers to tell stays in view. */
function unshownRebind(engine: Engine, sessionId: string, body: string): string[] {
  try {
    return engine.rebindingLines(sessionId).filter(line => !body.includes(line));
  } catch {
    // a notice never fails the call it rides on
    return [];
  }
}

/**
 * `staleNotice` unless `body` already shows every line of it — a prompt that renders
 * `{{stale_sessions}}` (a revisit's digest does not render it, so the notice comes back there).
 */
function unshownStale(engine: Engine, sessionId: string, body: string): string[] {
  const notice = staleNotice(engine, sessionId);
  return notice
    .filter(line => !line.startsWith("A STALE session's"))
    .every(line => body.includes(line))
    ? []
    : notice;
}

interface FormatOptions {
  readonly showSessionId: boolean;
  readonly forceFullPrompt: boolean;
  /** The caller just took a transition of a state that offers exactly these routes: a short-form reply need not list them again. */
  readonly sameRoutesAsBefore: boolean;
}

function formatStateHeader(status: StatusResult): string {
  if (status.stack.length === 0) return status.currentStateName;

  const frame = status.stack[status.activeFrame];
  const visits = frame.state_visits[frame.current_state] ?? 0;
  const visitStr = visits > 1 ? ` (visit ${visits})` : "";

  if (status.stack.length === 1) return `${frame.workflow} @ ${frame.current_state}${visitStr}`;

  // Multi-frame: show full stack
  return status.stack
    .map((f, i) => {
      const active = i === status.activeFrame ? " ← ACTIVE" : "";
      const v = f.state_visits[f.current_state] ?? 0;
      const vs = v > 1 ? ` (visit ${v})` : "";
      const waiting = i < status.activeFrame ? " (waiting)" : "";
      return `  [${i}] ${f.workflow} @ ${f.current_state}${vs}${waiting}${active}`;
    })
    .join("\n");
}

const CONTEXT_VALUE_LIMIT = 200;
const CONTEXT_KEY_LIMIT = 40;

/**
 * The session context as status() shows it, so a parent can read a child's
 * results: one line per key, each value cut to a fixed length (status with
 * `key` returns one value whole); past the key limit the remaining keys are
 * listed by name only.
 */
export function formatContext(context: Record<string, unknown>): string[] {
  const entries = contextEntries(context);
  return entries.length === 0 ? [] : ["CONTEXT:", ...entries.map(e => e.line)];
}

/** The lines of `formatContext` after its header, each with the key it shows (`…` for the folded rest). */
function contextEntries(context: Record<string, unknown>): { key: string; line: string }[] {
  // the hand-back records are delivered to main by the pane: status key="handbacks" reads them, the dump does not repeat them
  const keys = Object.keys(context).filter(
    key => key !== "codex_limit_wait" && key !== HANDBACKS_KEY,
  );
  const entries: { key: string; line: string }[] = [];
  for (const key of keys.slice(0, CONTEXT_KEY_LIMIT)) {
    const raw = context[key];
    const text = (typeof raw === "string" ? raw : (JSON.stringify(raw) ?? String(raw))).replace(
      /\n/g,
      "\\n",
    );
    const cut =
      text.length > CONTEXT_VALUE_LIMIT
        ? `${text.slice(0, CONTEXT_VALUE_LIMIT)}… [${text.length} chars; status key="${key}" for all]`
        : text;
    entries.push({ key, line: `  ${key}: ${cut}` });
  }
  const rest = keys.slice(CONTEXT_KEY_LIMIT);
  if (rest.length > 0)
    entries.push({ key: "…", line: `  … ${rest.length} more: ${rest.join(", ")}` });
  return entries;
}

/** What a session's earlier `status` reply showed the caller: the context lines and how much of the history. */
interface StatusSeen {
  readonly lines: ReadonlyMap<string, string>;
  readonly historyLength: number;
}

/**
 * `formatContext` against what the same session's earlier `status` reply already showed: a key whose
 * line is unchanged is named, not repeated; a changed or new key is listed whole.
 */
export function formatContextDelta(
  context: Record<string, unknown>,
  seen: ReadonlyMap<string, string> | undefined,
): string[] {
  const entries = contextEntries(context);
  if (entries.length === 0) return [];
  if (seen === undefined) return ["CONTEXT:", ...entries.map(e => e.line)];
  const changed = entries.filter(e => seen.get(e.key) !== e.line);
  const same = entries.filter(e => seen.get(e.key) === e.line).map(e => e.key);
  if (same.length === 0) return ["CONTEXT:", ...changed.map(e => e.line)];
  const note = `unchanged since your last status: ${same.join(", ")}; status({ full: true }) lists them`;
  return changed.length === 0
    ? [`CONTEXT: ${note}`]
    : ["CONTEXT:", ...changed.map(e => e.line), `  (${note})`];
}

// Memory of digest_on_repeat states whose FULL prompt already went out once
// in the agent's CURRENT context. Keyed per workflow+state. The server outlives
// /clear, /compact and an in-REPL /resume, so the SessionStart hook rewrites a
// per-process context-epoch marker on every start; a changed marker forgets
// every delivery.
const deliveredFullPrompts = new Set<string>();
// What `status` already showed per session, and whether `start` already printed the rules in full:
// kept for the same context epoch, forgotten with the delivered prompts.
const statusSeen = new Map<string, StatusSeen>();
let rulesDelivered = false;
let contextEpochFile: string | null = null;
let seenContextEpoch = "";

/** Test seam: forget which digest_on_repeat prompts were already delivered. */
export function resetDeliveredPrompts(): void {
  deliveredFullPrompts.clear();
  statusSeen.clear();
  rulesDelivered = false;
}

/** The context-epoch marker the SessionStart hook rewrites on /clear and /compact; null = none. */
export function setContextEpochFile(file: string | null): void {
  contextEpochFile = file;
  seenContextEpoch = "";
}

function syncContextEpoch(): void {
  if (contextEpochFile === null) return;
  let epoch = "";
  try {
    epoch = fs.readFileSync(contextEpochFile, "utf8");
  } catch (err) {
    // ENOENT = no SessionStart has written one yet. Anything else still falls
    // back to "" (an extra clear at worst) — a throw would fail every tool call.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT")
      console.error(`context-epoch marker unreadable (${contextEpochFile}):`, err);
  }
  if (epoch === seenContextEpoch) return;
  seenContextEpoch = epoch;
  resetDeliveredPrompts();
}

const START_FORCE_DESCRIPTION =
  "A reason, to start a SECOND root session (no parent_session_id) in a process that already has an active root; without it that start is refused. A sub-agent never needs it: it passes parent_session_id. It cannot bypass the refusal of a separate root for an entry session waiting at run_project for the selected workflow";
const FORCE_DESCRIPTION =
  "Skip the PID ownership check (for cross-process operations); with `reason`, also overrides the session-scope refusal (a session outside the caller's own subtree)";
const REASON_DESCRIPTION =
  "Why a session outside the caller's own subtree must be touched (needs force: true); logged";
const CALLER_DESCRIPTION =
  "Your own session id. Only that session and the sessions it started may be touched; any other target is refused unless force: true with a reason. Without it, aborting a root or a session with active descendants is refused";

const START_REPLY_DESCRIPTION =
  "Reply shape. \"id\": answer `SESSION: <id> @ <state>` only (plus the DRIVER block of a `driver:` workflow, or of a `dispatcher:` one whose opt-in is set), without the state's prompt and the rules; the session's own agent reads the prompt with status. For a parent that starts a child only to pass the id on.";

const FULL_DESCRIPTION =
  "true: the whole text, as a first reply gives it, even where this context already received a part of it (the rules, the unchanged context keys and history of an earlier status)";

const RULES_FULL =
  "WORKFLOW RULES:\n" +
  "- Transitions in real-time only — never batch multiple transitions in one step.\n" +
  "- Complete each state fully before transitioning to the next.\n" +
  "- On tool errors: stop and investigate before continuing.\n" +
  '- To advance: transition({ transition: "<name>" })';

const RULES_SHORT =
  'WORKFLOW RULES (as in your first start reply): one transition at a time, in real time; finish each state first; on a tool error stop and investigate; advance with transition({ transition: "<name>" }). start({ full: true }) prints them whole.';

/** The rules block of a `start` reply: whole the first time in a context (or on request), one line after. */
function workflowRules(full: boolean): string {
  syncContextEpoch();
  const whole = full || !rulesDelivered;
  rulesDelivered = true;
  return whole ? RULES_FULL : RULES_SHORT;
}

/** One context value whole, as status({ key }) returns it: a string as is, anything else as JSON. */
export function formatContextValue(context: Record<string, unknown>, key: string): string {
  if (!Object.hasOwn(context, key)) {
    const keys = Object.keys(context);
    throw new Error(
      `Context key "${key}" is not set. Keys: ${keys.length > 0 ? keys.join(", ") : "(none)"}`,
    );
  }
  const raw = context[key];
  return typeof raw === "string" ? raw : (JSON.stringify(raw, null, 2) ?? String(raw));
}

/** `status({ key: "routes" })`: the session's transitions at this state, `a|b|c` (`(none)` at a state with none). */
export function formatRoutes(available: Readonly<Record<string, unknown>>): string {
  const names = Object.keys(available);
  return names.length > 0 ? names.join("|") : "(none)";
}

export function formatStatus(status: StatusResult, opts: Partial<FormatOptions> = {}): string {
  const { showSessionId = false, forceFullPrompt = false, sameRoutesAsBefore = false } = opts;
  if (status.dispatcherHandoff) {
    const header = showSessionId
      ? `SESSION: ${status.sessionId} @ ${status.currentStateName}\n\n`
      : "";
    return header + status.dispatcherHandoff;
  }
  const parts: string[] = [];
  let shortForm = false;

  if (showSessionId) parts.push(`SESSION: ${status.sessionId}`);

  parts.push(formatStateHeader(status));
  const codexWait = codexWaitLine(status.currentStateName, status.context);
  if (codexWait) parts.push(codexWait);
  parts.push("");

  syncContextEpoch();
  const digestKey = `${status.currentWorkflow}:${status.currentStateName}`;
  const digestable = status.currentState.digest_on_repeat === true;
  if (
    !forceFullPrompt &&
    !status.forcePrompt &&
    status.visitCount > 1 &&
    status.currentState.full_on_revisit !== true
  ) {
    shortForm = true;
    if (status.revisitPrompt === undefined) {
      parts.push(
        `Revisit #${status.visitCount} — follow the instructions from your first visit to this state.`,
      );
      parts.push(`If you don't remember them, call status() to re-read.`);
    } else {
      parts.push(status.revisitPrompt);
    }
  } else if (
    !forceFullPrompt &&
    !status.forcePrompt &&
    digestable &&
    deliveredFullPrompts.has(digestKey)
  ) {
    shortForm = true;
    parts.push(
      `This state's full prompt was already delivered earlier in this context — follow those instructions.`,
    );
    parts.push(
      `If THIS context has not seen them (or templates may have changed), call status() for the current full text.`,
    );
  } else {
    parts.push(status.prompt);
    if (digestable) deliveredFullPrompts.add(digestKey);
  }

  // a short form drops the prompt, and with it a var the state marked as a safety signal
  if (shortForm) {
    const shown = parts.join("\n");
    for (const n of status.signalNotices ?? []) if (!shown.includes(n.value)) parts.push(n.line);
  }

  if (status.capWarning) {
    parts.push("");
    parts.push(`WARNING: ${status.capWarning}`);
  }

  if (status.codexStages) {
    parts.push("");
    parts.push(status.codexStages);
  }

  const transitionNames = Object.keys(status.availableTransitions);
  if (transitionNames.length > 0) {
    parts.push("");
    parts.push(
      shortForm && sameRoutesAsBefore && status.revisitPrompt === undefined
        ? "TRANSITIONS: unchanged — the routes of the state you just left"
        : "TRANSITIONS: " + transitionNames.join(", "),
    );
  }

  if (status.taskOps.length > 0) {
    parts.push("");
    parts.push("TASKS:");
    for (const op of status.taskOps) {
      parts.push(`  ${op.action}: "${op.subject}"`);
    }
  }

  return parts.join("\n");
}

/**
 * What `resume` prints: the session's status, then the suspended sub-agent
 * sessions below it — agent → session → state — and the message that wakes
 * each agent to resume its OWN session.
 */
export function formatResume(result: ResumeResult): string {
  const parts = [
    `RESUMED: ${result.status.sessionId}`,
    formatStatus(result.status, { showSessionId: true, forceFullPrompt: true }),
  ];
  if (result.staleConversation !== undefined)
    parts.push(
      "",
      `WARNING: the conversation id was not stamped: no claude-session-<pid> marker records this process's conversation. The session keeps "${result.staleConversation}", and the plan pane leaves out rows of another conversation. The SessionStart hook writes the marker (/compact runs it); then call resume again.`,
    );
  const children = result.suspendedChildren;
  const byId = new Map(children.map(s => [s.session_id, s]));
  const parents = new Map([...byId, [result.session.session_id, result.session]]);
  // under a dispatcher agent only it is woken: the task sessions of its `tasks` key are its to wake
  const { lines: dispatcher, mine } = dispatcherSplit(result.session, children, parents, "");
  if (dispatcher.length > 0) parts.push("", ...dispatcher);
  if (mine.length > 0) {
    parts.push(
      "",
      "SUSPENDED SUB-AGENT SESSIONS — wake each agent (agent → session → state), with the message below it; one no agent drives is yours; an earlier visit's agent of a `driver:` workflow's state is not woken:",
      ...subAgentLines(
        mine,
        RESUME_TOOL,
        "  ",
        s => drivenByRootAgent(s, result.status.sessionId, byId),
        s => (s.parent_session_id ? parents.get(s.parent_session_id) : undefined),
        result.routeOf,
      ),
      "",
      "A session whose agent cannot be woken: abort({ session_id, caller_session_id: <your own session id> }); a session of another agent's subtree needs force: true with a reason instead.",
    );
  }
  return parts.join("\n");
}

const ADOPTED_HEADS = {
  exec: "EXEC IN FLIGHT TAKEN OVER — the step a previous server left running is finished and routed:",
  rerun:
    "INTERRUPTED STEP RUN AGAIN — this action was left without a routable result; it ran now and is routed:",
  chain:
    "ACTION CHAIN CONTINUED — it had paused at its limit of automatic steps; it ran on and is routed:",
} as const;

/** A step no call was running (a previous server's, or a paused chain's), finished on this call to its session. */
function formatAdopted(status: StatusResult, how: keyof typeof ADOPTED_HEADS | undefined): string {
  return [
    ADOPTED_HEADS[how ?? "exec"],
    formatStatus(status, { showSessionId: true, forceFullPrompt: true }),
  ].join("\n");
}

// Claude Code treats an MCP tool as read-only only via readOnlyHint; without
// it, plan mode (and every subagent spawned under it) prompts on each call and
// ignores allow rules. These tools write only the engine's own session files —
// EXCEPT that start/transition entering an exec/fetch state runs that state's
// command/request, so a user's or an approved project workflow's exec states run
// unprompted under plan mode too (a project file's exec states load only in a project
// the user trusted (Claude Code's folder trust, or `wf-trust`); modify and create refuse exec/fetch states outright). modify/create/delete/abort stay unannotated so they
// keep their confirmation.
const ENGINE_STATE_ONLY = { readOnlyHint: true } as const;

/** queue_next's answer: the summary, then one block per admitted line with its free text. */
export function formatQueueNext(
  r: PickResult,
  explain: boolean | "all",
  storage?: Pick<Storage, "read">,
): string {
  const lines = [formatPickSummary(r, explain)];
  const inCloud = r.cloud?.admitted ?? [];
  for (const a of [...r.admitted, ...inCloud])
    lines.push(
      "",
      `${r.dryRun ? "WOULD ADMIT" : a.resume !== undefined ? "RESUMED (running)" : "ADMITTED (running)"}${inCloud.includes(a) ? " TO THE CLOUD WINDOW" : ""} ${a.id} | model: ${a.model} | effort: ${a.effort} | repo: ${a.repo}` +
        (a.workflow ? ` | workflow: ${a.workflow}` : "") +
        (a.difficulty !== undefined ? ` | difficulty: ${a.difficulty}` : "") +
        (a.executor !== undefined ? ` | executor: ${a.executor}` : "") +
        ` | kind: ${a.kind}` +
        (a.priority !== undefined ? ` | priority: ${a.priority}` : "") +
        (a.sweep !== undefined ? ` | sweep: ${a.sweep}` : "") +
        (a.reserve === true ? " | reserve" : "") +
        (a.resume !== undefined
          ? ` | resume: ${a.resume} — an answered human wait: start nothing; ${storage?.read(a.resume)?.agent_id ? `SendMessage linked driver ${storage.read(a.resume)?.agent_id} to call status on ${a.resume} and continue; only if SendMessage fails, spawn from status({session_id: "${a.resume}", key: "driver_call"})` : `check status of ${a.resume} for its linked driver and SendMessage it; if none is linked, spawn from driver_call if declared, otherwise drive ${a.resume} from its status`}`
          : ""),
      a.text,
    );
  return lines.join("\n");
}

/** The slice of the SDK's request extra a progress heartbeat needs. */
interface ToolExtra {
  readonly _meta?: { readonly progressToken?: string | number };
  readonly sendNotification: (n: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; message?: string };
  }) => Promise<void>;
}

/**
 * After a queue write that makes a line admissible: the engine fills the free slot of a dispatcher agent's session
 * itself (`Engine.pickOnQueueWrite`). Recovery is for the conversation that owns the session.
 */
async function pickNote(
  engine: Engine,
  storage: Storage,
  file: string,
  {
    reportOnly = false,
    notifyMain = true,
    suggestStart = notifyMain,
  }: { reportOnly?: boolean; notifyMain?: boolean; suggestStart?: boolean } = {},
): Promise<string> {
  try {
    const lines = (await engine.pickOnQueueWrite(file, reportOnly, notifyMain)).map(o => {
      const state = `dispatcher session ${o.session} is at ${o.state}`;
      switch (o.kind) {
        case "picked":
          return `\nnote: the engine ran the pick for dispatcher session ${o.session} (now at ${o.state}); ${dispatcherWakeNote(storage.read(o.session))}`;
        case "unavailable":
          return `\nnote: ${state}; ${o.message}`;
        case "main":
          return `\nnote: ${o.message}`;
        case "failed":
          return `\nnote: the automatic pick failed for dispatcher session ${o.session} (now at ${o.state}); inspect status({ session_id: "${o.session}" })${o.retry ? ` and ${dispatcherRetry(storage, o.session)}` : ""}.`;
        case "owed":
          if (o.message !== undefined) return `\nnote: ${state}; ${o.message}`;
          return o.state === "dispatch"
            ? `\nnote: ${state}; the next pick is owed. ${dispatcherWakeNote(storage.read(o.session))}`
            : `\nnote: ${state}: the pick is owed; if this session cannot move, call status({ session_id: "${o.session}" }) or resume({ session_id: "${o.session}" }).`;
      }
    });
    if (
      suggestStart &&
      !dispatcherSessionsOf(storage.readAll(), file, true).length &&
      planPick(readQueue(file)).admitted.length > 0
    )
      lines.push(`\nnote: ${startDispatcherMessage(file)}`);
    return lines.join("");
  } catch (e) {
    return `\nnote: dispatcher pick could not be recovered: ${(e as Error).message}; inspect its status or resume it.`;
  }
}

function dispatcherRetry(storage: Storage, session: string): string {
  const owner = storage.read(session)?.context.claude_code_pid;
  return typeof owner === "number" && owner !== ownerPid()
    ? `ask the conversation that owns dispatcher session ${session} (PID ${owner}) to take \`retry\``
    : `recover with transition({ session_id: "${session}", transition: "retry" })`;
}

/** The dispatcher nudge of a window change or a reserve raise (`windowNudge`): what a pick would admit now, read after the write. */
function windowNudgeLines(storage: Storage, file: string, r: Raise): string[] {
  try {
    if (r.to <= r.from) return [];
    return windowNudge(storage.readAll(), file, r, planPick(readQueue(file)).admitted.length);
  } catch {
    return [];
  }
}

export function registerTools(
  server: McpServer,
  engine: Engine,
  modifier: Modifier,
  loader: Loader,
  storage: Storage,
  pool: Pool = new Pool(resolvePoolDir()),
): void {
  const recoveringWaits = new Set<string>();
  // Each file that uses the old entry name is named in one `start` or `list` reply of this server.
  const notedLegacyFiles = new Set<string>();
  const legacyNotes = (uses: readonly LegacyEntryUse[]): string[] =>
    uses
      .filter(u => !notedLegacyFiles.has(u.file))
      .map(u => {
        notedLegacyFiles.add(u.file);
        return legacyEntryNote(u);
      });
  // An id that does not resolve yet — the session a parallel top-level start
  // is creating — queues behind that start (once the session is written,
  // later calls key by its id); otherwise the handler reports the error itself.
  const sessionKey = (sessionId?: string): string => {
    try {
      return engine.resolveSessionId(sessionId);
    } catch {
      return "start";
    }
  };

  // The progress sink of a call whose client sent a progressToken: heartbeats of
  // a long exec reach it as notifications/progress, so the client's no-response
  // timeout does not cut a call that is only waiting.
  const progressOf = (extra: ToolExtra | undefined): ProgressSink | undefined => {
    // a direct handler call (tests) has no request extra
    if (!extra) return undefined;
    const token = extra._meta?.progressToken;
    if (token === undefined) return undefined;
    let n = 0;
    return message => {
      n += 1;
      extra
        .sendNotification({
          method: "notifications/progress",
          params: { progressToken: token, progress: n, message },
        })
        .catch(() => undefined);
    };
  };

  // 1. list
  server.registerTool(
    "list",
    {
      description: "List all available workflow definitions in the project",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z.object({}).strict(),
    },
    async () => {
      const workflows = loader.getAll();
      const broken = loader.broken();
      // an ambiguous entry name is already listed as broken
      const twice = loader.clashes().filter(c => c.name !== ENTRY_WORKFLOW);
      const untrusted = [
        legacyNotes(loader.legacyUses()).join("\n"),
        twice.length > 0
          ? `DEFINED TWICE (start() of it is refused):\n${twice.map(c => `  ${c.reason}`).join("\n")}`
          : "",
        loader.untrustedNote(),
        broken.length > 0
          ? `BROKEN (did not load):\n${broken
              .map(
                b =>
                  `  ${b.name}: ${b.file}: ${b.reason}${b.stale ? " (the last good copy keeps serving)" : ""}`,
              )
              .join("\n")}`
          : "",
      ]
        .filter(n => n !== "")
        .join("\n\n");
      if (workflows.size === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                "No workflows found. Add YAML files to .claude/workflows/" +
                (untrusted ? `\n${untrusted}` : ""),
            },
          ],
        };
      }

      const lines = Array.from(workflows.entries()).map(([name, wf]) => {
        const stateCount = Object.keys(wf.states).length;
        const desc = wf.description ? ` — ${wf.description}` : "";
        return `  ${name} (${stateCount} states)${desc}`;
      });

      return {
        content: [
          {
            type: "text",
            text: `=== AVAILABLE WORKFLOWS ===\n${lines.join("\n")}${untrusted ? `\n\n${untrusted}` : ""}`,
          },
        ],
      };
    },
  );

  // 2. start
  // Serialize top-level starts here. The engine reserves a child under the
  // parent file lock and releases it before entering the child's initial state.
  server.registerTool(
    "start",
    {
      description:
        "Start a workflow. Returns the first prompt, session ID, and available transitions (the rules block is one line after the first start in a context; `full: true` prints it whole). An opted-in dispatcher at report, collect or dispatch with no linked agent returns its DRIVER handoff. Starting a task under an opted-in dispatcher requires the linked dispatcher's agent id as `actor`. A concurrent start of the same live task is refused. A start with context.task and context.queue_file is refused when cwd is not a checkout of that line's repo, or the workflow is not the one the line runs; the refusal names the right one. A start without parent_session_id while this process already has an active root session is refused (a sub-agent never gets a root: pass parent_session_id). When entry waits at run_project, starting its selected project workflow as a separate root is refused even with force; use modify and transition execute on entry. The old name master still starts entry (deprecated); one reply per server names each workflow file that still uses it. A name two files of one directory define is refused.",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          workflow: z
            .string()
            .optional()
            .describe('Name of the workflow to start. Defaults to "entry"'),
          actor: z
            .string()
            .optional()
            .describe(
              "Agent performing this action. For tasks under an opted-in dispatcher, pass the dispatcher linked to the active campaign (`workflow-module` in module mode, where the plan pane module starts them).",
            ),
          parent_session_id: z
            .string()
            .optional()
            .describe("Parent session ID for sub-agent tracking"),
          cwd: z.string().optional().describe(START_CWD_DESCRIPTION),
          priority: PriorityLevelSchema.optional().describe(START_PRIORITY_DESCRIPTION),
          context: z
            .record(z.string())
            .optional()
            .describe(
              "Context keys the session starts with (e.g. a dispatched task's `task`, `queue_file`, `difficulty`); not `cwd`",
            ),
          reply: z.literal("id").optional().describe(START_REPLY_DESCRIPTION),
          full: z.boolean().optional().describe(FULL_DESCRIPTION),
          force: z.string().min(1).optional().describe(START_FORCE_DESCRIPTION),
        })
        .strict(),
    },
    (args, extra) =>
      engine.serializeSession(args.parent_session_id ? null : "start", async () => {
        try {
          // resolved once: every later lookup of this call uses the canonical name
          const workflow = canonicalWorkflowName(args.workflow ?? "entry", "a start by name");
          const status = await withProgress(progressOf(extra), () =>
            engine.start(
              workflow,
              args.actor,
              args.parent_session_id,
              args.cwd,
              args.priority,
              args.context,
              args.force,
            ),
          );
          const legacy = legacyNotes(engine.legacyUses(args.cwd));
          if (status.dispatcherHandoff)
            return {
              content: [
                {
                  type: "text",
                  text: [...legacy, formatStatus(status, { showSessionId: true })].join("\n\n"),
                },
              ],
            };
          // No forceFullPrompt here: a digest_on_repeat initial state (entry
          // route) digests on repeat start() calls in the same process — the
          // main ceremony saving. status() still always returns the full text.
          // a project file of the SAME name was left out (the bundled one runs instead): say so
          const shadowed = engine.untrustedNote(workflow, args.cwd);
          const notes = [...(shadowed ? [`NOTE: ${shadowed}`] : []), ...legacy];
          const text =
            (notes.length > 0 ? `${notes.join("\n")}\n\n` : "") +
            (args.reply === "id"
              ? `SESSION: ${status.sessionId} @ ${status.currentStateName}` +
                (status.driverCall ? `\n\n${status.driverCall}` : "")
              : formatStatus(status, { showSessionId: true, forceFullPrompt: args.full === true }) +
                "\n\n---\n" +
                workflowRules(args.full === true) +
                "\n---" +
                (status.driverCall ? `\n\n${status.driverCall}` : ""));
          return { content: [{ type: "text", text }] };
        } catch (err) {
          return {
            content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
            isError: true,
          };
        }
      }),
  );

  // 3. status
  server.registerTool(
    "status",
    {
      description:
        "Get current state, full stack, available transitions, and history for a session; an unrouted exec is taken over or run again, including any active Codex limit wait during recovery, and an automatic chain paused at its limit of 20 steps a call is continued. Shows the active Codex account lease and why it was chosen, or which account locks the run is waiting for. Lists configured Codex service tiers by stage and account. An unlinked opted-in dispatcher at report, collect or dispatch shows its DRIVER handoff. With `key`: only that context value, in full. On a task session, `dispatcher_agent` reads the parent campaign’s current link, including after the task ends. A repeat status of a session in the same context names the context keys that did not change and lists only the history entries since the last one; `full: true` gives everything.",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          session_id: z.string().optional().describe("Session identifier"),
          key: z.string().optional().describe(STATUS_KEY_DESCRIPTION),
          full: z.boolean().optional().describe(FULL_DESCRIPTION),
        })
        .strict(),
    },
    async (args, extra) => {
      try {
        const sid = engine.resolveSessionId(args.session_id);
        // checked outside the queue first: status must not wait behind this server's own exec
        // a read does not run a step again at the transition cap; a step a chain paused before has not run yet
        const capped =
          engine.atTransitionCap(sid) && !storage.read(sid)?.pending_action?.chain_paused;
        const how = args.key === undefined && !capped ? engine.orphanedStep(sid) : undefined;
        let status = engine.getStatus(sid);
        if (how && codexWaitLine(status.currentStateName, status.context)) {
          // A recovered wait can outlast the status call. Keep routing serialized
          // while returning the current wait to the caller immediately.
          if (!recoveringWaits.has(sid)) {
            recoveringWaits.add(sid);
            void engine
              .serializeSession(sid, () => engine.adoptOrphanedExec(sid))
              .catch(err => console.error(`status: could not recover Codex wait for ${sid}:`, err))
              .finally(() => recoveringWaits.delete(sid));
          }
        } else if (how) {
          const adopted = await engine.serializeSession(sid, () =>
            withProgress(progressOf(extra), () => engine.adoptOrphanedExec(sid)),
          );
          if (adopted) return { content: [{ type: "text", text: formatAdopted(adopted, how) }] };
          status = engine.getStatus(sid);
        }
        if (args.key === STATUS_ROUTES_KEY && !Object.hasOwn(status.context, args.key))
          return {
            content: [{ type: "text", text: formatRoutes(status.availableTransitions) }],
          };
        if (args.key === STATUS_QUEUE_LINE_KEY && !Object.hasOwn(status.context, args.key)) {
          const { queue_file: file, task } = status.context;
          if (typeof file !== "string" || typeof task !== "string")
            throw new Error(
              `"${STATUS_QUEUE_LINE_KEY}" reads a task session's line: session ${sid} has no queue_file and task in its context`,
            );
          return { content: [{ type: "text", text: queueLineText(file, task) }] };
        }
        if (args.key === MODULE_DISPATCH_KEY && !Object.hasOwn(status.context, args.key)) {
          const plan = engine.moduleDispatchPlan(sid);
          if (plan.linked !== "" && plan.linked !== MODULE_DISPATCHER_ID)
            throw new Error(
              `"${MODULE_DISPATCH_KEY}" is the workflow module's plan and session ${sid} is driven by dispatcher agent ${plan.linked}, not by the module: read status({ session_id: "${sid}" }) with no key, which prints the calls to make and the parent answers to relay.`,
            );
          return { content: [{ type: "text", text: JSON.stringify(plan) }] };
        }
        if (
          args.key?.startsWith(HANDBACK_STATUS_PREFIX) &&
          !Object.hasOwn(status.context, args.key)
        ) {
          const id = args.key.slice(HANDBACK_STATUS_PREFIX.length);
          const record = handbacksOf(status.context).find(h => h.id === id);
          if (!record)
            throw new Error(
              `No hand-back record "${id}" on session ${sid}: it was retired as moot (answered, or its task ended), or dropped a week after its delivery`,
            );
          return { content: [{ type: "text", text: handbackDetails(record) }] };
        }
        if (args.key !== undefined)
          return {
            content: [{ type: "text", text: formatContextValue(status.context, args.key) }],
          };
        if (status.dispatcherHandoff)
          return {
            content: [{ type: "text", text: formatStatus(status, { showSessionId: true }) }],
          };
        syncContextEpoch();
        const seen = args.full === true ? undefined : statusSeen.get(sid);
        const entries =
          seen !== undefined && status.history.length >= seen.historyLength
            ? status.history.slice(Math.max(seen.historyLength, status.history.length - 10))
            : status.history.slice(-10);
        const historyLines = entries.map(h => {
          const actorStr = h.actor ? ` [${h.actor}]` : "";
          const detailStr = h.detail ? ` (${h.detail})` : "";
          if (h.event === "action")
            return `  [${h.frame}] [auto] ${h.from} --${detailStr}--> ${h.to} at ${h.at}`;
          if (h.event === "skill_gate")
            return `  [${h.frame}] [auto] ${h.from} --skills--> ${h.to} at ${h.at}`;
          if (h.event === "skip") return `  [${h.frame}] ${h.detail} at ${h.at}`;
          if (h.event === "model") return `  [${h.frame}] model_table: ${h.detail} at ${h.at}`;
          if (h.event)
            return `  [${h.frame}] ${h.event}${h.workflow ? ` (${h.workflow})` : ""}${actorStr} at ${h.at}`;
          return `  [${h.frame}] ${h.from} --${h.via}--> ${h.to}${detailStr}${actorStr} at ${h.at}`;
        });
        const historyBlock =
          seen !== undefined && status.history.length >= seen.historyLength
            ? entries.length === 0
              ? [
                  "RECENT HISTORY: nothing new since your last status; status({ full: true }) lists the last 10",
                ]
              : ["RECENT HISTORY (since your last status):", ...historyLines]
            : ["RECENT HISTORY:", ...historyLines];

        const contextLines = formatContextDelta(status.context, seen?.lines);
        statusSeen.set(sid, {
          lines: new Map(contextEntries(status.context).map(e => [e.key, e.line])),
          historyLength: status.history.length,
        });
        const linked = engine.linkedAgentLines(sid);
        const resumeLine = engine.resumeChoiceLine(sid);
        const suspendedAt = storage.read(sid)?.suspended_at;
        const starved = starvationLines(storage, sid);
        const body = formatStatus(status, { showSessionId: true, forceFullPrompt: true });
        const stale = unshownStale(engine, sid, body);
        const delivered = deliveryNotice(engine, sid);
        const unanswered = [
          ...unansweredNotice(engine, sid),
          ...unshownParentAnswers(engine, sid, body),
          ...unshownOwed(engine, sid, body),
          ...unshownDeadAfter(engine, sid, body),
          ...unshownRebind(engine, sid, body),
        ];
        const ask = engine.askStandingLine(sid);
        const settings = engine.takeSettingsWarning(sid);
        const codexPool = pool
          .heldBy({ sessions: new Set([sid]), dirs: [] })
          .filter(e => e.codex_attempt !== undefined)
          .map(e => {
            const cli = e.locks?.some(lock => lock.startsWith("claude:")) ? "Claude" : "Codex";
            return e.started === undefined
              ? `${cli} waiting for ${describeRequest(e, 0)} [${e.label}]`
              : `${cli} holds ${describeHeld(e)} [${e.label}]`;
          });
        const text = [
          ...(settings === undefined ? [] : [settings, ""]),
          ...(codexPool.length > 0 ? [...codexPool, ""] : []),
          ...(starved.length > 0 ? [...starved, ""] : []),
          ...(stale.length > 0 ? [...stale, ""] : []),
          ...(delivered.length > 0 ? [...delivered, ""] : []),
          ...(ask === undefined ? [] : [ask, ""]),
          ...(unanswered.length > 0 ? [...unanswered, ""] : []),
          ...(suspendedAt
            ? [
                `SUSPENDED since ${suspendedAt} — call resume({ session_id: "${sid}" }) to continue it.`,
                "",
              ]
            : []),
          body,
          ...(linked.length > 0 ? ["", ...linked] : []),
          ...(resumeLine === undefined ? [] : ["", resumeLine]),
          ...(contextLines.length > 0 ? ["", ...contextLines] : []),
          "",
          ...historyBlock,
        ].join("\n");

        markHeld(engine, sid, text);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 4. transition
  server.registerTool(
    "transition",
    {
      description:
        "Transition to the next state in the active workflow. If the new state has a sub_workflow, it auto-pushes. If terminal, it auto-pops to parent. A state whose referenced model stages all have difficulty gaps follows its on_skip route. An automatic chain takes at most 20 steps a call: a longer one is answered at the state it reached (never an error, the transition and its `set` are done), and the next status or transition continues it (that transition is not taken). An unlinked opted-in dispatcher reaching report, collect or dispatch shows its DRIVER handoff. `set` = {key: value, ...} written to the context FIRST, in order, then the transition is taken, in one call (a key this transition or the state it leads to reads: pass it here, not in a context_set sent in the same parallel batch, which has no ordering guarantee). All or nothing: a refused key or a refused transition writes none of them. A context_set that is not in `set` must have RETURNED first.",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          session_id: z.string().optional().describe("Session identifier"),
          transition: z.string().describe("Name of the transition to take"),
          set: z
            .record(z.unknown())
            .optional()
            .describe(
              "Context keys to write before the transition, in the given order, each as context_set would; all or nothing with the transition. The parent_fix transition from blocked requires a nonempty parent_fix_brief in this call's set for engine-task and workflows taking the bundled batch-task repair action. On a root close or stop, a nonempty fail_note records an ownership-checked queue failure to apply at a root terminal without queue_mark, even after cleanup steps. An in-place retry clears that decision.",
            ),
          actor: z.string().optional().describe("Identity of the agent performing this action"),
          force: z.boolean().optional().describe(FORCE_DESCRIPTION),
          reason: z.string().optional().describe(REASON_DESCRIPTION),
          caller_session_id: z.string().optional().describe(CALLER_DESCRIPTION),
        })
        .strict(),
    },
    (args, extra) =>
      engine.serializeSession(sessionKey(args.session_id), async () => {
        try {
          const progress = progressOf(extra);
          const sid = engine.resolveSessionId(args.session_id);
          engine.assertNotSuspended(sid);
          const scope = scopeVerdict(storage, {
            tool: "transition",
            target: sid,
            caller: args.caller_session_id,
            force: args.force,
            reason: args.reason,
          });
          if (scope.refusal) throw new Error(scope.refusal);
          const warning = engine.assertOwnership(sid, args.force);
          const how = engine.orphanedStep(sid);
          const adopted = how
            ? await withProgress(progress, () => engine.adoptOrphanedExec(sid))
            : null;
          const setKeys = Object.keys(args.set ?? {});
          if (adopted) {
            const text = `${warning ? warning + "\n\n" : ""}${formatAdopted(adopted, how)}\n\nTransition "${args.transition}" was NOT taken${setKeys.length > 0 ? ` and its \`set\` keys were NOT written` : ""} — the session moved on; choose from the state above.`;
            return { content: [{ type: "text", text }], isError: true };
          }
          const leaving = Object.keys(engine.getStatus(sid).availableTransitions);
          const status = await withProgress(progress, () =>
            engine.transition(sid, args.transition, args.actor, args.set),
          );
          const settings = status.settingsWarning === undefined ? [] : [status.settingsWarning];
          if (status.dispatcherHandoff)
            return {
              content: [{ type: "text", text: [...settings, formatStatus(status)].join("\n\n") }],
            };
          const setLine = setKeys.length > 0 ? `Context set: ${setKeys.join(", ")}.\n\n` : "";
          const arriving = Object.keys(status.availableTransitions);
          const body =
            setLine +
            formatStatus(status, {
              sameRoutesAsBefore:
                leaving.length > 0 &&
                leaving.length === arriving.length &&
                leaving.every((n, i) => n === arriving[i]),
            });
          const notices = [
            ...settings,
            ...starvationLines(storage, sid),
            ...unshownStale(engine, sid, body),
            ...deliveryNotice(engine, sid),
            ...unansweredNotice(engine, sid),
            ...unshownParentAnswers(engine, sid, body),
            ...unshownOwed(engine, sid, body),
            ...unshownDeadAfter(engine, sid, body),
            ...unshownRebind(engine, sid, body),
            ...curatorDue(engine, sid),
          ];
          const text =
            (warning ? warning + "\n\n" : "") +
            body +
            (notices.length > 0 ? `\n\n${notices.join("\n")}` : "") +
            (status.driverCall ? `\n\n${status.driverCall}` : "");
          markHeld(engine, sid, text);
          return { content: [{ type: "text", text }] };
        } catch (err) {
          return {
            content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
            isError: true,
          };
        }
      }),
  );

  // 5. context_set
  server.registerTool(
    "context_set",
    {
      description:
        "Save key-value data in the session context for later use. A nonempty task `ask_parent` queues a wake to the owning main conversation, even with a linked dispatcher, so the question is visible if its agent has stopped. Repeated writes of the same question while its wake is pending share that wake. A nonempty `parent_answer` or `parent_answer_ack` removes that task question from the wake, leaving other questions. A task session's `parent_answer` of `retry` interrupts its active Codex limit wait and retries the configured account chain. Off a limit wait it is a plain answer, recorded and relayed like any other, when `retry` is a transition of the current state; otherwise it is refused, naming the state's routes. A dispatcher's `tasks` entry (`ID=P driver=<id>`) whose id is not the agent linked with role `driver` to task session P is refused, naming the right id. A task driver writes `parent_answer_ack` (the first words of the answer) first thing when the parent's answer to its NEEDS-PARENT reached it: the question's `unanswered` mark and its UNANSWERED reminder end there, and status and `sessions` show `answered, acked <time>` for it. Other nonempty `parent_answer` values queue a wake for the linked dispatcher to relay them. Each but a `hold` is also kept and appended to the task's later Codex worker briefs (`codex_brief`), never a review brief. Clearing the last held answer retires its wake. The owning module asks main to resume the linked agent if its workflow stays idle after the send. If delivery is unavailable or unconfirmed, the reply gives the manual wake at collect or dispatch. A task session's `parent_answer` of `hold until_done: <queue id>` or `hold until_cmd: <command>` (optionally `hold deadline=<N>m|h …`, default 1h, at most 4h) holds a task standing at `blocked` until the engine sees the condition met; a `hold` with no condition, or off `blocked`, is refused, and any other answer ends the hold. When a following transition reads the key, put it in that transition's `set` (one call), or wait for this call to return before calling transition (separate message, not the same parallel batch). The key a state's `delivers:` names, written while the session stands at that state, is a DELIVERY: the answer says so, and warns when the session still owns a live pool waiter or lease (stop or await it before your last message).",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          session_id: z.string().optional().describe("Session identifier"),
          key: z.string().describe("Context key"),
          value: z.unknown().describe("Context value"),
          actor: z.string().optional().describe("Identity of the agent performing this action"),
          force: z
            .boolean()
            .optional()
            .describe("Skip PID ownership check (for cross-process operations)"),
        })
        .strict(),
    },
    args => {
      // an interrupt must not queue behind the transition that is waiting; a plain answer queues as any write does
      const interrupt =
        isCodexRetryAnswer(args.key, args.value) &&
        !engine.offersRetryRoute(sessionKey(args.session_id));
      const write = async (): Promise<CallToolResult> => {
        try {
          const sid = engine.resolveSessionId(args.session_id);
          if (sid.startsWith(CLOUD_ASK_PREFIX))
            throw new Error(
              `${sid} is a question of a cloud session: answer({ session_id: "${sid}", route, text })`,
            );
          engine.assertNotSuspended(sid);
          const warning = engine.assertOwnership(sid, args.force);
          const {
            derived,
            note: deliveryNote,
            settingsWarning,
            interrupted,
          } = await engine.setContextDelivering(sid, args.key, args.value, args.actor);
          if (interrupted)
            return {
              content: [
                {
                  type: "text",
                  text: [warning, deliveryNote, settingsWarning].filter(Boolean).join("\n"),
                },
              ],
            };
          // the last held answer cleared: a slot the engine owes its pick is taken now
          const settled =
            args.key === "parent_answer" ? await engine.settleOwedSlotAbove(sid) : undefined;
          const answerNote =
            args.key === "parent_answer" && typeof args.value === "string" && args.value.trim()
              ? engine.parentAnswerNote(sid)
              : undefined;
          const text =
            (warning ? warning + "\n" : "") +
            `Context "${args.key}" set successfully.` +
            (derived ? `\nmodel_table: ${derived}` : "") +
            (answerNote ? `\n${answerNote}` : "") +
            (settled
              ? `\nnote: the engine took the owed slot_free (the pick ran); read \`status\` of this session before the next move.`
              : "") +
            (deliveryNote ? `\n${deliveryNote}` : "") +
            (settingsWarning ? `\n${settingsWarning}` : "");
          return { content: [{ type: "text", text }] };
        } catch (err) {
          return {
            content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
            isError: true,
          };
        }
      };
      return interrupt ? write() : engine.serializeSession(sessionKey(args.session_id), write);
    },
  );

  // 6. modify
  server.registerTool(
    "modify",
    {
      description:
        "Add/change/remove states and transitions in the current session's workflow (overlay, does not modify YAML). An exec or fetch state is refused: those come only from a workflow file of a project the user trusted (Claude Code's folder trust, or `wf-trust`).",
      inputSchema: z
        .object({
          session_id: z.string().optional().describe("Session identifier"),
          add_state: StateDefinitionSchema.extend({ name: z.string() })
            .optional()
            .describe("Add a new state"),
          add_transition: z
            .object({
              from: z.string(),
              name: z.string(),
              to: z.string(),
            })
            .optional()
            .describe("Add a transition"),
          remove_transition: z
            .object({
              from: z.string(),
              name: z.string(),
            })
            .optional()
            .describe("Remove a transition"),
          force: z
            .boolean()
            .optional()
            .describe("Skip PID ownership check (for cross-process operations)"),
        })
        .strict(),
    },
    args =>
      engine.serializeSession(sessionKey(args.session_id), async () => {
        try {
          const sid = engine.resolveSessionId(args.session_id);
          engine.assertNotSuspended(sid);
          const warning = engine.assertOwnership(sid, args.force);
          const messages = await modifier.modify(sid, {
            add_state: args.add_state,
            add_transition: args.add_transition,
            remove_transition: args.remove_transition,
          });
          const text =
            (warning ? warning + "\n" : "") + `Modifications applied:\n${messages.join("\n")}`;
          return { content: [{ type: "text", text }] };
        } catch (err) {
          return {
            content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
            isError: true,
          };
        }
      }),
  );

  // 7. create
  server.registerTool(
    "create",
    {
      description:
        "Create a new workflow definition (saves as YAML for reuse). The settings filenames are reserved in project workflow directories. A definition with an exec or fetch state is refused: write that file yourself in a project the user trusted (Claude Code's folder trust, or `wf-trust`).",
      inputSchema: z
        .object({
          name: z.string().min(1).describe("Workflow name"),
          definition: z
            .object({
              description: z.string().optional(),
              initial: z.string().min(1),
              max_transitions: z.number().int().positive().optional(),
              states: z.record(StateDefinitionSchema),
            })
            .describe("Full workflow definition"),
          scope: z
            .enum(["project", "global"])
            .optional()
            .describe(
              "Where to save: project (.claude/workflows/) or global (~/.claude/workflows/). Default: project if available, else global.",
            ),
        })
        .strict(),
    },
    async args => {
      try {
        const filePath = await modifier.create(args.name, args.definition, args.scope);
        return {
          content: [{ type: "text", text: `Workflow "${args.name}" created at ${filePath}` }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 8. delete
  server.registerTool(
    "delete",
    {
      description:
        "Delete a workflow definition (removes its YAML file). The settings filenames are reserved in project workflow directories.",
      inputSchema: z
        .object({
          name: z.string().min(1).describe("Workflow name to delete"),
          scope: z
            .enum(["project", "global"])
            .optional()
            .describe(
              "Where to look: project, global, or both (default). Project checked first when unspecified.",
            ),
        })
        .strict(),
    },
    async args => {
      try {
        // stored frames carry the canonical name: compare the request in it
        const target = canonicalWorkflowName(args.name, "a delete by name");
        const activeSessions = storage
          .readAll()
          .filter(s => s.stack.length > 0 && s.stack.some(f => f.workflow === target));
        if (activeSessions.length > 0) {
          const ids = activeSessions.map(s => s.session_id).join(", ");
          throw new Error(
            `Cannot delete workflow "${args.name}": ${activeSessions.length} active session(s) (${ids}). Abort or complete them first.`,
          );
        }

        const filePath = loader.delete(args.name, args.scope);
        return {
          content: [{ type: "text", text: `Workflow "${args.name}" deleted: ${filePath}` }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 9. abort
  server.registerTool(
    "abort",
    {
      description:
        "Abort the workflow (pop all stack frames, end session; its active descendants end with it). Refused for a root or a session with active descendants unless caller_session_id names the target or an ancestor of it, or force: true with a reason.",
      inputSchema: z
        .object({
          session_id: z.string().optional().describe("Session identifier"),
          force: z.boolean().optional().describe(FORCE_DESCRIPTION),
          reason: z.string().optional().describe(REASON_DESCRIPTION),
          caller_session_id: z.string().optional().describe(CALLER_DESCRIPTION),
        })
        .strict(),
    },
    args => {
      const scopeOf = (sid: string) =>
        scopeVerdict(storage, {
          tool: "abort",
          target: sid,
          caller: args.caller_session_id,
          force: args.force,
          reason: args.reason,
        });
      // Kill first, outside the queue: the session's own running transition
      // holds the queue for as long as its foreground exec runs. An unresolved
      // id, a refused ownership or a refused scope kills nothing; the queued
      // run reports it.
      try {
        const sid = engine.resolveSessionId(args.session_id);
        engine.assertOwnership(sid, args.force);
        if (scopeOf(sid).refusal === undefined) engine.killSessionTree(sid);
      } catch {
        /* reported below */
      }
      return engine.serializeSession(sessionKey(args.session_id), async () => {
        try {
          const sid = engine.resolveSessionId(args.session_id);
          const warning = engine.assertOwnership(sid, args.force);
          const scope = scopeOf(sid);
          if (scope.refusal) throw new Error(scope.refusal);
          const count = activeSubtree(storage, sid).length;
          console.error(
            `abort: session ${sid} by ${args.caller_session_id ?? "an unnamed caller"} ends ${count} session(s)` +
              (scope.overridden ? `; forced: ${scope.overridden}` : ""),
          );
          await engine.abort(sid);
          const text =
            (warning ? warning + "\n" : "") +
            `Session "${sid}" aborted${count > 1 ? ` (${count} sessions ended with it)` : ""}.`;
          return { content: [{ type: "text", text }] };
        } catch (err) {
          return {
            content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
            isError: true,
          };
        }
      });
    },
  );

  // 10. sessions
  server.registerTool(
    "sessions",
    {
      description:
        "List all workflow sessions (active shown first, recent inactive limited to 3). Active Codex limit waits show their retry time. [STALE] marks an active session whose state saw no engine call, and no child of it ended, for longer than its stale_after (its agent may be dead or stuck). [asks the parent: …] marks a driver's open `ask_parent`: `unanswered <age>`, or `answered, acked <time>` once its driver wrote `parent_answer_ack`.",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          all: z
            .boolean()
            .optional()
            .describe("Show sessions from all processes. Default: only current process."),
        })
        .strict(),
    },
    async args => {
      const pid = ownerPid();
      const allSessions = storage.readAll();
      const sessions = args.all
        ? allSessions
        : allSessions.filter(s => s.context.claude_code_pid === pid);
      if (sessions.length === 0) {
        const hint = args.all ? "" : " Use sessions({ all: true }) to see all processes.";
        return { content: [{ type: "text", text: `No sessions found.${hint}` }] };
      }

      const now = Date.now();
      const parents = activeParents(allSessions);
      const formatSession = (s: SessionState): string => {
        const isActive = s.stack.length > 0;
        const frame = isActive ? s.stack[s.active_frame] : null;
        const stateInfo = frame
          ? `${frame.workflow} @ ${frame.current_state}`
          : `(${s.outcome ?? "completed"})`;
        const depth = s.stack.length > 1 ? ` [depth: ${s.stack.length}]` : "";
        const parent = s.parent_session_id ? ` [child of ${s.parent_session_id}]` : "";
        const suspended = isActive && s.suspended_at ? ` [suspended since ${s.suspended_at}]` : "";
        const starved =
          isActive && s.pool_starved
            ? ` [POOL STARVED since ${s.pool_starved.since}: ${s.pool_starved.note}]`
            : "";
        const st = isActive ? engine.staleness(s, parents, now) : undefined;
        const stale = st ? ` [STALE: ${staleNote(st)}]` : "";
        const askNow = isActive ? askStanding(s, now) : null;
        const asking = askNow ? ` [asks the parent: ${askStandingNote(askNow)}]` : "";
        const pidInfo =
          args.all && s.context.claude_code_pid !== undefined
            ? ` [pid: ${s.context.claude_code_pid}${s.context.claude_code_pid === pid ? " ★" : ""}]`
            : "";
        const codexWait = codexWaitLine(frame?.current_state, s.context);
        return `  ${s.session_id}: ${stateInfo}${depth}${parent}${suspended}${starved}${stale}${asking}${pidInfo} (updated: ${s.updated_at})${codexWait ? `\n    ${codexWait}` : ""}`;
      };

      const active = sessions.filter(s => s.stack.length > 0);
      const inactive = sessions.filter(s => s.stack.length === 0);
      inactive.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const abandoned = inactive.filter(s => s.outcome === "abandoned");
      const completed = inactive.filter(s => s.outcome !== "abandoned");
      const recentAbandoned = abandoned.slice(0, 3);
      const recentCompleted = completed.slice(0, 3);

      const parts: string[] = [];

      parts.push("=== ACTIVE SESSIONS ===");
      if (active.length > 0) parts.push(active.map(formatSession).join("\n"));
      else parts.push("  (none)");

      if (recentAbandoned.length > 0) {
        const countLabel =
          abandoned.length > recentAbandoned.length
            ? ` (${recentAbandoned.length} of ${abandoned.length})`
            : "";
        parts.push("");
        parts.push(`=== ABANDONED${countLabel} ===`);
        parts.push(recentAbandoned.map(formatSession).join("\n"));
      }

      if (recentCompleted.length > 0) {
        const countLabel =
          completed.length > recentCompleted.length
            ? ` (${recentCompleted.length} of ${completed.length})`
            : "";
        parts.push("");
        parts.push(`=== RECENT COMPLETED${countLabel} ===`);
        parts.push(recentCompleted.map(formatSession).join("\n"));
      }

      return {
        content: [{ type: "text", text: parts.join("\n") }],
      };
    },
  );

  // 11. set_priority
  // Outside the session queue: the session may be inside an exec that waits
  // for the very lease this re-ranks.
  const levels = Object.entries(PRIORITY_LEVELS)
    .map(([l, v]) => `${l} ${v}`)
    .join(", ");
  server.registerTool(
    "set_priority",
    {
      description:
        "Call only on the user's request; never raise your own session or change another project's. " +
        "Set the priority level of a session and its active descendants (later children inherit it). " +
        `Their WAITING pool entries are re-ranked at once; running leases keep theirs (no preemption). Levels: ${levels}; ` +
        "a lease's priority = its session level + the task offset (a queue line's priority, in tens: urgent +20, high +10, low -10) + the step's own priority.",
      inputSchema: z
        .object({
          session_id: z
            .string()
            .describe("Session identifier (any session, also another process's)"),
          level: PriorityLevelSchema.describe("low | normal | high | urgent"),
        })
        .strict(),
    },
    async args => {
      try {
        const { sessions, moved } = await engine.setPriority(args.session_id, args.level);
        return {
          content: [
            {
              type: "text",
              text: `Priority ${args.level} (${PRIORITY_LEVELS[args.level]}) set on ${sessions.join(", ")}; ${moved} waiting pool entr${moved === 1 ? "y" : "ies"} re-ranked.`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 12. pool_status
  server.registerTool(
    "pool_status",
    {
      description:
        "The machine-wide thread pool, as `wf-run --status` shows it: budget and load, then one line per lease " +
        "and per waiter (in admission order) — pid, threads/locks held or wanted, priority and level, since when, project, session, step, label. " +
        "Shows what each measured lease runs against what it holds (`runs ~N`) and flags one whose processes run well above its threads (`OVERRUN`) or well below them for 30 s (`UNDERUSE`), a waiter queued past `starve_after` (`STARVED`) and a pool that granted nothing that long. " +
        "A lease whose label has enough prior runs shows its approximate time left (`~45m left (typ. 3h35m, 5 runs)`, or `over typical by N`), accounting for time at each size when the command uses `wf-run --shrink`. " +
        "Runs one admission pass (reaps dead entries, may grant a waiting lease).",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z.object({}).strict(),
    },
    async () => {
      try {
        return {
          content: [
            { type: "text", text: formatPoolStatus(await pool.measuredStatus(), pool.dir) },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 13. resume
  server.registerTool(
    "resume",
    {
      description:
        "Continue a SUSPENDED session after its Claude Code process exits. For automatic pickup, `claude --resume` follows conversation handovers written or followed within the last 30 days through SessionStart. " +
        "This tool hands the session and its sub-tree to this process and returns the session's status. The resumed session records the current conversation ID; when none is recorded for this process the reply warns that the old ID stays. For a capped session, a raised workflow max_transitions is applied without changing its other snapshot definitions. A session stopped inside " +
        "an action state finishes it first; a completed result blocked by the cap is retained and routed without rerunning. An exec still running is waited for; one that left no result runs again. " +
        "Lists its suspended sub-agent sessions with the message that wakes each agent. A sub-agent continues ITS OWN session with resume, not start. " +
        "A session whose recorded owner process looks alive is refused; `force: true` takes it (and its active sub-tree) over anyway and records the forced takeover in its history.",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          session_id: z.string().describe("The suspended session to continue"),
          force: z
            .boolean()
            .optional()
            .describe(
              "Take the session over even when its recorded owner process looks alive (a recycled PID, a conversation that is gone)",
            ),
        })
        .strict(),
    },
    (args, extra) =>
      engine.serializeSession(args.session_id, async () => {
        try {
          const resumed = await withProgress(progressOf(extra), () =>
            engine.resume(args.session_id, args.force ? { force: true } : undefined),
          );
          const settings = engine.takeSettingsWarning(resumed.status.sessionId);
          const text = [settings, formatResume(resumed)].filter(Boolean).join("\n\n");
          return { content: [{ type: "text", text }] };
        } catch (err) {
          return {
            content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
            isError: true,
          };
        }
      }),
  );

  // answer — the owner's answer to a task's human wait
  server.registerTool(
    "answer",
    {
      description:
        "Record the owner's answer to a session that stands at a human wait state (`human:`; a task driver's `AWAITING task=<ID> session=<P>` line, " +
        "the dashboard's `Awaiting you` section): `route` is one of the state's answers, `text` the owner's words verbatim (the engine writes them " +
        "into the state's answer key when the task moves on). The task's queue line is marked answered: the next pick resumes it before any " +
        "pending line (priority, then the longest wait). The engine runs or queues that pick for a linked dispatcher and the owning Claude Code workflow module delivers the wake. The module also sends the task's linked driver its wake once the line runs; a driver the host no longer delivers to, or one that takes no step past the state's stale window, is reported as `driver gone: re-spawn from driver_call` (a STALE line). At collect the pick can use `refill: pick` when `slot_free` is absent. The owning module asks main to resume the linked agent if its workflow stays idle after the send. If delivery is unavailable or unconfirmed, the reply gives the manual wake. Call it only with the user's own answer. " +
        "A `session_id` of the form `cloud-<id>` is a question of a cloud session (docs/queue.md § Cloud window): `AWAITING` takes the user's own words, `NEEDS-PARENT` your decision; it is taken once.",
      inputSchema: z
        .object({
          session_id: z.string().describe("The waiting session (the AWAITING line's session=)"),
          route: z.string().describe("One of the wait state's answers (its transitions)"),
          text: z
            .string()
            .optional()
            .describe("The owner's words, verbatim (a fix list, a reason); default empty"),
        })
        .strict(),
    },
    async args => {
      try {
        if (args.session_id.startsWith(CLOUD_ASK_PREFIX)) {
          const said = engine.answerCloud(args.session_id, args.route, args.text ?? "");
          return { content: [{ type: "text", text: said }] };
        }
        const r = await engine.answer(args.session_id, args.route, args.text ?? "", "main");
        const settings = engine.takeSettingsWarning(args.session_id);
        return { content: [{ type: "text", text: [r.note, settings].filter(Boolean).join("\n") }] };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 14. suspended
  server.registerTool(
    "suspended",
    {
      description:
        "List suspended sessions of this project (the git root of this server's cwd) — e.g. after switching accounts, " +
        "when the conversation that owned them cannot be resumed. Continue one with resume({ session_id }).",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          all: z
            .boolean()
            .optional()
            .describe("Every project's suspended sessions. Default: this project's only."),
        })
        .strict(),
    },
    async args => {
      const list = engine.listSuspended(args.all ? undefined : projectRoot(process.cwd()));
      if (list.length === 0) return { content: [{ type: "text", text: "No suspended sessions." }] };
      const ids = new Set(list.map(s => s.session_id));
      const lines = ["=== SUSPENDED SESSIONS ==="];
      for (const s of list) {
        const child = s.parent_session_id && ids.has(s.parent_session_id);
        const agent = s.agent_id ? ` [agent ${s.agent_id}]` : "";
        const exec = s.running_exec ? ` [exec in flight: ${s.running_exec.state}]` : "";
        const cwd = args.all && typeof s.context.cwd === "string" ? ` [${s.context.cwd}]` : "";
        lines.push(
          `  ${child ? "  ↳ " : ""}${s.session_id}: ${where(s)}${child ? ` [child of ${s.parent_session_id}]` : ""}${agent}${exec}${cwd} (since ${s.suspended_at})`,
        );
      }
      lines.push(
        "",
        "Resume a root with resume({ session_id }); its output names the sub-agents to wake.",
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // 15. link_agent
  server.registerTool(
    "link_agent",
    {
      description:
        "Record which sub-agent (the Agent tool's agent id: 'a' and hex, never a placeholder: anything else is refused) drives a child session, so that after a restart resume() " +
        "of the parent names the agent to wake with SendMessage. Call it once the child session id is known (sessions() lists children). " +
        "It also records the parent's state and visit: status() of the parent marks the agent current at that visit, " +
        "stale at a later visit of the state; linking again re-records it. `role` says what the agent is to that session: " +
        "`driver` (the agent that drives the session or its active dispatcher campaign) or another " +
        "(`worker`, `decider`, `reviewer`, ...), which never replaces the driver. Omitted: the first agent linked to a session is its driver, " +
        "and on a session of a `driver:` workflow a different agent linked later is a worker; a spawner of a driver (the dispatcher) passes `driver`, " +
        "a driver linking its worker onto the task session passes `worker`. After linking a dispatcher, wake it with SendMessage before it starts work. " +
        "`workflow-module` (not an agent id) links the plan pane module as the driver of a dispatching session in module mode (WF_DISPATCHER=module); the engine refuses it anywhere else. Every agent linked stays in the session history, so " +
        "the ledger's spend sums a respawned worker's earlier agents too. Each call is also recorded with its time, the parent's state and the stage that state spawns on, " +
        "so the ledger splits the spend per agent and stage (a worker linked again for a fix round splits at the call).",
      annotations: ENGINE_STATE_ONLY,
      inputSchema: z
        .object({
          session_id: z.string().describe("The sub-agent's session"),
          agent_id: z
            .string()
            .min(1)
            .describe(
              "The Agent tool's id of that sub-agent ('a' and hex, e.g. a15bb6b2a76ef441c), or `workflow-module` for a dispatching session in module mode",
            ),
          role: z
            .string()
            .regex(ROLE_NAME)
            .optional()
            .describe(
              "What the agent is to the session: `driver` (replaces the current driver or dispatcher) or `worker` / `decider` / `reviewer` / ... (never does). Omitted: see the tool's description",
            ),
        })
        .strict(),
    },
    async args => {
      try {
        const step = await engine.linkAgent(args.session_id, args.agent_id, args.role);
        const at = step ? ` at its parent's ${step.state} visit ${step.visit}` : "";
        const linked = storage.read(args.session_id);
        const driver = linked?.stack[linked.active_frame]?.dispatcher
          ? dispatcherHandoffOf(linked)?.agent_id
          : linked?.agent_id;
        const as =
          driver !== undefined && driver !== args.agent_id
            ? ` as ${args.role ?? "worker"}; the session's agent stays ${driver}`
            : "";
        return {
          content: [
            {
              type: "text",
              text: `Session "${args.session_id}" linked to agent ${args.agent_id}${as}${at}.`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 16. queue_next
  server.registerTool(
    "queue_next",
    {
      description:
        "Admit the next tasks of a YAML task queue (header `batch_size:`, `tasks:` of `{id, status, difficulty, kind, priority, model, effort, executor, repo, workflow, after, touches, split_from, split_into, owner, sweep, on_end_tell_parent, exclusive, breaking, parked, ended, restored, base, text_hash, text, notes}`): " +
        "fills the window (batch_size minus the running tasks) in `priority:` order (urgent, high, normal, low; file order within one) with pending tasks whose `after:` ids are all done, " +
        "that are not `parked`, and whose `touches:` / `owner:` overlap no running or just-admitted task (`touches:` within " +
        "one repo only, where no `touches:` = overlaps every task; `exclusive: true` = overlaps every task of its own repo (another repo is unaffected), and while it waits only for running lines of its repo, no later line of that repo is admitted (`held for exclusive <ID>`; header `exclusive_hold: no` turns that off); `breaking: true` = admitted only into an empty window, nothing else admitted while it runs; " +
        "header `overlap: files` = only file entries conflict, a directory or glob is a hint; two entries naming sections of one Markdown file (`docs/a.md § Heading`) conflict only when one section is or holds the other, a heading not found being the whole file; two entries naming records of one JSON file that the repo merges with a `record_merge:` driver (`apq.json § a.b`, `arms.json § arms[name=X]`) conflict only when one record is or holds the other, a bare entry being the whole file; files a running or awaiting line's worktree branch changed outside its `touches:` (a Markdown file by the sections changed, a record-merged JSON file by the records changed) count as that line's own, are recorded in `outside_touches:` with a note and printed as `warning: <ID> edits outside touches: …`; under header `layout_check:` a file changed in layout only does not count, and a failure of that command is a warning that keeps the file claimed; a pick's reads of those worktrees, git and that command, share 30 s: what they do not answer stays as recorded, with a warning, and a pick over 10 s says where its time went;a worktree git is at work in — merge, rebase, unfinished checkout — is not measured, its record stands and a warning says so); sets each admitted task running under the queue's lock, so two calls never admit one task. `backlog` tasks are never admitted. Returns id, " +
        "model, effort, repo (absolute), workflow (the line's, else the header's, else `research-task` for a research line whose repo or queue project has it), difficulty (1..10, when set: " +
        "the task workflow's model_table maps it to model/effort), kind (bug|feature|research; feature when the task has none), sweep (when set: the line's command, data for the project's workflow, no pick rule reads it), executor (when the line or the header names one: `codex` = the task's context `executor`, which runs its model_table Codex rows, else the engine's default Codex rows, as Codex) and text per admitted task. `batch_size: 0` pauses ordinary lines; answered waits and urgent lines may use reserve slots. Both window and reserve at 0 pause all admission. With nothing running, a queue whose lines only window 0 keeps out is paused (not done), whatever the reserve.An answered wait names its linked driver to SendMessage first; only a failed SendMessage warrants a fresh driver. " +
        "With the header's `reserve_slots: N` an answered human wait, an `urgent` pending line or one whose `cloud_result:` is back is also admitted into up to N slots above a full window (marked `reserve`); every other line waits. " +
        "A line whose `cloud_result:` is back goes before every line that is not urgent; at most two such lines run at once, unless marked urgent. " +
        "An `urgent` or `high` line skipped for overlap for the header's `starved_after:` minutes (default 60) is printed as a `STARVED: task=<ID> …` line naming its blockers and the colliding paths: tell the user. " +
        "When the project's curator config (`.claude/curator.yaml`, or the header's `curator:`) has a job due and a slot is free, the pick first adds a `CURATOR-<date>-<n>` line (workflow `curator`, priority high unless the config's `priority:` says otherwise, `touches: []`) and admits it like any line. " +
        "The exec form is `$WF_PLUGIN_ROOT/scripts/wf-queue`.",
      inputSchema: z
        .object({
          ...QUEUE_SEL,
          dry_run: z.boolean().optional().describe("Show what would be admitted; mark nothing"),
          explain: z
            .union([z.boolean(), z.literal("all")])
            .optional()
            .describe(
              "Why pending lines wait: substantive reasons by name, `window full` folded into one line; " +
                '"all" = one line per pending line',
            ),
        })
        .strict(),
    },
    async args => {
      try {
        const r = await pickQueue(resolveQueueFile(args), { dryRun: args.dry_run === true });
        return {
          content: [
            {
              type: "text",
              text: formatQueueNext(
                r,
                args.explain === "all" ? "all" : args.explain === true,
                storage,
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
          isError: true,
        };
      }
    },
  );

  // 17. queue_mark
  server.registerTool(
    "queue_mark",
    {
      description:
        "Change one task's status in a YAML task queue under its lock: running pending→running (with `retry: true`: " +
        "failed→running, a failed task run again; its `difficulty: N` becomes N+1, at most 10. The reply names a reusable blocked task session when one holds the line), done running→done, failed running→failed, released running→pending " +
        "(nothing of the task was made), promoted backlog→pending (refused for a line with no `difficulty:`), shelved pending→backlog, dropped any open status (pending, running, awaiting, backlog) or failed→dropped: a line closed by the parent's decision without running (or any more), not a failure; it needs a `note` (the reason), takes no force and writes `ended:`. Refuses any other current status. " +
        '`running` also refuses a pending line the picker would not admit (overlap, after, exclusive, breaking, parked) and names why; `force: "<reason>"` marks it anyway and notes the reason. ' +
        "`note` is appended to the task's `notes:` as `{from, date, text}` (`from` defaults to `mark`). " +
        "A mark to failed or dropped that leaves pending or backlog lines with an `after:` on it (no `split_into`: they can never be admitted) answers with a line naming them and the fix: drop the after, or retarget it to the requeued or split line. " +
        "A mark that opens admission can run a pick and queue a wake for the linked dispatcher. The owning module asks main to resume the linked agent if its workflow stays idle after the send. If delivery is unavailable or unconfirmed, the reply gives the manual wake. At report it uses the declared `refill: pick` route. An automatic pick failure directs an available retry to the owning conversation. An agentless session at report, collect or dispatch owes main a wake with the next action.",
      inputSchema: z
        .object({
          ...QUEUE_SEL,
          id: z.string().min(1).describe("The task id"),
          to: z
            .enum(Object.keys(MARK_TARGETS) as [MarkTarget, ...MarkTarget[]])
            .describe("running | done | failed | released | promoted | shelved | dropped"),
          note: z
            .string()
            .optional()
            .describe("A note appended to the task's notes: (required with `to: dropped`)"),
          from: z.string().min(1).optional().describe("Who writes the note (default `mark`)"),
          retry: z
            .boolean()
            .optional()
            .describe(
              "With `to: running`: restart a failed task (failed→running); its `difficulty:` is raised by one (≤10)",
            ),
          force: z
            .string()
            .min(1)
            .optional()
            .describe(
              "With `to: running` (pending→running): the reason to mark a line the picker would not admit (overlap, after, exclusive, breaking, parked); written into its notes",
            ),
        })
        .strict(),
    },
    async args => {
      try {
        const file = resolveQueueFile(args);
        const r = await markQueue(file, args.id, args.to, args.note, {
          retry: args.retry === true,
          ...(args.force !== undefined ? { force: args.force } : {}),
          ...(args.from !== undefined ? { from: args.from } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text:
                formatMark(r) +
                (args.to === "running"
                  ? args.retry === true && r.cloud !== true
                    ? engine.queueRetryNote(file, args.id)
                    : ""
                  : await pickNote(engine, storage, file, {
                      suggestStart: args.to === "promoted",
                    })),
            },
          ],
        };
      } catch (err) {
        return queueError(err);
      }
    },
  );

  // 18. queue_add
  server.registerTool(
    "queue_add",
    {
      description:
        "Add a task to a YAML task queue under its lock (the lock queue_next / queue_mark take, so no status " +
        "is lost to a concurrent write): `task` is `{id, status?: pending|backlog, difficulty, kind: bug|feature|research (absent = feature; any other value is refused), priority: urgent|high|normal|low (the pick admits urgent first, then lines whose `cloud_result:` is back, then higher first, then file order; any other value is refused), model, effort, executor: claude|codex (codex runs the task workflow's model_table Codex rows, else the engine's default ones, as Codex; absent = the header's `executor:`), repo, workflow, after: [ids], touches: [paths, or `file.md § Heading` for one section of a Markdown file; a heading not found is warned and claims the whole file; an entry that names no path — no `/` or `.`, nothing of that name in the repo, no `(new)` mark — is refused], split_from (the id of the line this one is a slice of; a task of the queue or its archive), owner, sweep, on_end_tell_parent (one line: the step the parent owes when the line ends; the dispatcher hands it back once as `OWED task=<ID> status=<done|failed> sha=<sha>: <text>`), exclusive, breaking, parked, text, notes: [{from, date, text}]}`; `ended` (the day a line reached done or failed) is queue_mark's: a new task cannot set it. " +
        "The line records where it was written: `base` (HEAD of the line's repo — `repo:` or the queue's project; left out when that is not a git repo) and `text_hash` (short sha256 of text + touches + owner (+ sweep when set)), both set by queue_add / queue_edit only; `ended` (queue_mark's), `restored` (the archive restore's), and `claim_session` (the engine's task session claim) are read-only to callers. " +
        "Refused unless it reads as a pick reads it: a new id, known keys only, every id in `after:` a task of the queue " +
        "(none a failed or dropped line with no `split_into`: it could never be admitted; no cycle), a one-word `workflow:`, a `repo:` that resolves, a `difficulty:` of 1..10 (REQUIRED on a pending line: `difficulty: <1-10> is required on a pending line`; backlog, `parked` and `model: —` lines need none), a `kind:` of bug|feature|research (a research line without a line or header `workflow:` runs `research-task` when its repo or the queue's project has one; the answer says `runs workflow <name>` and warns on a research line with a non-research workflow). The project's hygiene rules (its curator config's `hygiene` job: `require`, `rules`, `forbid_words`) apply too: a rule whose pattern admits exactly one value (`^research-task$`) FILLS a missing key and the answer says `filled by the project's hygiene rules: …`; any other violation refuses the write and names the rule. Goes after `after_id`, before `before_id`, " +
        "else last. A queue addressed by `queue` or by default that does not exist yet is CREATED (`batch_size: 1`, `tasks: []`) and the answer says so (a full `file` path that does not exist is an error, never created). A write that makes a line admissible while a slot is free is picked by the engine for a dispatcher agent's session; the workflow module in the owning Claude Code conversation delivers the recorded wake even with the plan pane closed. The owning module asks main to resume the linked agent if its workflow stays idle after the send. If delivery is unavailable or unconfirmed, the reply gives the manual wake. At report this uses the declared `refill: pick` route; an automatic pick failure directs an available retry to the owning conversation. An agentless session at report, collect or dispatch owes main a wake with the next action. The plan pane claims it inside the delivery callback, confirms when the owner’s turn starts, and retries on refresh if reload canceled the callback. The session’s next move clears it.",
      inputSchema: z
        .object({
          ...QUEUE_SEL,
          task: z
            .record(z.unknown())
            .describe("The new task: `id` and its fields by key (`text` the brief)"),
          after_id: z.string().min(1).optional().describe("Insert right after this line"),
          before_id: z.string().min(1).optional().describe("Insert right before this line"),
        })
        .strict(),
    },
    async args => {
      try {
        const file = resolveQueueFile(args);
        const r = await addQueueLine(
          file,
          args.task,
          {
            after: args.after_id,
            before: args.before_id,
          },
          { create: args.file === undefined },
        );
        const made = r.created ? `; the queue did not exist — created ${file}` : "";
        return {
          content: [
            {
              type: "text",
              text: `${r.id}: added at line ${r.lineNo}${made}${r.runs !== undefined ? `; ${r.runs}` : ""}${filledNote(r.filled ?? [])}${(r.warnings ?? []).map(w => `\nwarning: ${w}`).join("")}${await pickNote(engine, storage, file)}`,
            },
          ],
        };
      } catch (err) {
        return queueError(err);
      }
    },
  );

  // 18b. queue_add_batch
  server.registerTool(
    "queue_add_batch",
    {
      description:
        "Add SEVERAL tasks to a YAML task queue in ONE write under its lock, or none: `lines` is a list of the `task` mappings `queue_add` takes. " +
        "The whole list is judged as `queue_add` judges one line (its project hygiene rules fill a single-value gap and refuse any other violation), and as one list: every id new and unique, `after:` naming a task of the queue or of the list (no cycle across both), `difficulty:` on every pending line, the keys, `repo:`, `workflow:` and `kind:` as `queue_add` checks them. " +
        "Any failing line refuses the call and the answer names EVERY failing line with its reason; the file is not touched. The lines go in order after `after_id`, before `before_id`, else last; the queue must exist. " +
        "`split: <ID>` is the split mark: that line must be `running`; in the same write it ends `failed` (with `ended`, a note `split into …` and `split_into: [the new ids]`) and every new line gets `split_from: <ID>`. " +
        "A split line is not retried (`queue_mark` `retry` refuses it), and a line with `after: [<ID>]` waits for the split line's slices, not for the line itself. `split_from` may also be set by a plain `queue_add`; `split_into` is the engine's. A write that makes a line admissible while a slot is free is picked by the engine for a dispatcher agent's session; the workflow module in the owning Claude Code conversation delivers the recorded wake even with the plan pane closed. The owning module asks main to resume the linked agent if its workflow stays idle after the send. If delivery is unavailable or unconfirmed, the reply gives the manual wake. At report this uses the declared `refill: pick` route; an automatic pick failure directs an available retry to the owning conversation. An agentless session at report, collect or dispatch owes main a wake with the next action. The plan pane claims it inside the delivery callback, confirms when the owner’s turn starts, and retries on refresh if reload canceled the callback. The session’s next move clears it.",
      inputSchema: z
        .object({
          ...QUEUE_SEL,
          lines: z
            .array(z.record(z.unknown()))
            .min(1)
            .describe("The new tasks, each as `queue_add`'s `task` (`id` and its fields by key)"),
          after_id: z.string().min(1).optional().describe("Insert the list right after this line"),
          before_id: z
            .string()
            .min(1)
            .optional()
            .describe("Insert the list right before this line"),
          split: z
            .string()
            .min(1)
            .optional()
            .describe(
              "The running line these tasks are the slices of: marked split in the same write",
            ),
        })
        .strict(),
    },
    async args => {
      try {
        const file = resolveQueueFile(args);
        const r = await addQueueLines(file, args.lines, {
          after: args.after_id,
          before: args.before_id,
          split: args.split,
        });
        return {
          content: [
            { type: "text", text: `${formatAddBatch(r)}${await pickNote(engine, storage, file)}` },
          ],
        };
      } catch (err) {
        return queueError(err);
      }
    },
  );

  // 19. queue_edit
  server.registerTool(
    "queue_edit",
    {
      description:
        "Change one task's fields in a YAML task queue under the queue's lock: `set: { field: value }` " +
        '(difficulty, kind: bug|feature|research — anything else is refused, priority: urgent|high|normal|low — anything else is refused, model, effort, executor: claude|codex — anything else is refused, repo, workflow, after, touches, split_from, owner, sweep (one non-empty line: a command for the workflow of the project, no pick rule), on_end_tell_parent (one non-empty line: the step the parent owes when the line ends; the dispatcher hands it back once as `OWED …`), exclusive, breaking, parked, text (`ended` is set by queue_mark only, read-only here; so is `restored` (written by the archive restore); so are `base` / `text_hash`: an edit that changes text, touches, owner, sweep or repo rewrites both — base = HEAD of its repo now — and any other edit leaves them); `""` or null removes the field; `after`/`touches` a list or a comma-separated string) and/or `append_note` ' +
        "(appended to `notes:` as `{from, date, text}`, `from` default `parent`). The status is queue_mark's. " +
        "A set field keeps its place; values are checked as queue_add checks them (the project's hygiene rules too: a missing key with one admissible value is filled in and the answer says so; an edit is refused only for a violation it makes), so an edit that leaves a pending line (not parked, not `model: —`) with no `difficulty:` is refused (a line already without one stays editable). Setting or widening `after` on a RUNNING line adds a warning: `after` gates only admission, so the line keeps running and its driver is not told (the edit is still recorded for a rerun). A `touches` entry the edit adds must name a path, as in queue_add. Returns the task as written (YAML), then `<key>: was <value>` for each value it replaced or removed (a changed text by its old text_hash). Never call it only to read a line — to read a line: status({ session_id: <its task session>, key: \"queue_line\" }). A write that makes a line admissible while a slot is free is picked by the engine for a dispatcher agent's session; the workflow module in the owning Claude Code conversation delivers the recorded wake even with the plan pane closed. The owning module asks main to resume the linked agent if its workflow stays idle after the send. If delivery is unavailable or unconfirmed, the reply gives the manual wake. At report this uses the declared `refill: pick` route; an automatic pick failure directs an available retry to the owning conversation. An agentless session at report, collect or dispatch owes main a wake with the next action. The plan pane claims it inside the delivery callback, confirms when the owner’s turn starts, and retries on refresh if reload canceled the callback. The session’s next move clears it.",
      inputSchema: z
        .object({
          ...QUEUE_SEL,
          id: z.string().min(1).describe("The task id"),
          set: z
            .record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.null()]))
            .optional()
            .describe("Fields to set; an empty value removes one"),
          append_note: z.string().optional().describe("A note appended to the task's notes:"),
          from: z.string().min(1).optional().describe("Who writes the note (default `parent`)"),
        })
        .strict(),
    },
    async args => {
      try {
        const r = await editQueueLine(
          resolveQueueFile(args),
          args.id,
          args.set ?? {},
          args.append_note,
          args.from,
        );
        return {
          content: [
            {
              type: "text",
              text:
                r.task +
                (r.replaced !== undefined ? `\n${replacedNote(r.replaced)}` : "") +
                (r.runs !== undefined ? `\n${r.runs}` : "") +
                (r.filled !== undefined ? `\n${filledNote(r.filled).slice(2)}` : "") +
                (r.warnings ?? []).map(w => `\nwarning: ${w}`).join("") +
                (await pickNote(engine, storage, resolveQueueFile(args))),
            },
          ],
        };
      } catch (err) {
        return queueError(err);
      }
    },
  );

  // 20. queue_header
  server.registerTool(
    "queue_header",
    {
      description:
        "Set a task queue's header under its lock. The window: `batch_size: N` with `reason: <reason>` (both required together; " +
        "`0` is the pause: running tasks finish, nothing new is admitted). And/or `archive_after_days: N` (a whole number ≥ 1; " +
        "`null` removes the key = no automatic archiving; a pick archives the done / failed / dropped lines that ended over N days ago). " +
        "And/or `lessons_every: N` (a whole number ≥ 1; null removes it = default 5). " +
        "And/or `exclusive_hold: yes|no` (`no` turns off the hold of a waiting exclusive line: while a pending `exclusive: true` line waits only for running " +
        "lines of its repo, no later line of that repo is admitted; `null` removes the key = on). " +
        'And/or the run\'s own keys, each `null` removes: `base: ["<absolute repo path>=<sha>"]` (one entry per repo the tasks touch), `review_base: ["<absolute repo path>=<sha>"]` (the diff baseline of the cross-check per repo: its next visit reviews only the delta from it; one entry per repo in ONE call: a set replaces the whole list), `land_test: <command run after each merge>`, ' +
        "`record_file: <file a landed task appends a record line to>`, `land_branch: <branch>`, `overlap: paths|files`, " +
        "`land_mode: linear|merge` (how bundled `batch-task` lands: linear, the default, = one fast-forwarded commit with a `Slice: <ID>` trailer; merge = `git merge --no-ff`), " +
        "`merge_driver: <name>=<command>` (the git merge driver its rebase runs), `record_merge: [<name>]` (the `.gitattributes` merge=<name> drivers that merge JSON record by record: the pick then lets two lines edit different records of one such file), `layout_check: <driver>[,<driver>]=<command>` (the command that says which files a branch changed in layout only; a file those drivers merge and no `touches:` entry names is then not claimed outside `touches:`), `sync_build:<command run in the task's worktree after its branch is rebased>`, `executor: claude|codex` (the executor of a line without its own: codex runs the task workflow's model_table Codex rows, else the engine's default ones, as Codex). " +
        "And/or `reserve_slots: N` (a whole number ≥ 0, `0` or `null` = none: up to N lines run above the window, admitted only for an answered human wait, an `urgent` pending line or one whose `cloud_result:` is back; they remain available when `batch_size: 0`). " +
        "And/or the limits, each a whole number of minutes ≥ 1, `null` removes: `stale_task_after` (a task session stale that long is raised to the parent; default 60), " +
        "`starved_after` (an `urgent` or `high` line skipped for overlap that long raises `STARVED`; default 60), " +
        "`agent_ping_after` (a linked agent silent that long is pinged through its driver; without it there is no watch unless a state sets `ping_after`), " +
        "`agent_parent_after` (still silent that long after the ping, the parent is told; default 10). " +
        '`until: "<TASK-ID> done"` with the window makes it temporary: the engine restores the window and reason it replaced at the mark of that line that leaves running (done, failed, dropped or released), so a raised window is never left raised; a plain window set meanwhile drops the pending revert. ' +
        "One call sets the window, either key or all; the other header keys are untouched. " +
        "When the window grows and a live dispatcher session holds the queue, the answer adds one line naming that session, its state and the call that makes it use the new window (`lines added` to its agent at `collect`, `retry` at `paused`; `transition` `refill` / `retry` when main drives it); a hand edit of the file is not noticed. At report, if a pick can admit work and the workflow declares `refill: pick`, the engine runs that route for a linked dispatcher agent; at paused it takes `retry: pick` the same way, and an agentless dispatcher owes main the wake. At cross_check the pick is owed until the session reaches report.If it fails, the reply directs an available retry to the owning conversation. An admissible window raise records an owner wake for an agentless dispatcher at report, collect, dispatch or paused. The plan pane claims it inside the delivery callback, confirms when the owner’s turn starts, and retries on refresh if reload canceled the callback. Delivery to main is at least once: after a sender exits, an unacknowledged wake can be resent with the same ID. If no dispatcher session holds the queue, the reply asks main to start one. For a raise made in the pane, the owner receives start instructions only if the request is still valid when the turn starts. A `reserve_slots` raise that makes an answered wait or an `urgent` line admissible does all of this as a window raise does; one that makes nothing admissible wakes nobody.",
      inputSchema: z
        .object({
          ...QUEUE_SEL,
          batch_size: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe("The window; 0 pauses ordinary lines"),
          reason: z
            .string()
            .min(1)
            .optional()
            .describe("Why — written as the header's `reason:`; required with batch_size"),
          archive_after_days: z
            .number()
            .int()
            .min(1)
            .nullable()
            .optional()
            .describe(
              "Days after which a pick archives a done / failed / dropped line; null removes the key",
            ),
          lessons_every: z
            .union([z.number(), z.string()])
            .nullable()
            .optional()
            .describe(
              "Lands between LESSONS blocks; a whole number ≥ 1; null removes it = default 5",
            ),
          exclusive_hold: z
            .enum(["yes", "no"])
            .nullable()
            .optional()
            .describe(
              "no = a waiting exclusive line does not hold its repo; yes = it does (the default); null removes the key",
            ),
          base: z
            .array(z.string().min(1))
            .min(1)
            .nullable()
            .optional()
            .describe(
              "`<absolute repo path>=<sha>` per repo the tasks touch; null removes the key",
            ),
          review_base: z
            .array(z.string().min(1))
            .min(1)
            .nullable()
            .optional()
            .describe(
              "`<absolute repo path>=<sha>` per repo the cross-check reviewed up to, all in one call (a set replaces the whole list); its next visit diffs from it; null removes the key",
            ),
          land_test: z
            .string()
            .min(1)
            .nullable()
            .optional()
            .describe("The command run after each merge (one line); null removes the key"),
          record_file: z
            .string()
            .min(1)
            .nullable()
            .optional()
            .describe("A file a landed task appends one record line to; null removes the key"),
          land_branch: z
            .string()
            .min(1)
            .nullable()
            .optional()
            .describe("The branch the lands target; null removes the key"),
          land_mode: z
            .enum(LAND_MODES)
            .nullable()
            .optional()
            .describe(
              "How bundled batch-task lands a branch: linear (one fast-forwarded commit) or merge (--no-ff); null removes the key = linear",
            ),
          merge_driver: z
            .string()
            .min(1)
            .nullable()
            .optional()
            .describe(
              "`<name>=<command>`: the git merge driver batch-task's rebase runs (`.gitattributes` names `merge=<name>`); null removes the key",
            ),
          record_merge: z
            .array(z.string().min(1))
            .min(1)
            .nullable()
            .optional()
            .describe(
              "Drivers (`merge=<name>` in `.gitattributes`) that merge a JSON file record by record; null removes the key",
            ),
          layout_check: z
            .string()
            .min(1)
            .nullable()
            .optional()
            .describe(
              "`<driver>[,<driver>]=<command>`: the merge=<name> drivers that merge by structure, and the command that says which changed files of a worktree are layout only, so the pick claims none of them (docs/queue.md); null removes the key",
            ),
          sync_build: z
            .string()
            .min(1)
            .nullable()
            .optional()
            .describe(
              "The command batch-task runs in the task's worktree after a rebase moved its branch (one line); null removes the key",
            ),
          overlap: z
            .enum(["paths", "files"])
            .nullable()
            .optional()
            .describe("`files`: only FILE entries of `touches:` conflict; null removes the key"),
          executor: z
            .enum(["claude", "codex"])
            .nullable()
            .optional()
            .describe(
              "The executor of a line without its own `executor:`: `codex` runs the task workflow's model_table Codex rows, else the engine's default ones, as Codex; null removes the key (= claude)",
            ),
          reserve_slots: z
            .number()
            .int()
            .min(0)
            .nullable()
            .optional()
            .describe(
              "Extra slots above the window, for an answered wait or an `urgent` pending line only; 0 or null = none",
            ),
          cloud_slots: z
            .number()
            .int()
            .min(0)
            .nullable()
            .optional()
            .describe("Opt-in, docs/queue.md § Cloud window; null removes the key"),
          cloud_account: z
            .literal("here")
            .nullable()
            .optional()
            .describe(
              "Only with cloud_slots, and only on the user's word: docs/queue.md § Cloud window",
            ),
          cloud_hold: z
            .null()
            .optional()
            .describe("Only with cloud_slots, and only on the user's word: null removes it"),
          stale_task_after: minutesLimit(
            "Minutes a task session stays stale before the parent is told; null removes the key (= 60)",
          ),
          starved_after: minutesLimit(
            "Minutes an urgent or high line is skipped for overlap before `STARVED`; null removes the key (= 60)",
          ),
          agent_ping_after: minutesLimit(
            "Minutes a linked agent stays silent before its driver is pinged; null removes the key (= no watch unless a state sets `ping_after`)",
          ),
          agent_parent_after: minutesLimit(
            "Minutes of silence after that ping before the parent is told; null removes the key (= 10)",
          ),
          until: z
            .string()
            .min(1)
            .optional()
            .describe(
              "`<TASK-ID> done`: with batch_size + reason, a temporary window. The engine puts the window and reason it replaced back at the mark of that line that leaves running (done, failed, dropped or released), and says so in that mark's answer",
            ),
        })
        .strict(),
    },
    async args => {
      try {
        const window = args.batch_size !== undefined || args.reason !== undefined;
        const keys = HEADER_KEY_ARGS.filter(k => args[k] !== undefined);
        if (!window && keys.length === 0)
          throw new QueueError(
            `queue_header needs batch_size + reason, a header key (${listedKeys(HEADER_KEY_ARGS)}), or several`,
          );
        if (window && (args.batch_size === undefined || args.reason === undefined))
          throw new QueueError("batch_size and reason go together");
        if (args.until !== undefined && !window)
          throw new QueueError("until goes with batch_size + reason: it ends a temporary window");
        const file = resolveQueueFile(args);
        const result = await setQueueHeader(
          file,
          args.batch_size !== undefined && args.reason !== undefined
            ? { batchSize: args.batch_size, reason: args.reason, until: args.until }
            : undefined,
          keys.map(k => [k, args[k] as HeaderValue | null] as const),
        );
        const windowGrew = result.window !== undefined && result.window.to > result.window.from;
        // first: the engine may lift a pause or refill a report itself, and the nudge names only what is left to the caller
        const note = await pickNote(engine, storage, file, {
          reportOnly: true,
          notifyMain: windowGrew || result.reserveRaise !== undefined,
        });
        const lines: string[] = [];
        if (result.window !== undefined)
          lines.push(
            formatWindow(result.window),
            ...windowNudgeLines(storage, file, result.window),
          );
        lines.push(...result.keys.map(formatHeaderKey));
        if (result.reserveRaise !== undefined)
          lines.push(...windowNudgeLines(storage, file, result.reserveRaise));
        return { content: [{ type: "text", text: lines.join("\n") + note }] };
      } catch (err) {
        return queueError(err);
      }
    },
  );
}

/** The `queue_header` arguments that set one header key, in the order they are written. */
const HEADER_KEY_ARGS = [
  "archive_after_days",
  "lessons_every",
  "reserve_slots",
  "cloud_slots",
  "cloud_account",
  "cloud_hold",
  "exclusive_hold",
  "overlap",
  "base",
  "review_base",
  "land_test",
  "record_file",
  "land_branch",
  "land_mode",
  "merge_driver",
  "record_merge",
  "layout_check",
  "sync_build",
  "executor",
  ...MINUTE_HEADER_KEYS,
] as const;

/** A `queue_header` argument of {@link MINUTE_HEADER_KEYS}: a number sets the limit, null removes the key. */
const minutesLimit = (describe: string) =>
  z.number().int().min(1).nullable().optional().describe(describe);

/** The queue a call means: `file` (a full path), else `queue` (a name), else the project's default. */
const QUEUE_SEL = {
  file: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A queue file by full path (a queue of another repo); omit it to use `queue` or the default",
    ),
  queue: z
    .string()
    .min(1)
    .optional()
    .describe(
      "A queue by name: `.claude/batch/<queue>.yaml` of the project (the git root of the server's cwd; a worktree resolves to its main checkout). " +
        "Neither `file` nor `queue` = `.claude/batch/queue.yaml`",
    ),
};

function queueError(err: unknown): { content: { type: "text"; text: string }[]; isError: true } {
  return {
    content: [{ type: "text", text: `ERROR: ${(err as Error).message}` }],
    isError: true,
  };
}
