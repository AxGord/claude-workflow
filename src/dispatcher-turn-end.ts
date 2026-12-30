// A dispatcher agent's turn that ends with work of its session undone (a parent answer not relayed, an admitted line
// with no task session or driver) leaves the queue waiting on a wake nobody owes, so its stop names the missing calls.
import { DISPATCHER_AGENT_TYPE } from "./dispatcher-reply.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import type { ModuleDispatchPlan } from "./module-dispatch.js";
import { Storage } from "./storage.js";
import { dispatcherHandoffOf } from "./takeover.js";
import { stateDir, workflowLoader } from "./workflow-dirs.js";

const DISPATCHING = /^DISPATCHING session=/m;
/** Before its post-link wake a dispatcher makes no workflow call. */
const WAITING = /^\W*WAITING FOR LINK session=/;

function missingCalls(plan: ModuleDispatchPlan): string[] {
  const out = plan.relay.map(
    r =>
      `- task ${r.task}: SendMessage({to: "${r.driver || "<its driver>"}", message: "MAIN DECISION (quoted, the main conversation's own word): task=${r.task}: <the parent_answer of session ${r.session}>"}), then context_set({session_id: "${r.session}", key: "parent_answer", value: ""}).`,
  );
  if (plan.state !== "dispatch") return out;
  if (plan.start.length > 0)
    out.push(
      `- admitted lines not started: ${plan.start.map(s => s.task).join(", ")}: start each, spawn and link its driver, then transition "dispatched".`,
    );
  for (const t of plan.spawn)
    out.push(
      `- task ${t.task} has no driver: spawn it from status({session_id: "${t.session}", key: "driver_call"}) and link_agent it.`,
    );
  return out;
}

/** The refusal of a linked dispatcher's stop, or undefined when the stop passes. */
export function unfinishedRefusal(
  agentType: unknown,
  agentId: unknown,
  lastMessage: unknown,
): string | undefined {
  if (typeof agentId !== "string" || typeof lastMessage !== "string") return;
  if (WAITING.test(lastMessage)) return;
  if (agentType !== DISPATCHER_AGENT_TYPE && !DISPATCHING.test(lastMessage)) return;
  const storage = new Storage(stateDir(), { eventLog: false });
  const session = storage
    .readAll()
    .find(
      s => s.stack.length > 0 && !s.suspended_at && dispatcherHandoffOf(s)?.agent_id === agentId,
    );
  if (!session) return;
  const engine = new Engine(storage, workflowLoader(), new Executor());
  const missing = missingCalls(engine.moduleDispatchPlan(session.session_id));
  if (missing.length === 0) return;
  return [
    `Your turn cannot end: session ${session.session_id} still waits on you. Read status({session_id: "${session.session_id}"}) (no key), then:`,
    ...missing,
  ].join("\n");
}
