// SessionEnd hook: SUSPEND this Claude Code instance's active workflow sessions and their active descendants —
// stack, context and children stay, no ledger line (the session has not ended): `claude --resume` (or another
// process) continues them with the `resume` tool. Each is stamped with the id of the conversation that is ending,
// which the SessionStart hook of a resume lists by. The server abandons a session left suspended past its TTL. Then
// cap retained terminal sessions so the state dir never grows unbounded. Modifies the JSON files directly — does
// NOT depend on the MCP server being alive.
import fs from "node:fs";
import path from "node:path";
import {
  claudeCodePid,
  conversationIdsFile,
  isStageProcess,
  logPickupDrop,
  parsePayload,
  readFirstLine,
  runsConversation,
  stateDir,
  warn,
} from "./hook-lib.mjs";

// A stage process owns no session to suspend; the one it worked on goes on in the process that started it.
if (isStageProcess()) process.exit(0);

// Mirror of KEEP_TERMINAL_SESSIONS in src/types.ts
const KEEP_TERMINAL = 3;

const STATE_DIR = stateDir();
// The Claude Code process the markers and sessions are keyed by (the owner the MCP server records).
const PPID = await claudeCodePid();

function rm(f) {
  try {
    fs.rmSync(f, { force: true });
  } catch {
    /* gone or not ours */
  }
}

/** The session files of the state dir in name order, each with its parsed JSON (unreadable ones left out). */
function sessionFiles() {
  let names;
  try {
    names = fs.readdirSync(STATE_DIR).filter(n => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const f = path.join(STATE_DIR, name);
    try {
      const s = JSON.parse(fs.readFileSync(f, "utf8"));
      if (s !== null && typeof s === "object" && !Array.isArray(s)) out.push({ f, s });
    } catch {
      /* not a session file */
    }
  }
  return out;
}

/** Write a session atomically (a temp file unique to this hook instance, then a rename). */
function writeSession(f, s) {
  const tmp = `${f}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
    fs.renameSync(tmp, f);
  } catch {
    rm(tmp);
  }
}

const active = s => Array.isArray(s.stack) && s.stack.length > 0 && s.suspended_at == null;

async function main() {
  const input = parsePayload(await readFirstLine(1000));
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, ".000Z");

  const sid = input?.session_id;
  const conversation = typeof sid === "string" ? sid : sid == null || sid === false ? "" : String(sid);
  // Another conversation than this process runs is ending (a nested Claude Code taken for it): nothing here is its.
  if (conversation !== "" && !runsConversation(STATE_DIR, PPID, conversation)) {
    warn(`workflow-cleanup: conversation ${conversation} is not the one process ${PPID} runs — nothing suspended`);
    return;
  }

  // This instance's markers (hooks/workflow-start.mjs) die with it.
  rm(path.join(STATE_DIR, `context-epoch-${PPID}`));
  rm(path.join(STATE_DIR, `claude-session-${PPID}`));
  rm(conversationIdsFile(STATE_DIR, PPID));
  let names = [];
  try {
    names = fs.readdirSync(STATE_DIR);
  } catch {
    /* no state dir */
  }
  for (const n of names) {
    if (!n.startsWith("pickup-wake-") || !n.endsWith(`-${PPID}`)) continue;
    rm(path.join(STATE_DIR, n));
    logPickupDrop(STATE_DIR, n, "its Claude Code session ended");
  }

  const suspend = ({ f, s }) => {
    s.history = [...(Array.isArray(s.history) ? s.history : []), { frame: s.active_frame ?? null, event: "suspend", at: now }];
    s.suspended_at = now;
    if (conversation !== "") s.claude_session_id = conversation;
    s.updated_at = now;
    writeSession(f, s);
  };

  const suspended = [];
  for (const e of sessionFiles()) {
    if (!active(e.s) || e.s.context?.claude_code_pid !== PPID) continue;
    suspend(e);
    suspended.push(e.s.session_id);
  }

  // Cascade: active children of suspended sessions (whatever process owns them)
  const cascade = parent => {
    for (const e of sessionFiles()) {
      if (e.s.parent_session_id !== parent || !active(e.s)) continue;
      suspend(e);
      cascade(e.s.session_id);
    }
  };
  for (const s of suspended) cascade(s);

  // Cap retained terminal sessions: keep the KEEP_TERMINAL with the newest .updated_at, delete older ones. Full
  // parity with Storage.pruneTerminal in src/storage.ts: order by the JSON .updated_at (a rewrite bumps the mtime),
  // then by .session_id (a cascade abandon stamps every child with one .updated_at); no plan guard — a terminal
  // (empty-stack) session can never be plan-referenced.
  const terminal = [];
  for (const { f, s } of sessionFiles()) {
    // `stack` an empty array: a file without a stack array is a placeholder, not a terminal session.
    if (!Array.isArray(s.stack) || s.stack.length !== 0) continue;
    // A session whose `detach:` job has not ended stays: its result has nowhere else to go.
    if (Object.values(s.detached_jobs ?? {}).some(job => job?.ended_at === undefined)) continue;
    // A terminal child of a parent that is not terminal (running or absent) stays: the parent's ledger spend sums
    // its children's agents when it ends.
    const parent = s.parent_session_id;
    if (parent != null && parent !== false && parent !== "") {
      const pf = path.join(STATE_DIR, `${String(parent).replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
      let ps;
      try {
        ps = JSON.parse(fs.readFileSync(pf, "utf8"));
      } catch {
        continue;
      }
      if (!Array.isArray(ps?.stack) || ps.stack.length !== 0) continue;
    }
    terminal.push({ f, key: `${s.updated_at ?? ""}\t${s.session_id ?? ""}` });
  }
  if (terminal.length > KEEP_TERMINAL) {
    // byte order, newest first; a tie goes by path, the last resort of `sort -r`
    terminal.sort(
      (a, b) => Buffer.compare(Buffer.from(b.key), Buffer.from(a.key)) || Buffer.compare(Buffer.from(b.f), Buffer.from(a.f)),
    );
    for (const { f } of terminal.slice(KEEP_TERMINAL)) rm(f);
  }
}

await main();
