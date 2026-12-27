// Window-change nudges for what the engine does not move itself: a dispatcher at `collect` moves on a land's
// `slot_free` or main's `refill`, and one still at `paused` only on `retry`. `queue_header`,
// `wf-queue --batch-size` and `--header-set reserve_slots` (on a raise that admits a line) therefore name the live
// dispatcher session that holds the queue and the one call that makes it pick. All run Engine.pickOnQueueWrite first
// (report refills, lifted pauses, picks owed, wakes owed to main) and read the sessions after it.
import path from "node:path";
import type { Raise } from "./queue.js";
import { MODULE_DISPATCHER_ID } from "./driver.js";
import { dispatcherHandoffOf, where } from "./takeover.js";
import type { SessionState } from "./types.js";

/** The owner of a queue with no active dispatcher must start one before it can pick. */
export function startDispatcherMessage(file: string): string {
  return `The queue ${JSON.stringify(file)} can admit work. Start a dispatcher session for this queue with the \`start\` tool, using the project's dispatch workflow or the bundled \`batch\`. Follow its queue setup and spawn, link and wake the dispatcher if \`start\` returns a DRIVER block. Otherwise drive the session through pick and dispatch.`;
}

/** A durable wake is delivered by the workflow module in the session's owning conversation. */
export function dispatcherWakeNote(
  session: SessionState | null,
  message: "dispatch" | "answer" = "dispatch",
): string {
  const agent = session && dispatcherHandoffOf(session)?.agent_id;
  if (!session || !agent) return "inspect its status for the current dispatcher handoff.";
  if (agent === MODULE_DISPATCHER_ID)
    return "the workflow module of the owning Claude Code conversation takes it at its next pass (every 15 s while that window is open); send nothing.";
  const manual = `SendMessage({ to: "${agent}", message: "${message}" })`;
  if (!session.claude_session_id)
    return `automatic delivery is unavailable because the dispatcher session has no owning Claude Code conversation ID. Run ${manual} from the conversation that spawned the dispatcher.`;
  const wake = session.context.wake_owed;
  if (typeof wake === "string" && wake) {
    if (session.context.owner_wake_claimed === `agent-moved:${wake}`)
      return "the owning Claude Code conversation confirmed delivery of the dispatcher wake.";
    if (session.context.owner_wake_claimed === `agent-main:${wake}`)
      return "the owning Claude Code conversation was asked to wake or replace the dispatcher.";
  }
  return `the dispatcher wake is queued. Automatic delivery requires a workflow module that supports dispatcher wakes in the owning Claude Code conversation. If the module is unavailable or the dispatcher stays idle, run ${manual} in that conversation.`;
}

/**
 * The active dispatcher sessions of the queue `file`: a root session (no parent, not suspended) whose
 * context names that queue and a `task_workflow` (what the bundled `plan_queue` and a project heir's
 * set), and no `task` (a task session carries the queue file too). Include suspended sessions
 * when checking whether starting another dispatcher would create a duplicate.
 */
export function dispatcherSessionsOf(
  sessions: readonly SessionState[],
  file: string,
  includeSuspended = false,
): SessionState[] {
  const want = path.resolve(file);
  return sessions.filter(s => {
    const queue = s.context?.queue_file;
    return (
      s.stack?.length > 0 &&
      (includeSuspended || s.suspended_at === undefined) &&
      s.parent_session_id === undefined &&
      typeof queue === "string" &&
      queue !== "" &&
      path.resolve(queue) === want &&
      typeof s.context?.task_workflow === "string" &&
      s.context?.task_workflow !== "" &&
      s.context?.task === undefined
    );
  });
}

/**
 * The lines to add to the answer of a window change or a reserve raise (`knob`): for each live dispatcher session of the queue, its state and
 * the exact call that makes it use the grown number. Empty when it did not grow, or no session
 * holds the queue. `admitNow` = the lines a pick would admit now (a dispatcher at `collect` is told only when
 * it is above zero; one at `paused` always, since `retry` is its only way out of the pause).
 */
export function windowNudge(
  sessions: readonly SessionState[],
  file: string,
  r: Raise,
  admitNow: number,
): string[] {
  if (r.to <= r.from) return [];
  const out: string[] = [];
  for (const s of dispatcherSessionsOf(sessions, file)) {
    const at = s.stack[s.active_frame].current_state;
    const id = s.session_id;
    const agent = dispatcherHandoffOf(s)?.agent_id;
    // the module takes a refill at collect itself; a pause the engine could not lift is main's `retry`
    const send = (message: string, transition: string): string =>
      agent === MODULE_DISPATCHER_ID && transition !== "retry"
        ? "the workflow module takes `refill` at its next pass; send nothing"
        : agent !== undefined && agent !== MODULE_DISPATCHER_ID
          ? `SendMessage({ to: "${agent}", message: "${message}" })`
          : `transition({ session_id: "${id}", transition: "${transition}" })`;
    const head = `note: ${r.knob === "reserve" ? "reserve_slots" : "batch_size"} ${r.from} → ${r.to}; dispatcher session ${id} (${where(s)}) holds this queue`;
    if (at === "paused") {
      out.push(
        `${head} and leaves the pause only on \`retry\`: ${send("retry", "retry")} (the pick then admits ${admitNow} line(s)).`,
      );
    } else if (admitNow > 0 && (at === "collect" || at === "dispatch" || at === "pick")) {
      const when = at === "collect" ? "" : `, once it stands at collect (it is at ${at} now)`;
      out.push(
        `${head} and picks only on a land; a pick would admit ${admitNow} line(s) now${when}: ${send("lines added", "refill")} (\`refill\` at collect).`,
      );
    }
  }
  return out;
}
