// A task workflow's `driver:` — where its instructions live and the exact Agent call that spawns it.
// Pure but for `fs.existsSync` in `driverRefError`; the engine renders the call into `start`'s answer,
// so a dispatcher copies one block instead of composing the driver's prompt.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Dispatcher, Driver } from "./types.js";

/** The shipped drivers: `templates/drivers/<name>.md` of this plugin. */
export const SHIPPED_DRIVERS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "templates",
  "drivers",
);

/** The Agent call's `subagent_type` when `driver.agent_type` is not set: the plugin's own driver agent. */
export const DEFAULT_DRIVER_AGENT_TYPE = "workflow:driver";

/** The context key `start` keeps the rendered call in: `status({session_id, key: "driver_call"})` re-reads it whole. */
export const DRIVER_CALL_KEY = "driver_call";

const BARE_NAME = /^[A-Za-z0-9._-]+$/;

/** A `prompt_ref` → the absolute path of the instructions: a bare name is a shipped driver, else a path (`~/`, or relative to `cwd`). */
export function resolveDriverRef(
  ref: string,
  cwd: string,
  shippedDir = SHIPPED_DRIVERS_DIR,
): string {
  if (BARE_NAME.test(ref) && !ref.endsWith(".md")) return path.join(shippedDir, `${ref}.md`);
  if (ref === "~" || ref.startsWith("~/")) return path.join(os.homedir(), ref.slice(1));
  return path.resolve(cwd, ref);
}

/** The loader's check: a bare name must be a shipped driver (a path is the project's, checked when rendered). */
export function driverRefError(
  driver: Pick<Driver, "prompt_ref">,
  shippedDir = SHIPPED_DRIVERS_DIR,
): string | null {
  const ref = driver.prompt_ref;
  if (!BARE_NAME.test(ref) || ref.endsWith(".md")) return null;
  return fs.existsSync(path.join(shippedDir, `${ref}.md`))
    ? null
    : `driver.prompt_ref "${ref}": no shipped driver of that name (a path needs "/", "~" or ".md")`;
}

export interface DriverCallInput {
  readonly driver: Driver;
  /** The task session the driver takes over. */
  readonly sessionId: string;
  readonly task: string | undefined;
  readonly queueFile: string | undefined;
  /** The resolved instructions file. */
  readonly instructions: string;
  readonly instructionsExist: boolean;
}

/** The driver's prompt, exactly as the Agent call takes it. */
export function driverPrompt(i: DriverCallInput): string {
  const task = i.task ?? "(see the session's context)";
  return [
    `You are the driver of task ${task}${i.queueFile ? ` of the queue ${i.queueFile}` : ""}. Your task session is P = ${i.sessionId}`,
    "(it holds the step — never call start() for it). First read your instructions whole:",
    `${i.instructions} — then \`status({session_id: "${i.sessionId}"})\` and follow its prompts to the end; after that`,
    "every `transition` reply IS the next prompt — never call `status` after it. Re-spawned on a running session:",
    "that status lists P's LINKED AGENTS of its current state — the engine marks each `current` (linked at this",
    "visit) or not; only a `current` one is this visit's agent. A current agent → start no new session or agent —",
    "SendMessage it first; gone → check the tree for the work its step leaves behind and, when the step's own",
    "instructions say how to verify it, follow them; else a fresh agent on the session it is linked to, then",
    "link_agent it. None current → the prompt from its first step, as for a new visit; its own steps still apply",
    "(any SendMessage to an earlier agent and its link_agent included) — but never ask an earlier visit's",
    "agent where it stands, nor take it as this visit's. At a `_spawn` state an agent the status lists as `live` counts",
    "as current: message it, spawn no second one. A harness `[handback-send-enforce]` prompt while P has not ended is",
    "answered with the WAITING line only, never a hand-back.",
    "The workflow tools may be deferred:",
    'load them first with ToolSearch query "+plugin_workflow_wf" (max_results 20). Reply with exactly one line at',
    "the end, as the instructions say.",
  ].join("\n");
}

/** The block `start` appends: the Agent call to copy, then the link. */
export function renderDriverCall(i: DriverCallInput): string {
  const prompt = driverPrompt(i)
    .split("\n")
    .map(l => `    ${l}`)
    .join("\n");
  const lines = [
    "---",
    `DRIVER — this workflow is driven by an agent, not by you. Spawn exactly this (Agent), then`,
    `\`link_agent({session_id: "${i.sessionId}", agent_id: <its id>, role: "driver"})\` and do not drive ${i.sessionId} yourself:`,
    `  model: ${i.driver.model}, effort: ${i.driver.effort}, run_in_background: true, subagent_type: ${JSON.stringify(i.driver.agent_type ?? DEFAULT_DRIVER_AGENT_TYPE)}, description: "drive ${i.task ?? i.sessionId}", prompt:`,
    prompt,
  ];
  if (!i.instructionsExist)
    lines.push(
      `WARNING: the driver's instructions ${i.instructions} do not exist — fix driver.prompt_ref first.`,
    );
  return lines.join("\n");
}

/** The Agent call's `subagent_type` when `dispatcher.agent_type` is not set: the plugin's agents/dispatcher.md. */
export const DEFAULT_DISPATCHER_AGENT_TYPE = "workflow:dispatcher";

/** The dispatcher call exposed by status. Root campaigns and older saved sessions store it in context. */
export const DISPATCHER_CALL_KEY = "dispatcher_call";
/** The linked dispatcher's id, used as the task start actor and to check relayed decisions on task sessions. */
export const DISPATCHER_AGENT_KEY = "dispatcher_agent";

/** The saved `dispatcher.after` for root campaigns and older sessions: main's last setup state. */
export const DISPATCHER_AFTER_KEY = "dispatcher_after";

/** Claude Code's nesting limit: main → dispatcher → task driver → worker → the worker's helper needs 4. */
export const SPAWN_DEPTH_ENV = "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH";
export const SPAWN_DEPTH_NEEDED = 4;

const OFF_VALUES = new Set(["", "0", "false", "off", "no"]);

/** Whether a `dispatcher:` block is in force: no `env` = always; else that variable holds anything but an off value. */
export function dispatcherOn(d: Dispatcher, env: NodeJS.ProcessEnv = process.env): boolean {
  if (d.env === undefined) return true;
  return !OFF_VALUES.has((env[d.env] ?? "").trim().toLowerCase());
}

export interface DispatcherCallInput {
  readonly dispatcher: Dispatcher;
  /** The dispatching session the agent takes over. */
  readonly sessionId: string;
  /** The resolved instructions file. */
  readonly instructions: string;
  readonly instructionsExist: boolean;
  /** What this process sees in `SPAWN_DEPTH_ENV`. */
  readonly spawnDepth: string | undefined;
}

/** The dispatcher's prompt, exactly as the Agent call takes it. */
export function dispatcherPrompt(i: DispatcherCallInput): string {
  const d = i.sessionId;
  return [
    `You are the dispatcher of the batch session D = ${d} (it holds the step — never call start() for it;`,
    `every task start() carries parent_session_id: "${d}" and actor: your linked agent id). First read your instructions whole:`,
    i.instructions,
    "First wait for main's post-link wake (`continue` or the explicit restart wake).",
    `Only after the wake, read your linked id with status({session_id: "${d}", key: "${DISPATCHER_AGENT_KEY}"}).`,
    `Then \`status({session_id: "${d}"})\` and drive its \`dispatch\` and \`collect\` states as`,
    "the instructions say; after that every `transition` reply IS the next prompt. Spawned on a running session",
    "(D is past its first dispatch): read the context keys `tasks`, `lessons_pending` and `landed_reports` —",
    "wake or re-spawn a task driver only when the main conversation's message says the run was restarted.",
    "The workflow tools may be deferred:",
    'load them first with ToolSearch query "+plugin_workflow_wf" (max_results 20).',
  ].join("\n");
}

/** The block `start` appends (and the reply that leaves `after` repeats): the Agent call to copy, the link, what comes back. */
export function renderDispatcherCall(i: DispatcherCallInput): string {
  const d = i.sessionId;
  const disp = i.dispatcher;
  const prompt = dispatcherPrompt(i)
    .split("\n")
    .map(l => `    ${l}`)
    .join("\n");
  const when = disp.after
    ? `once it has left \`${disp.after}\` (the states up to it are yours; the reply that leaves it repeats this block)`
    : "from here on";
  const lines = [
    "---",
    `DRIVER — the dispatcher${disp.env ? ` (opt-in ${disp.env} is set)` : ""}: ${when} this session is driven by an agent, not by you. Spawn exactly this (Agent), then`,
    `\`link_agent({session_id: "${d}", agent_id: <its id>, role: "driver"})\` and take no transition of ${d} while it drives:`,
    `  model: ${disp.model}, effort: ${disp.effort}, run_in_background: true, subagent_type: ${JSON.stringify(disp.agent_type ?? DEFAULT_DISPATCHER_AGENT_TYPE)}, description: "dispatch ${d}", prompt:`,
    prompt,
    "Once link_agent succeeds, send the new dispatcher `continue` (or its explicit restart wake). It waits for this message before reading its id.",
    "The dispatcher sends you no message. The ENGINE records every hand-back below when it arises (a stable id each, on this session's `handbacks`), and this conversation's plan pane delivers each ONCE as a prompt `Workflow hand-back <id> (recorded by the engine; no dispatcher relays it)`: acknowledged only after the host took it, so a record the pane or Claude Code died on comes again, and an acknowledged one never does. What each asks of you:",
    '- a `NEEDS-PARENT task=<ID> session=<P> … driver=<agent id>` line (a driver\'s question, a stale or held task, an unanswered question) → record the answer in the engine: `context_set({session_id: <its session=>, key: "parent_answer", value: "<route or decision>"})` (a route only from `status({session_id: <its session=>, key: "routes"})`). The owning conversation’s workflow module wakes the dispatcher. The engine holds the answer until the dispatcher has relayed it to the driver (`collect` cannot end meanwhile); the driver then reports to the dispatcher, which frees the slot;',
    `- \`LESSONS lands=<n> …\` + the lands' LANDED or CLOSED lines, copied, not judged (the engine holds the lands and records this every \`lessons_every\` lands, and at once for a stop) → treat each as ${d}'s \`collect\` prompt says for a landed task (\`status\` shows it);`,
    "- `HANDOVER session=… state=<s> …` → a state it does not drive (a pause, a failed pick, the cross-check, the report): yours; back at `dispatch` or `collect`, SendMessage it `continue`.",
    "- `OWED task=<ID> status=<done|failed> sha=<sha|none>: <text>` → a queue line carrying `on_end_tell_parent: <text>` (set by `queue_add` / `queue_edit`, durable in the queue file) has ended: do that step; once the pane delivered it the engine writes `owed_handed:` on that queue line, so a restart or a later dispatcher on the queue loses none and repeats none that was delivered (at least once: a crash between the prompt and the record delivers it again). Put a step you owe after a land on the line itself, never in a notes file or a background loop;",
    "- `DEAD-AFTER task=<ID> after=<dead ids>: <instruction>` → a waiting queue line whose `after:` names a line that failed or was dropped with no `split_into` can never be admitted: `queue_edit` its `after:` (drop it when the premise was already met, or retarget it to the requeued or split line). Once delivered the engine writes `dead_after_handed:` on that queue line;",
    "- `STARVED task=<ID> priority=<p> the pick cannot admit it: …` → an urgent or high line skipped for `touches:` overlap past the queue header's `starved_after:` minutes (default 60), or a pending line a running task holds or asks about that the pick cannot admit: end or answer the blocker it names (an `awaiting` one holds its touches until answered), `queue_edit` a `touches:`, or end the wait on it;",
    '- `CODEX-WAIT task=<ID> session=<P> notice=<token>: …` → a Codex limit wait with a reset more than an hour away. The task retries automatically. To retry immediately, call `context_set({session_id: P, key: "parent_answer", value: "retry"})` on the task session;',
    "- `REPORT task=<ID> session=<P> see=<file>` → a curator or research task ended with nothing to route and the dispatcher already freed its slot: read the file and tell the user; nothing to answer, never a `CLOSED` message to the dispatcher;",
    "- `AWAITING task=<ID> session=<P> question=…` → the task waits for its owner at a human wait (a `human:` state; its queue line is `awaiting` and holds no window slot, the dispatcher already freed it): ask the user the question (the dashboard's `Awaiting you` section shows it with its links), record the answer with `answer({session_id: P, route, text: <the user's words verbatim>})`; the engine runs or queues the pick and the next pick resumes the line before any pending one;",
    "Your duties in this mode, here because the engine cannot tell you later:",
    "- answer a stale line with wait or a driver respawn, never close;",
    "- a route you name is one of the line's `routes=` (the engine's TRANSITIONS of that state at that moment): never a route you remember, the state may lack it;",
    "- a `queue_add` / `queue_add_batch` / `queue_edit` / `queue_mark` that makes a line admissible while a slot is free: the engine runs or queues the pick and the owning conversation’s workflow module wakes the linked dispatcher with the pane closed or open. For a session this conversation drives, follow the reply's refill instructions. Use the reply's manual wake if automatic delivery is unavailable or unconfirmed;",
    "- a raised window (`queue_header` / `wf-queue --batch-size`, a lifted pause): the answer names this dispatcher session, its state and the call, `lines added` at `collect` or `retry` at `paused`; an edit of the queue file by hand is noticed by nobody;",
    "- if the plan pane asks you to wake an agentless dispatcher, take the named refill if needed, then follow this DRIVER block to spawn, link and wake it. If there is no dispatcher session for that queue, start one first.",
    "- a `CLOSED` line = the task session ended without landing (closed, released or stopped). A terminal `queue_mark:` fails or releases the running line that session still owns. A newer claim stays with its session. Under a workflow without a terminal mark, a line still owned by the ended session may need your mark. A follow-up `queue_add` is yours to decide;",
    '- a window change meant to end with a task: `queue_header` with `until: "<TASK-ID> done"`, so the engine restores it at that line\'s mark; never a raised window you must remember to lower;',
    "- a NEEDS-PARENT the engine repeats with `reason=unanswered <n>…` is a question no answer was recorded for over 10 minutes: record it (`parent_answer`) again. A driver that got your answer writes `parent_answer_ack` first thing: from then on the question is not repeated, and `status` / `sessions` show `answered, acked <time>` instead of `unanswered <age>`; a later STALE mark is the worker's silence, not a lost answer.",
    "- a task at `blocked` that waits for something that will resolve: record `parent_answer` `hold until_done: <queue id>` or `hold until_cmd: <command>` (run in the task's repo, exit 0 = met; optional `hold deadline=<N>m|h …`, default 1h, at most 4h); a hold with no condition is refused. The line keeps its slot; the engine checks the condition and hands you `NEEDS-PARENT … reason=hold condition met: <condition>` once (then answer with a route), or `reason=hold <age>, condition not met: <condition>; still hold?` past the deadline (hold again, or decide); a reminder is never silenced for good.",
    "A worker's, reviewer's or driver's line that reaches you instead (including RECORDED LAND): SendMessage it verbatim to the current dispatcher. A driver sends you its report if its linked dispatcher cannot receive it. After a restart or a Claude usage-limit wake, wake only the dispatcher. It wakes the task drivers.",
    "When the dispatcher's end-of-turn task-notification (`DISPATCHING session=… running=…`) arrives, ignore it.",
    "For a blocked task, choose from its `routes=`. Its `retry` route reclaims the line and returns the same session to its first step and normal preparation. `queue_mark` to running with `retry: true` updates a failed line and names a reusable blocked session when available. A `close` refused by an orphan child session is yours to `abort`.",
    `Depth: you → dispatcher → task driver → worker → the worker's helper is ${SPAWN_DEPTH_NEEDED} levels below you, one more than Claude Code allows by default: set ${SPAWN_DEPTH_ENV}=${SPAWN_DEPTH_NEEDED} (this engine process sees: ${i.spawnDepth?.trim() || "unset"}).`,
  ];
  if (!i.instructionsExist)
    lines.push(
      `WARNING: the dispatcher's instructions ${i.instructions} do not exist — fix dispatcher.prompt_ref first.`,
    );
  return lines.join("\n");
}
