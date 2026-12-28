// PreToolUse(SendMessage): a task driver's message to the agent that spawned it resumes that agent, and Claude
// Code counts a resumed agent's depth from the one that woke it, so the dispatcher's next driver gets no Agent
// tool. A report goes by SubagentHandback. Only a WAITING line passes to the spawner; any other recipient (a
// replacement dispatcher, a worker, `main`) passes, and so does a call whose spawner cannot be read.
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_DRIVER_AGENT_TYPE } from "./driver.js";

export interface DriverReportPayload {
  readonly tool_name?: unknown;
  readonly agent_id?: unknown;
  readonly agent_type?: unknown;
  readonly session_id?: unknown;
  readonly transcript_path?: unknown;
  readonly tool_input?: { readonly to?: unknown; readonly message?: unknown };
}

export interface DriverReportDecision {
  readonly permissionDecision: "deny";
  readonly permissionDecisionReason: string;
}

export const DRIVER_REPORT_REFUSAL =
  "Do not SendMessage the agent that spawned you: it resumes your dispatcher one level deeper, and the next " +
  "driver it spawns has no Agent tool. A report line (LANDED, RECORDED LAND, CLOSED, NEEDS-PARENT, AWAITING, " +
  "REPORT, REBOUND) goes by ONE SubagentHandback. Anything else (a progress line, a ping answer) is not sent: " +
  "end your turn with your WAITING line in plain text.";

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The agent that spawned the calling one: `parentAgentId` of the harness's record of it, undefined when unreadable. */
function spawnerOf(payload: DriverReportPayload): string | undefined {
  const agentId = str(payload.agent_id);
  const sessionId = str(payload.session_id);
  const transcript = str(payload.transcript_path);
  if (!agentId || !sessionId || !transcript) return undefined;
  const meta = path.join(
    path.dirname(transcript),
    sessionId,
    "subagents",
    `agent-${agentId}.meta.json`,
  );
  try {
    const parsed = JSON.parse(fs.readFileSync(meta, "utf8")) as { parentAgentId?: unknown };
    return str(parsed.parentAgentId);
  } catch {
    return undefined;
  }
}

/** Undefined = the call passes. */
export function decideDriverReport(payload: DriverReportPayload): DriverReportDecision | undefined {
  if (payload.tool_name !== "SendMessage" || payload.agent_type !== DEFAULT_DRIVER_AGENT_TYPE)
    return undefined;
  const to = str(payload.tool_input?.to);
  const message = payload.tool_input?.message;
  // a structured message is the harness's own protocol, never a report
  if (!to || typeof message !== "string" || /^\s*WAITING\b/.test(message)) return undefined;
  if (to !== spawnerOf(payload)) return undefined;
  return { permissionDecision: "deny", permissionDecisionReason: DRIVER_REPORT_REFUSAL };
}
