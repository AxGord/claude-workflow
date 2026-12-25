// The silent-agent watch: what a linked agent's transcript says of it, and the lines the watchdog
// prints about one that gave no sign or whose last line never reached its driver. The engine picks the
// agents (`watchedAgents`), decides (`judgeAgent`) and keeps the record; nothing here holds state.
import fs from "node:fs";
import { formatSeconds } from "./stale.js";

/** A finished turn this old whose driver took no step on it is a lost line: a notification comes well within it. */
export const AGENT_LINE_GRACE_MS = 2 * 60 * 1000;

const LINE_MAX = 300;
/** How much of a transcript's end is read, growing until it holds a step of the agent's own. */
const TAIL_BYTES = [256 * 1024, 4 * 1024 * 1024, Number.POSITIVE_INFINITY];

/** What the end of an agent's transcript says. */
export interface AgentTurn {
  /** Its latest step of its own (ms): its reply or call, or a call's result. A message sent to it is none. */
  readonly stepAt?: number;
  /** Set while the transcript ends in a finished turn or a hand-back: when (ms), and the first line of it. */
  readonly ended?: { readonly at: number; readonly text: string };
}

interface Block {
  readonly type?: string;
  readonly name?: string;
  readonly text?: string;
  readonly input?: { readonly message?: unknown };
}

interface Row {
  readonly type?: string;
  readonly timestamp?: string;
  readonly rowSource?: string;
  readonly origin?: unknown;
  readonly isApiErrorMessage?: boolean;
  readonly message?: {
    readonly model?: string;
    readonly stop_reason?: string | null;
    readonly content?: string | readonly Block[];
  };
}

const firstLine = (text: string): string => {
  const line = text.split("\n").find(l => l.trim() !== "") ?? "";
  const one = line.replace(/\s+/g, " ").trim();
  return one.length > LINE_MAX ? `${one.slice(0, LINE_MAX - 1)}…` : one;
};

/** The turn the transcript rows `lines` (in file order) end in. */
export function foldTurn(lines: readonly string[]): AgentTurn {
  let stepAt: number | undefined;
  let said: { at: number; text: string } | undefined;
  let handed: { at: number; text: string } | undefined;
  let finished = false;
  for (const raw of lines) {
    let row: Row;
    try {
      row = JSON.parse(raw) as Row;
    } catch {
      continue;
    }
    if (row?.type !== "assistant" && row?.type !== "user") continue;
    const at = Date.parse(row.timestamp ?? "");
    if (Number.isNaN(at)) continue;
    const content = row.message?.content;
    const blocks = Array.isArray(content) ? (content as readonly Block[]) : [];
    if (row.type === "user") {
      if (blocks.some(b => b?.type === "tool_result")) stepAt = at;
      // a harness prompt (`[handback-send-enforce]`, a reminder) opens no new round
      else if (row.rowSource !== "harness" || row.origin) {
        finished = false;
        said = undefined;
        handed = undefined;
      }
      continue;
    }
    // an API error (a usage limit) is no step of the agent's and no answer of it
    if (row.isApiErrorMessage || row.message?.model === "<synthetic>") {
      finished = handed !== undefined;
      continue;
    }
    stepAt = at;
    const back = blocks.find(b => b?.type === "tool_use" && b.name === "SubagentHandback");
    if (back) {
      const message = back.input?.message;
      handed = { at, text: typeof message === "string" ? firstLine(message) : "" };
      finished = true;
    } else if (blocks.some(b => b?.type === "tool_use")) {
      finished = false;
    } else if (row.message?.stop_reason === "end_turn") {
      const text = firstLine(
        blocks.map(b => (b?.type === "text" ? (b.text ?? "") : "")).join("\n"),
      );
      if (text !== "") said = { at, text };
      finished = true;
    } else if (handed === undefined) {
      finished = false;
    }
  }
  const ended = finished ? (handed ?? said) : undefined;
  return { ...(stepAt !== undefined ? { stepAt } : {}), ...(ended ? { ended } : {}) };
}

/** The rows of the last `span` bytes of `file`, and whether they are all of it. */
function tailRows(file: string, size: number, span: number): { rows: string[]; whole: boolean } {
  const from = Math.max(0, size - span);
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - from);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    const rows = buf.toString("utf8", 0, got).split("\n");
    // the first row of a partial read may be cut
    if (from > 0) rows.shift();
    return { rows, whole: from === 0 };
  } finally {
    fs.closeSync(fd);
  }
}

/** Transcripts already read, by path: one that has not changed is not read again. */
export type TurnCache = Map<string, { size: number; mtimeMs: number; turn: AgentTurn }>;

/** `foldTurn` of the end of transcript `file`; undefined when it cannot be read. */
export function readAgentTurn(file: string, cache: TurnCache): AgentTurn | undefined {
  try {
    const { size, mtimeMs } = fs.statSync(file);
    const seen = cache.get(file);
    if (seen && seen.size === size && seen.mtimeMs === mtimeMs) return seen.turn;
    let turn: AgentTurn = {};
    for (const span of TAIL_BYTES) {
      const tail = tailRows(file, size, span);
      turn = foldTurn(tail.rows);
      if (tail.whole || turn.stepAt !== undefined) break;
    }
    cache.set(file, { size, mtimeMs, turn });
    return turn;
  } catch {
    return undefined;
  }
}

/** What the watch says of one agent: ping its driver, hand the driver its lost line, or tell the parent. */
export type WatchKind = "ping" | "line" | "stalled";

export interface WatchNotice {
  readonly kind: WatchKind;
  readonly task: string;
  readonly session: string;
  /** The task session's driver: an agent id, else `none` / `main`. */
  readonly driver: string;
  readonly agent: string;
  readonly role: string;
  /** The same for one episode, however often it is printed. */
  readonly key: string;
  /** The line a parent's `status` shows. */
  readonly line: string;
  /** What the driver is sent. */
  readonly message: string;
}

export interface NoticeInput {
  readonly kind: WatchKind;
  readonly task: string;
  readonly session: string;
  readonly driver: string;
  readonly agent: string;
  readonly role: string;
  readonly state: string;
  /** The ping's time, or the time the agent's turn ended (ISO). */
  readonly at: string;
  /** The sign of life the episode began at (ms). */
  readonly sign: number;
  readonly now: number;
  /** The agent's last line, for `line`. */
  readonly text?: string;
}

export function watchNotice(i: NoticeInput): WatchNotice {
  const { kind, task, session, driver, agent, role, state, at } = i;
  const who = `task=${task} session=${session} driver=${driver} agent=${agent} role=${role}`;
  const silent = formatSeconds(Math.max(0, Math.floor((i.now - i.sign) / 1000)));
  const yours = `your agent ${agent} (${role}) of ${session}`;
  const base = { kind, task, session, driver, agent, role };
  if (kind === "line") {
    const message = `Watchdog (${task}): ${yours} ended its turn at ${at} and you took no step on it. Its last line, quoted: "${i.text ?? ""}". Take the state's step on it as that agent's answer. Already acted on it: do nothing. Its notification, if it still comes, is the same answer.`;
    return {
      ...base,
      key: `${session}|line|${agent}|${at}`,
      line: `AGENT-LINE ${who} ended=${at}: its turn ended and the driver took no step on it. SendMessage driver ${driver} ONCE for this ended= value: ${message}`,
      message,
    };
  }
  const message = `Watchdog ping (${task}): ${yours} has given no sign (no step of its own, no new file) for ${silent}. SendMessage it once: "Driver ping: no step and no new file of yours for ${silent}. If your session has ended, repeat your one line; otherwise carry on." A SendMessage that fails with an error means it is gone. Then wait as before.`;
  if (kind === "ping")
    return {
      ...base,
      key: `${session}|ping|${agent}|${at}`,
      line: `AGENT-PING ${who} ping=${at}: no sign for ${silent}. SendMessage driver ${driver} ONCE for this ping= value: ${message}`,
      message,
    };
  return {
    ...base,
    key: `${session}|stalled|${agent}|${i.sign}`,
    line: `NEEDS-PARENT task=${task} session=${session} reason=agent-stalled agent=${agent} role=${role}: no step and no new file for ${silent}, pinged ${at} with no sign since, state=${state} see=state collect`,
    message,
  };
}
