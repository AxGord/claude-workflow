// The SessionStart hook's access to the sessions — hooks/workflow-start.sh runs:
//   node build/session-cli.js pickup <state-dir> <resumed-conversation-id> <claude-pid>
//   node build/session-cli.js active <state-dir> <claude-pid>
// and prints what it prints. No server is involved: the hook runs before the
// new process's server answers, and writes go through Storage's file locks.
import { ownerConversation } from "./owner-pid.js";
import { Storage } from "./storage.js";
import type { SessionState } from "./types.js";
import type { IsRoute } from "./agent-link.js";
import type { Loader } from "./loader.js";
import { workflowLoader } from "./workflow-dirs.js";
import { Engine, MAIN_WAKE_OWED_KEY, OWNER_WAKE_CLAIM_KEY, WAKE_OWED_KEY } from "./engine.js";
import { Executor } from "./executor.js";
import { changeWakeClaim, type WakeAction } from "./wake-claim.js";
import {
  PickupFailure,
  STATUS_TOOL,
  dispatcherSplit,
  drivenByRootAgent,
  pickUpConversation,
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
): Promise<string> {
  try {
    const roots = await pickUpConversation(
      storage,
      resumedConversation,
      pid,
      at,
      ownerId,
      migrateNestedDispatcher,
    );
    return formatPickupReport(storage, roots, pid, ownerId, routeOf);
  } catch (error) {
    if (!(error instanceof PickupFailure)) throw error;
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
    const note = stepNote(root);
    if (note)
      lines.push(
        `    ${note.text}${note.fate === "running" ? " — the first status() / transition() of the session takes it over" : ""}`,
      );
    // a descendant another live process runs was not handed over
    const subs = descendants(root.session_id, children).filter(
      s => s.context.claude_code_pid === pid && s.claude_session_id === ownerId,
    );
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
    const main = context[MAIN_WAKE_OWED_KEY] as { id?: string } | undefined;
    const agentWake = context[WAKE_OWED_KEY];
    const campaign = current.stack[current.active_frame]?.dispatcher;
    const agent = campaign ? campaign.agent_id : current.agent_id;
    if (
      !(main?.id && !agent && key === `main:${main.id}`) &&
      !(typeof agentWake === "string" && agentWake && agent && key === `agent:${agentWake}`)
    )
      return null;
    const change = changeWakeClaim(context[OWNER_WAKE_CLAIM_KEY], action, key, token);
    if (!change) return null;
    reply = change.reply;
    if (change.claim === undefined) delete context[OWNER_WAKE_CLAIM_KEY];
    else context[OWNER_WAKE_CLAIM_KEY] = change.claim;
    return { ...current, context };
  });
  return reply;
}

/** What the hook and pane commands print for `argv`, or "". */
export async function cliReport(argv: readonly string[]): Promise<string> {
  const [command, stateDir, ...rest] = argv;
  const action = /^((?:claim|prepare|release|confirm))-owner-wake$/.exec(command)?.[1];
  if (action === "claim" || action === "prepare" || action === "release" || action === "confirm") {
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
      `usage: session-cli.js pickup|active <state-dir> … <claude-pid>, got: ${argv.join(" ")}`,
    );
  const storage = new Storage(stateDir, { eventLog: false });
  if (command === "pickup" && rest.length === 2) {
    const engine = new Engine(storage, cliLoader(), new Executor());
    return pickupReport(
      storage,
      rest[0],
      pid,
      undefined,
      s => engine.routeTest(s),
      s => engine.migrateNestedDispatcher(s),
      ownerConversation(stateDir, pid),
    );
  }
  if (command === "active" && rest.length === 1) return activeReport(storage, pid);
  throw new Error(`usage: session-cli.js pickup|active <state-dir> …, got: ${argv.join(" ")}`);
}

async function main(argv: readonly string[]): Promise<void> {
  const text = await cliReport(argv);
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
