// A dispatcher's plain text stays in its transcript, so a turn that answers a question of the main
// conversation that way is refused at its stop. A turn that sends it, or that nothing asked, passes.
import fs from "node:fs";
import readline from "node:readline";

export const DISPATCHER_AGENT_TYPE = "workflow:dispatcher";

/** The turn-end lines the dispatcher's instructions have it write as plain text. */
const PROTOCOL_LINE = /^\W*(?:DISPATCHING|WAITING FOR LINK) session=/;
/** A project's own dispatcher type is known by its turn-end line. */
const DISPATCHING = /^DISPATCHING session=/m;
const ASKS =
  /\?(?=[\s)\]'*_]|$)|\bquestion\s*:|\btell me\b|\breport back\b|\breply (?:in|with|to me)\b/i;
/** Words main quotes from someone else ask the dispatcher nothing. */
const QUOTED = /«[^»]*»|“[^”]*”|"[^"\n]*"|`[^`\n]*`/g;
/** Only a line holding one of these can change the answer: a dispatcher transcript grows to hundreds of MB. */
const MARKS = ['"coordinator"', '"SendMessage"', '"SubagentHandback"', '"end_turn"'];

interface Block {
  readonly type?: string;
  readonly text?: string;
  readonly id?: string;
  readonly name?: string;
  readonly input?: { readonly to?: unknown };
  readonly tool_use_id?: string;
  readonly is_error?: boolean;
  readonly content?: unknown;
}

interface Row {
  readonly type?: string;
  readonly origin?: { readonly kind?: unknown; readonly plugin?: unknown };
  readonly message?: {
    readonly content?: string | readonly Block[];
    readonly stop_reason?: unknown;
  };
  readonly attachment?: {
    readonly type?: unknown;
    readonly origin?: Row["origin"];
    readonly prompt?: unknown;
  };
}

interface TurnState {
  asked: boolean;
  ended: boolean;
  /** SendMessage calls to main with no result yet. */
  readonly sends: Set<string>;
}

function blocksOf(row: Row): readonly Block[] {
  const content = row.message?.content;
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? (content as readonly Block[]) : [];
}

const textOf = (blocks: readonly Block[]): string =>
  blocks.map(b => (b?.type === "text" ? (b.text ?? "") : "")).join("\n");

const failed = ({ is_error, content }: Block): boolean => {
  const text = Array.isArray(content) ? textOf(content as readonly Block[]) : String(content);
  return is_error === true || /"success":\s*false/.test(text);
};

function received(state: TurnState, row: Row): void {
  const blocks = blocksOf(row);
  const results = blocks.filter(b => b?.type === "tool_result");
  for (const result of results) {
    if (state.sends.delete(result.tool_use_id ?? "") && !failed(result)) state.asked = false;
  }
  if (results.length) return;
  // The first message after an ended turn opens the next one: what that turn left is past refusing.
  if (state.ended) state.asked = state.ended = false;
  heard(state, row.origin, textOf(blocks));
}

/** A message that reached the agent: only main's can leave a question open. */
function heard(state: TurnState, origin: Row["origin"], text: string): void {
  // Main is the coordinator; the workflow module's wakes carry its plugin name, drivers are peers.
  if (origin?.kind !== "coordinator" || origin.plugin) return;
  if (ASKS.test(text.replace(QUOTED, ""))) state.asked = true;
}

function said(state: TurnState, row: Row): void {
  const blocks = blocksOf(row);
  const calls = blocks.filter(b => b?.type === "tool_use");
  for (const call of calls) {
    if (call.name === "SubagentHandback") state.asked = false;
    if (call.name === "SendMessage" && call.input?.to === "main" && call.id)
      state.sends.add(call.id);
  }
  if (!calls.length && row.message?.stop_reason === "end_turn" && textOf(blocks).trim())
    state.ended = true;
}

async function unanswered(transcript: string): Promise<boolean> {
  const state: TurnState = { asked: false, ended: false, sends: new Set() };
  const input = fs.createReadStream(transcript);
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const wanted = state.ended || state.sends.size > 0 || MARKS.some(m => line.includes(m));
      if (!wanted) continue;
      let row: Row;
      try {
        row = JSON.parse(line) as Row;
      } catch {
        // A transcript can have an incomplete line while Claude Code is still writing it.
        continue;
      }
      if (row?.type === "user") received(state, row);
      else if (row?.type === "assistant") said(state, row);
      // A message that arrives mid-turn is an attachment, and opens no turn of its own.
      else if (row?.attachment?.type === "queued_command")
        heard(state, row.attachment.origin, String(row.attachment.prompt));
    }
  } finally {
    lines.close();
    input.destroy();
  }
  return state.asked;
}

/** The refusal of a dispatcher's stop, or undefined when the stop passes. */
export async function replyRefusal(
  agentType: unknown,
  lastMessage: unknown,
  transcript: string,
): Promise<string | undefined> {
  if (typeof lastMessage !== "string") return undefined;
  if (agentType !== DISPATCHER_AGENT_TYPE && !DISPATCHING.test(lastMessage)) return undefined;
  const prose = lastMessage.split("\n").some(l => l.trim() !== "" && !PROTOCOL_LINE.test(l));
  if (!prose || !(await unanswered(transcript))) return undefined;
  return (
    "Main asked you something and your plain text never reaches it. Send the answer now with " +
    'SendMessage({to: "main", message}), not SubagentHandback (it ends your run), then end the turn with ' +
    "your DISPATCHING line alone. If your text answers nothing main asked, end with that line alone."
  );
}
