// SessionStart hook: detect context (new session / plan resume / context clear) and instruct the agent
// accordingly.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ROOT,
  claudeCodePid,
  conversationIdsFile,
  isFile,
  isStageProcess,
  logPickupDrop,
  parsePayload,
  readFirstLine,
  stateDir,
} from "./hook-lib.mjs";

// A stage's brief is all it gets: told to call start(), it would open a session under the outer process.
if (isStageProcess()) process.exit(0);

const env = process.env;
const STATE_DIR = stateDir();
const PLUGIN_ROOT = env.CLAUDE_PLUGIN_ROOT || ROOT;
// The skills dir as src/skills.ts `skillsDir` resolves it.
const SKILLS_DST = env.CLAUDE_SKILLS_DIR
  ? path.resolve(env.CLAUDE_SKILLS_DIR)
  : path.join(env.HOME || os.homedir(), ".claude", "skills");
const SKILLS_CLI = path.join(PLUGIN_ROOT, "build", "skills-cli.js");
const SESSION_CLI = path.join(PLUGIN_ROOT, "build", "session-cli.js");
const PLANS_DIR = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude"), "plans");
// The Claude Code process the markers and sessions are keyed by (the owner the MCP server records).
const PPID = await claudeCodePid();
// Session IDs are 8 hex chars; the {7,} length filter skips shorter incidental hex words.
const SID_RE = /[a-f0-9]{7,}/;
const ZED_SUFFIX = env.ZED_ENVIRONMENT ? " Then load skill ide-zed (Skill tool)." : "";

const say = text => process.stdout.write(text + "\n");
const read = f => {
  try {
    return fs.readFileSync(f, "utf8");
  } catch {
    return undefined;
  }
};
const readJson = f => {
  try {
    const v = JSON.parse(fs.readFileSync(f, "utf8"));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
};
const list = dir => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};
/** A JSON value as `jq -r '.x // empty'` prints it: null and false print nothing. */
const text = v => (v == null || v === false ? "" : typeof v === "string" ? v : JSON.stringify(v));
const stripNl = s => s.replace(/\n+$/, "");

/** The engine's session CLI (src/session-cli.ts) — writes under the engine's own file locks. */
const sessionCliAvailable = () => isFile(SESSION_CLI);
function sessionCli(...args) {
  if (!sessionCliAvailable()) return { ok: false, out: "" };
  const r = spawnSync(process.execPath, [SESSION_CLI, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: !r.error && r.status === 0, out: stripNl(r.stdout ?? "") };
}

/** Apply `edit` to a session JSON in place (atomic: a temp file unique to this hook instance, then a rename). */
function editSession(f, edit) {
  const s = readJson(f);
  if (!s) return;
  const tmp = `${f}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(edit(s), null, 2) + "\n");
    fs.renameSync(tmp, f);
  } catch {
    fs.rmSync(tmp, { force: true });
  }
}

const sessionFile = sid => path.join(STATE_DIR, `${sid}.json`);
const stackOf = s => (Array.isArray(s?.stack) ? s.stack : []);

/** <sid> is a live planning session: its file exists, the top frame is "planning", it is not abandoned. */
function validPlanningSession(sid) {
  const s = readJson(sessionFile(sid));
  const stack = stackOf(s);
  return !!s && s.outcome !== "abandoned" && stack.length > 0 && stack[stack.length - 1]?.workflow === "planning";
}

const bumpEpoch = s => ({ ...s, skill_epoch: (s.skill_epoch || 0) + 1 });

function bumpSkillEpochById(sid) {
  if (isFile(sessionFile(sid))) editSession(sessionFile(sid), bumpEpoch);
}

/** Increment skill_epoch in this Claude Code process's active sessions. */
function bumpSkillEpochByPid() {
  for (const name of list(STATE_DIR)) {
    if (!name.endsWith(".json")) continue;
    const f = path.join(STATE_DIR, name);
    if (text(readJson(f)?.context?.claude_code_pid) !== String(PPID)) continue;
    editSession(f, s => (stackOf(s).length > 0 ? bumpEpoch(s) : s));
  }
}

/** The session id named in a plan's `## Workflow` section: a `Session` line among the 5 after the heading. */
function planSessionId(plan) {
  const lines = (read(plan) ?? "").split("\n");
  const near = new Set();
  lines.forEach((l, i) => {
    if (/^## Workflow/.test(l)) for (let j = i; j <= i + 5 && j < lines.length; j++) near.add(j);
  });
  for (const j of [...near].sort((a, b) => a - b)) {
    if (!lines[j].includes("Session")) continue;
    const m = SID_RE.exec(lines[j]);
    if (m) return m[0];
  }
  return undefined;
}

/** A live planning session of this project from the plan files, newest plan first; its context.cwd is `cwd`. */
function findPlanSession(cwd) {
  const plans = list(PLANS_DIR)
    .filter(n => n.endsWith(".md"))
    .map(n => path.join(PLANS_DIR, n))
    .map(f => {
      try {
        const st = fs.statSync(f);
        return st.isFile() ? { f, t: st.mtimeMs } : undefined;
      } catch {
        return undefined;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.t - a.t);
  for (const { f } of plans) {
    const sid = planSessionId(f);
    if (!sid || !validPlanningSession(sid)) continue;
    if (text(readJson(sessionFile(sid))?.context?.cwd) !== cwd) continue;
    return sid;
  }
  return undefined;
}

/** A skills dir that is a symlink, or lies under one, is a store the user keeps elsewhere (`linkedStore`). */
function skillsLinked() {
  try {
    if (fs.lstatSync(SKILLS_DST).isSymbolicLink()) return true;
    if (!fs.statSync(SKILLS_DST).isDirectory()) return false;
    return fs.realpathSync(SKILLS_DST) !== path.resolve(SKILLS_DST);
  } catch {
    return false;
  }
}

/**
 * Migrate: the engine's YAML authoring skill was once installed as `workflow-authoring`, a name Claude Code's own
 * bundled skill uses — a personal skill of that name replaces it. Move an earlier install's copy out of the skills
 * dir (into $STATE_DIR/skill-backups, never deleted: a live copy may have been enriched) so the native one is
 * visible again. Only the engine's copy moves: it is recognised by the description an engine release shipped, and
 * only when the directory holds nothing but its SKILL.md (a Finder .DS_Store aside); a user's own skill of that
 * name stays. Nothing moves in a linked store, nor a copy that is itself a link.
 */
function migrateOldAuthoringCopy(linked) {
  const old = path.join(SKILLS_DST, "workflow-authoring");
  if (linked) return;
  try {
    if (fs.lstatSync(old).isSymbolicLink()) return;
  } catch {
    return;
  }
  const skill = path.join(old, "SKILL.md");
  if (!isFile(skill)) return;
  if (list(old).filter(n => n !== ".DS_Store").length !== 1) return;
  const head = (read(skill) ?? "").split("\n").slice(0, 6);
  const shipped =
    /^description: Reference for (authoring workflow YAML|creating workflows with exec\/fetch action states)/;
  if (!head.some(l => shipped.test(l))) return;
  const backups = path.join(STATE_DIR, "skill-backups");
  const backup = path.join(backups, `workflow-authoring.${Math.floor(Date.now() / 1000)}.${process.pid}`);
  try {
    fs.mkdirSync(backups, { recursive: true });
    try {
      fs.renameSync(old, backup);
    } catch (err) {
      if (err.code !== "EXDEV") throw err;
      fs.cpSync(old, backup, { recursive: true });
      fs.rmSync(old, { recursive: true, force: true });
    }
  } catch {
    /* left in place */
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** Everything up to the reply; returns the lines to print. */
async function main() {
  // --- 0. The bundled skills are the plugin's own: .claude-plugin/plugin.json lists templates/skills and
  // templates/skills-stack, each SKILL.md hidden from the skill list and loaded by name (src/skills.ts). Nothing is
  // copied into ~/.claude/skills. An earlier release did copy the default set there and recorded each copy in
  // $STATE_DIR/skills/manifest.json: while that manifest exists, `wf-skills migrate` removes the recorded copies
  // that are still unedited (a same-named skill there loads instead of the plugin's), keeps the edited ones, and
  // deletes nothing in a skills dir that is or lies under a symlink. Its note is printed once, at the end.
  const linked = skillsLinked();
  migrateOldAuthoringCopy(linked);
  let skillsNote = "";
  if (isFile(path.join(STATE_DIR, "skills", "manifest.json")) && isFile(SKILLS_CLI)) {
    const r = spawnSync(process.execPath, [SKILLS_CLI, "migrate", "--quiet"], {
      env: { ...env, STATE_DIR },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    skillsNote = stripNl(r.stdout ?? "");
  }

  // A stable path to the command for an agent (the skill texts name it): $STATE_DIR/skills/wf-skills.
  const cliLink = path.join(STATE_DIR, "skills", "wf-skills");
  const cliTarget = path.join(PLUGIN_ROOT, "scripts", "wf-skills");
  let current;
  try {
    current = fs.readlinkSync(cliLink);
  } catch {
    current = undefined;
  }
  if (current !== cliTarget) {
    try {
      fs.mkdirSync(path.dirname(cliLink), { recursive: true });
      fs.rmSync(cliLink, { force: true });
      fs.symlinkSync(cliTarget, cliLink);
    } catch {
      /* a host that refuses symlinks keeps no link */
    }
  }

  const reply = await contextReply();
  return skillsNote ? [...reply, skillsNote] : reply;
}

async function contextReply() {
  // Every SessionStart is a fresh context, and the server outlives all but `startup` (clear, compact and an
  // in-REPL resume/fork keep the process): a new marker value makes it forget which digest_on_repeat prompts it
  // already delivered (src/tools.ts). At startup it only clears an empty set.
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(path.join(STATE_DIR, `context-epoch-${PPID}`), `${Math.floor(Date.now() / 1000)}.${process.pid}\n`);
  } catch {
    /* no state dir */
  }

  // A crashed Claude Code never runs SessionEnd, so its markers stay behind: drop every marker whose pid is no
  // longer alive (never this instance's own).
  for (const name of list(STATE_DIR)) {
    if (!/^(context-epoch|claude-session|claude-ids|pickup-wake)-/.test(name)) continue;
    const pid = name.slice(name.lastIndexOf("-") + 1);
    if (pid === String(PPID) || !/^[0-9]+$/.test(pid)) continue;
    if (alive(Number(pid))) continue;
    try {
      fs.rmSync(path.join(STATE_DIR, name), { force: true });
      if (/^pickup-wake-.*-\d+$/.test(name))
        logPickupDrop(STATE_DIR, name, "the Claude Code process that posted it is gone");
    } catch {
      /* not ours to remove */
    }
  }

  // A turn-state file (hooks/workflow-turn.mjs) must outlive its process, so it goes by age: the 30 days a
  // conversation handover lasts (older than 30 whole days).
  for (const name of list(STATE_DIR)) {
    if (!name.startsWith("turn-state-")) continue;
    const f = path.join(STATE_DIR, name);
    try {
      if (Date.now() - fs.statSync(f).mtimeMs >= 31 * 86400_000) fs.rmSync(f, { force: true });
    } catch {
      /* gone */
    }
  }

  const input = parsePayload(await readFirstLine(1000)) ?? {};
  const source = text(input.source);
  const conversation = text(input.session_id);
  const transcript = text(input.transcript_path);
  // A resumed transcript can still carry the original UUID in its filename.
  const name = transcript.split(/[\\/]/).pop() ?? "";
  const transcriptId = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.jsonl$/.test(name)
    ? name.slice(0, -".jsonl".length)
    : "";
  // What SessionEnd knows this process by, written before a handover that may fail or be cut off.
  if (conversation) {
    try {
      fs.writeFileSync(conversationIdsFile(STATE_DIR, PPID), [conversation, transcriptId].filter(Boolean).join("\n") + "\n");
    } catch {
      /* no state dir */
    }
  }
  // Keep the previous marker until a changed conversation has been handed over.
  const marker = path.join(STATE_DIR, `claude-session-${PPID}`);
  const previous = stripNl(read(marker) ?? "");
  if (conversation && previous && conversation !== previous) {
    const r = sessionCliAvailable()
      ? spawnSync(process.execPath, [SESSION_CLI, "restamp", STATE_DIR, previous, conversation, String(PPID)], {
          stdio: ["ignore", "inherit", "inherit"],
        })
      : undefined;
    if (!r || r.error || r.status !== 0) return ["WORKFLOW HANDOVER FAILED — resume this conversation again to retry."];
  }
  // The server stamps this process's current conversation on new sessions.
  if (conversation) {
    try {
      fs.writeFileSync(marker, conversation + "\n");
    } catch {
      /* no state dir */
    }
  }
  // Physical path so a symlinked cwd (e.g. /tmp → /private/tmp) compares equal to the engine's
  // getcwd()-resolved context.cwd.
  let hookCwd;
  try {
    hookCwd = fs.realpathSync(text(input.cwd) || process.cwd());
  } catch {
    hookCwd = process.cwd();
  }

  // --- 1. clear/compact → same process, context lost ---
  if (source === "clear" || source === "compact") {
    // The transcript is only used to recover the planning session hex; validity is checked against the state
    // file, not the transcript.
    const t = transcript ? read(transcript) : undefined;
    if (t?.includes("ExitPlanMode")) {
      const calls = t.match(/transition\(\\"[a-f0-9]+\\"/g);
      const sid = calls ? SID_RE.exec(calls[calls.length - 1])?.[0] : undefined;
      if (sid && validPlanningSession(sid)) {
        bumpSkillEpochById(sid);
        return [`PLAN RESUME (same process): call transition("${sid}", "planned") to resume planning session.${ZED_SUFFIX}`];
      }
    }
    bumpSkillEpochByPid();
    // The hook's output is part of the new context: name the sessions this process is in, so a compacted
    // orchestrator knows where it is.
    const act = sessionCli("active", STATE_DIR, String(PPID)).out;
    const out = [`Context was cleared. Call status() to check for active session and restore context.${ZED_SUFFIX}`];
    return act ? [...out, act] : out;
  }

  // --- 2. startup/resume → new process ---
  // A resumed conversation picks up its own sessions — suspended by the previous process's SessionEnd
  // (hooks/workflow-cleanup.mjs) or left by a crash — with their sub-trees. A resumed transcript can still carry
  // the original UUID in its filename. The CLI follows handovers used or written within 30 days and stamps the
  // current marker ID alongside the new PID. It also records the picked-up roots for the plan pane to start one
  // continuation turn for this process, but only when the previous process's last turn did not end
  // (turn-state-<conversation>, hooks/workflow-turn.mjs) or a root has work running. Without the CLI: list the
  // suspended roots for an explicit resume().
  if (source === "resume" && conversation) {
    const resumed = transcriptId || conversation;
    if (sessionCliAvailable()) {
      const picked = sessionCli("pickup", STATE_DIR, resumed, String(PPID));
      if (!picked.ok) {
        return [
          ...(picked.out ? [picked.out] : []),
          `WORKFLOW PICKUP FAILED — some sessions could not be handed over. Resume this conversation again to retry.${ZED_SUFFIX}`,
        ];
      }
      if (picked.out) return [`${picked.out}${ZED_SUFFIX}`];
    }
    const suspended = [];
    for (const n of list(STATE_DIR)) {
      if (!n.endsWith(".json")) continue;
      const s = readJson(path.join(STATE_DIR, n));
      const stack = stackOf(s);
      if (!s || s.claude_session_id !== resumed || stack.length === 0 || s.suspended_at == null) continue;
      const frame = stack[s.active_frame];
      if (frame === undefined || frame === null || typeof frame !== "object") continue;
      suspended.push({
        sid: text(s.session_id),
        parent: text(s.parent_session_id),
        where: `${frame.workflow ?? null} @ ${frame.current_state ?? null}`,
      });
    }
    if (suspended.length > 0) {
      const ids = new Set(suspended.map(e => e.sid));
      const lines = suspended
        .filter(e => !(e.parent && ids.has(e.parent)))
        .map(e => `\n  ${e.sid}: ${e.where} → mcp__plugin_workflow_wf__resume({ session_id: "${e.sid}" })`)
        .join("");
      return [
        `WORKFLOW SESSIONS SUSPENDED when this conversation's previous process exited — do NOT call start(). Resume each:${lines}\nresume() returns the session's current state (an exec that was running is taken over) and names the sub-agents to wake.${ZED_SUFFIX}`,
      ];
    }
  }

  // Check plans/ for live planning sessions (cross-process plan resume)
  const planSid = findPlanSession(hookCwd);
  if (planSid) {
    bumpSkillEpochById(planSid);
    return [
      `PLAN RESUME (new process): active planning session ${planSid} found. Call mcp__plugin_workflow_wf__resume({ session_id: "${planSid}" }), then transition("${planSid}", "planned") to resume.${ZED_SUFFIX}`,
    ];
  }

  // --- 3. Nothing found → fresh start ---
  return [`STOP. Call mcp__plugin_workflow_wf__start (no args) first.${ZED_SUFFIX}`];
}

for (const line of await main()) say(line);
