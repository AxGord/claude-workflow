// A task queue in a YAML file, shared by every project: the top-level keys are the header —
// `batch_size: N` (the window; `0` pauses ordinary lines) with `reason:` (why it is that), `overlap:`, `base:`,
// `archive_after_days: N` (a pick first archives the done / failed / dropped lines that ended over N days ago),
// `starved_after: N` (minutes an urgent or high line may be skipped for overlap before the pick alerts, default 60; `starvedLines`),
// `stale_task_after: N` (minutes a task session stands stale before the parent is told, default 60),
// `agent_ping_after: N` / `agent_parent_after: N` (the silent-agent watch: minutes before the ping, then before the parent),
// (those four minute limits are set by `queue_header` / `wf-queue --header-set`, `MINUTE_HEADER_KEYS`),
// `reserve_slots: N` (extra slots above the window for an answered or `urgent` line or a returned cloud result, `0` / absent = none),
// `cloud_slots: N` (opt-in: a second window whose lines run in cloud sessions, `0` = paused, absent = no such feature anywhere;
// `cloud_account:` and `cloud_hold:` are the engine's keys beside it, `src/cloud-run.ts`),
// `executor: claude|codex` (the default of a line without its own) and any other `key: value` a workflow reads (`--header`) — and `tasks:`, a list of
// `{id, status, difficulty, kind, priority, model, effort, executor, repo, workflow, after, touches, owner, sweep, on_end_tell_parent, exclusive,
// breaking, parked, split_from, split_into, resumed, ended, restored, added, base, text_hash, text, notes}` (with `cloud_slots`: `cloud` and `CLOUD_STATE_KEYS` too). The file is the only truth: every write (pick, mark, add, edit, header) re-reads it
// under a lock beside it, edits the parsed document in place (key order and comments kept) and
// writes it only while the file still reads as it did.
//
// Admission (`planPick`, pure): free = batch_size minus the running tasks (and, once the window is full, up to
// `reserve_slots` more running lines are admitted, only an answered wait, an `urgent` pending line or one whose cloud result
// is back; such results go before every line that is not urgent, `LANDS_AT_ONCE` of them at a time). With `cloud_slots`, a line
// that may go to the cloud (`cloudBar`) takes a free cloud slot first and leaves the ordinary window alone; each window counts its own lines. With nothing running,
// lines that only window 0 keeps out are a pause (`heldByWindow`), not the end of the run; a pending task in file
// order is admitted when its model is not `—` (parent-run), it is not `parked`, every `after:` id is
// done, its `repo:` resolves, and it overlaps neither a running task nor one admitted earlier in the
// same pick (`touches:` path prefixes on a `/` boundary, compared only between tasks of one repo,
// where a task without `touches:` overlaps every task; two entries of one Markdown file that each name a section
// (`a.md § Heading`, `touches.ts`) overlap only when one section is or holds the other, and two entries of one JSON file that the
// repo merges with a driver the header's `record_merge:` names (`a.json § a.b`) only when one record is or holds the other; `owner:` equal or a `.`-prefix, across repos;
// `exclusive: true` overlaps every task of its own repo; `breaking: true` is admitted only into an empty window and nothing is admitted while it runs).
// A pending exclusive line that waits only for running lines (or lines admitted earlier in the same pass) of its repo HOLDS the repo: no later line (`admissionOrder`) of that repo is admitted
// meanwhile, so the running ones drain and it starts; other repos are not held, and the header's `exclusive_hold: no` turns the hold off. The header's `overlap: files` narrows
// `touches:` to its FILE entries (a regular file under the task's repo, or a path that does not
// exist whose last segment holds a `.`): a directory or glob entry is a hint that conflicts with
// nothing. A shared FILE entry the task's repo merges with `merge=union` (`git check-attr merge`, read once per pick per repo) never conflicts. A pick also counts as a running or
// awaiting line's claim what its worktree's branch changed outside `touches:` (`measureOutside`, recorded in `outside_touches:`;
// for a Markdown file, the sections its changed lines fall in; for a record-merged JSON file, the records changed; a worktree git is at work in,
// or stopped half-way in, is not measured; under the header's `layout_check:` a file changed in layout only is not claimed).A bad `overlap:` refuses the pick only; marks and edits still work. `workflow:` names the
// task's own workflow, else the header's, else a research default or the dispatcher's default; `difficulty:` (1..10) is what a
// task workflow's `model_table` maps to model/effort; `kind:` (`bug|feature|research`, absent = feature) is the
// task's type, reported by the pick; `executor: codex` (the line's, else the header's) runs its table's Codex rows (else the engine's default Codex rows) as Codex. `backlog` tasks are never picked. A write that leaves a pending
// line (not parked, not `model: —`) with no `difficulty:` is refused; lines already without one stay.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import YAML, { type Document, isMap, isScalar, isSeq, Scalar, type YAMLMap, YAMLSeq } from "yaml";
import {
  CURATOR_WORKFLOW,
  curatorAdmission,
  curatorConfigFile,
  isCuratorLineId,
  type JobConfig,
  queueProject,
  readCuratorConfig,
  stateDir,
} from "./curator.js";
import { PRIORITIES, type Priority } from "./priority.js";
import { RESEARCH_WORKFLOW, researchWorkflows } from "./research-workflow.js";
import { projectRoot } from "./pool.js";
import { canonicalWorkflowName } from "./entry-alias.js";
import { DEFAULT_WORKFLOW_WORD, projectCloudLines } from "./project-settings.js";
import { accountMark } from "./cloud-account.js";
import { kindMark } from "./map-layout.js";
import { difficultyError, parseDifficulty } from "./model-table.js";
import {
  describeFills,
  fillSingleValues,
  type HygieneFill,
  type HygieneViolation,
  requireViolations,
  ruleViolations,
  subjectOfLine,
  subjectOfRecord,
  wordViolations,
} from "./queue-hygiene.js";
import {
  LAYOUT_CHECK_SHAPE,
  LayoutAsker,
  type LayoutSubject,
  parseLayoutCheck,
} from "./queue-layout.js";
import { waitTail } from "./queue-wait.js";
import { formatSeconds } from "./stale.js";
import {
  changedRecords,
  changedSections,
  formatRecord,
  isJson,
  isMarkdown,
  markdownSections,
  parseOutside,
  parseRecord,
  parseTouch,
  type RecordPath,
  recordHolds,
  recordState,
  recordsMeet,
  type Section,
  sectionsMeet,
  sectionsNamed,
  stripParens,
  type Touch,
  touchLabel,
} from "./touches.js";
import { DIFFICULTY_MAX, TASK_PRIORITY_OFFSETS } from "./types.js";
import { changeWakeClaim, type WakeAction, type WakeClaim } from "./wake-claim.js";

export const QUEUE_EXIT = {
  ADMITTED: 0,
  WAIT: 10,
  DONE: 11,
  PAUSED: 12,
  ERROR: 2,
} as const;
export type PickCode = 0 | 10 | 11 | 12;

/** `awaiting`: the task's session stands at a human wait state (`human:`): the line holds no window slot, and only the pick's resume admits it again, once answered. */
export const STATUSES = [
  "pending",
  "running",
  "awaiting",
  "done",
  "failed",
  "dropped",
  "backlog",
] as const;
export type Status = (typeof STATUSES)[number];

/** The statuses a line is open in: `dropped` is the one mark that leaves any of them, with no force. */
export const OPEN_STATUSES = [
  "pending",
  "running",
  "awaiting",
  "backlog",
] as const satisfies readonly Status[];

/** A line that ended: nothing more runs it, and an `after:` on it stays unmet unless it is `done`. */
export const isClosedStatus = (s: Status): boolean =>
  s === "done" || s === "failed" || s === "dropped";

export const MARK_TARGETS = {
  running: { from: ["pending"], to: "running" },
  done: { from: ["running"], to: "done" },
  failed: { from: ["running"], to: "failed" },
  released: { from: ["running"], to: "pending" },
  promoted: { from: ["backlog"], to: "pending" },
  shelved: { from: ["pending"], to: "backlog" },
  dropped: { from: [...OPEN_STATUSES, "failed"], to: "dropped" },
} as const satisfies Record<string, { from: readonly Status[]; to: Status }>;
export type MarkTarget = keyof typeof MARK_TARGETS;

/**
 * What the engine writes on a line of the cloud window: `window` (the window holds it), `cloud_started` (when its session
 * was asked for), `cloud_session` (the session's link), `cloud_wait` (why no session is started yet, or why a late one's result cannot be read), `cloud_overdue`
 * (the start of a run the line was failed for time on, whose result is still asked for), `cloud_result` (where its result is).
 */
const CLOUD_STATE_KEYS = [
  "window",
  "cloud_started",
  "cloud_session",
  "cloud_wait",
  "cloud_overdue",
  "cloud_result",
] as const;

/** The task keys, in the order a new task is written. */
export const TASK_KEYS = [
  "id",
  "status",
  "difficulty",
  "kind",
  "priority",
  "model",
  "effort",
  "executor",
  "repo",
  "workflow",
  "cloud",
  "after",
  "touches",
  "split_from",
  "split_into",
  "owner",
  "sweep",
  "on_end_tell_parent",
  "owed_handed",
  "dead_after_handed",
  "human_gate",
  "human_passed",
  "human_wait",
  "resumed",
  ...CLOUD_STATE_KEYS,
  "claim_session",
  "overlap_since",
  "outside_touches",
  "exclusive",
  "breaking",
  "parked",
  "ended",
  "restored",
  "added",
  "base",
  "text_hash",
  "text",
  "notes",
] as const;
/** State written by the engine, including `claim_session` when binding a queue task to its session. */
const STATE_KEYS: ReadonlySet<string> = new Set([
  "split_into",
  "owed_handed",
  "dead_after_handed",
  "human_passed",
  "human_wait",
  "resumed",
  ...CLOUD_STATE_KEYS,
  "claim_session",
  "overlap_since",
  "outside_touches",
  "ended",
  "restored",
  "added",
  "base",
  "text_hash",
]);
/** The keys of the opt-in cloud window. A refusal that lists the known keys leaves them out: a project without the window never reads of it. */
const CLOUD_KEYS: ReadonlySet<string> = new Set([
  "cloud_slots",
  "cloud_account",
  "cloud_hold",
  "cloud",
  ...CLOUD_STATE_KEYS,
]);
/** The keys a refusal lists (`CLOUD_KEYS` left out). */
export const listedKeys = (keys: Iterable<string>): string =>
  [...keys].filter(k => !CLOUD_KEYS.has(k)).join(", ");
/** The keys `queue_edit` sets (status is the mark's, state keys are the engine's, notes are appended, id is fixed). */
export const EDIT_KEYS: ReadonlySet<string> = new Set(
  TASK_KEYS.filter(k => k !== "id" && k !== "status" && k !== "notes" && !STATE_KEYS.has(k)),
);
const LIST_KEYS: ReadonlySet<string> = new Set([
  "after",
  "touches",
  "split_into",
  "outside_touches",
]);
const BOOL_KEYS: ReadonlySet<string> = new Set(["exclusive", "breaking", "parked"]);
const NOTE_KEYS: ReadonlySet<string> = new Set(["from", "date", "text"]);
/** The header's `overlap:` values; `paths` (the default) = every `touches:` entry is a path prefix. */
const OVERLAP_MODES = ["paths", "files"] as const;
export type OverlapMode = (typeof OVERLAP_MODES)[number];
const ID_RE = /^[A-Za-z0-9._-]+$/;
// The lock outlives a dead holder by this long; proper-lockfile refreshes it while held.
const LOCK_STALE_MS = 10_000;
const LOCK_RETRIES = {
  retries: 300,
  minTimeout: 10,
  maxTimeout: 100,
  randomize: true,
};
/** How every write prints the document: no folding of long scalars. */
const YAML_OUT = { lineWidth: 0 } as const;

export class QueueError extends Error {}

export interface QueueNote {
  readonly from?: string;
  readonly date?: string;
  readonly text: string;
}

export interface QueueLine {
  /** Position in `tasks:`. */
  readonly index: number;
  readonly status: Status;
  readonly id: string;
  /** The task's fields as the picker reads them: lists joined by `, `, `exclusive: true` = "yes". */
  readonly meta: Readonly<Record<string, string>>;
  /** `parked: true`: never admitted until unparked. */
  readonly paused: boolean;
  readonly text: string;
  readonly notes: readonly QueueNote[];
  /** `touches:` as the list the file holds (`meta.touches` joins it): a section's heading may hold a comma. Absent for a string value. */
  readonly touchList?: readonly string[];
  /** `outside_touches:`: files (of a Markdown file, the sections; of a record-merged JSON file, the records) the line's branch changed outside its `touches:` (`measureOutside`); kept as a list, a path may hold a space or a paren. */
  readonly outside?: readonly string[];
  /**Task keys this server does not know (written by newer code): kept on write, inert for the pick. */
  readonly unknownKeys: readonly string[];
  /** An `awaiting` line's wait, as the engine recorded it (`human_wait:`). */
  readonly humanWait?: HumanWaitRecord;
}

/**
 * The `human_wait:` mapping the engine writes on a line whose session entered a human wait state: when, which
 * session and state, the question and what to show. `answered` / `route` are written by the answer; the pick
 * then resumes the line before any pending one.
 */
export interface HumanWaitRecord {
  readonly since: string;
  readonly session: string;
  readonly state: string;
  readonly question: string;
  readonly show: readonly string[];
  /** The wait gives up the line's `touches:` claim (`human: { frees_touches }`); an `exclusive:` or `owner:` claim stays. */
  readonly freesTouches?: boolean;
  readonly answered?: string;
  readonly route?: string;
}

export interface Queue {
  readonly file: string;
  /** The file's text as read: a write goes through only while the file still reads so. */
  readonly source: string;
  readonly lines: readonly QueueLine[];
  /**
   * The ids moved to `<queue>.archive.yaml` (`wf-queue --archive`) with their status: an `after:`
   * naming one reads it as that status, and a new line cannot take one's id.
   */
  readonly archived: ReadonlyMap<string, Status>;
  readonly batchSize: number;
  /** The header's `reserve_slots:` (0 when absent or not a whole number ≥ 0): running lines allowed above the window, for an answered wait, an `urgent` pending line or a returned cloud result only. */
  readonly reserveSlots: number;
  /** The header's `cloud_slots:` (0 = paused, also for a value that is not a whole number ≥ 0); undefined without the key: the queue has no cloud window. */
  readonly cloudSlots?: number;
  /** The header's `reason:` — why the window is what it is. */
  readonly batchComment?: string;
  /** Every top-level key but `tasks`, as a string (a list joined by `, `). */
  readonly header: Readonly<Record<string, string>>;
  /** The `base:` entries' repo paths (`<abs-path>=<sha>`). */
  readonly baseRepos: readonly string[];
  /** The header's `overlap:` (`paths` when absent or not a mode): how `touches:` entries conflict. */
  readonly overlap: OverlapMode;
  /** Why the header's `overlap:` is not a mode: a pick refuses the queue, other operations go on. */
  readonly overlapError?: string;
}

export interface AdmittedTask {
  readonly id: string;
  readonly model: string;
  readonly effort: string;
  /** Absolute path of the repo the task works in. */
  readonly repo: string;
  /** The line's workflow, else the header's, else the research default; absent = the dispatcher's `task_workflow`. */
  readonly workflow?: string;
  /** The task's `difficulty:` (1..10): the task workflow's `model_table` maps it to model/effort. */
  readonly difficulty?: number;
  /** The task's `kind:`; `feature` when absent. */
  readonly kind: Kind;
  /** The task's `priority:` when set (`normal` = absent): the picker admits higher first. */
  readonly priority?: Priority;
  /** The task's `sweep:` when set: the command a sweep line runs over its tree. Data for the project's workflow; the pick gives it no meaning. */
  readonly sweep?: string;
  /** The line's `executor:`, else the header's: `codex` runs the task workflow's model_table Codex rows (else the engine's default ones) as Codex (its `context.executor`). */
  readonly executor?: Executor;
  /** An answered `awaiting` line the pick resumes: its session, which keeps its state; no new session is started. */
  readonly resume?: string;
  /** Admitted into a reserve slot (`reserve_slots:`): the ordinary window was full. */
  readonly reserve?: true;
  readonly text: string;
}

/** What a pick did in the cloud window. */
export interface CloudPick {
  /** The header's `cloud_slots:`; undefined when the key is gone and the cloud still holds a line. */
  readonly slots?: number;
  /** The lines the window held before this pick. */
  readonly running: readonly string[];
  /** The lines this pick put into the window (`window: cloud`): no session is started for them here. */
  readonly admitted: readonly AdmittedTask[];
  /** One entry per pending line this pick did not put into the window, in file order. */
  readonly reasons: readonly { readonly id: string; readonly why: string }[];
  /** Why the project's settings could not be read: no line goes to the cloud by default then. */
  readonly settingsError?: string;
}

export interface PickResult {
  readonly file: string;
  readonly code: PickCode;
  readonly batchSize: number;
  /** The header's `reserve_slots:`, set only when above 0. */
  readonly reserveSlots?: number;
  readonly batchComment?: string;
  /** The running lines of the ordinary window and its reserve; those of the cloud window are `cloud.running`. */
  readonly running: readonly string[];
  readonly pending: number;
  /** The lines a session is started for on this machine; those of the cloud window are `cloud.admitted`. */
  readonly admitted: readonly AdmittedTask[];
  /** The cloud window's part, set only when the header has `cloud_slots:` or the cloud still holds a line. */
  readonly cloud?: CloudPick;
  /** One entry per pending task not admitted, in file order. */
  readonly reasons: readonly { readonly id: string; readonly why: string }[];
  readonly dryRun: boolean;
  /** `<ID> (<prio>) admitted ahead of exclusive <X> (<prio>)`: a same-repo line admitted in a pass that then held an exclusive line. */
  readonly overtakes?: readonly string[];
  /** The ids the header's `archive_after_days:` moved to the archive before this pick, in file order. */
  readonly archived?: readonly string[];
  /** The pending lines this pick weighed whose cloud result is back, admitted or not, in the pick's order; set only when there are some. */
  readonly returned?: readonly string[];
  /** Lines carrying a task key this server does not know, in file order. */
  readonly unknownKeys: readonly {
    readonly id: string;
    readonly keys: readonly string[];
  }[];
  /** What the curator admission did this pick (`curator: added <ID> (...)`, or why a config kept it out). */
  readonly curator?: string;
  /** The `awaiting` lines the pick did not resume, oldest wait first: `<ID> (answered <route>)` or `<ID> (since <time>)`. */
  readonly awaiting?: readonly string[];
  /** Admitted lines whose text asks for an owner's look or approval while the line has no `human_gate:` (`humanGateHint`). */
  readonly gateHints?: readonly string[];
  /** Pending lines whose `after:` names a failed or dropped line with no `split_into`: they can never be admitted. */
  readonly deadAfter?: readonly { readonly id: string; readonly dead: readonly string[] }[];
  /** `STARVED: …` lines: urgent or high lines skipped for overlap past `starved_after:` (`starvedLines`). */
  readonly starved?: readonly string[];
  /** Shared `touches:` files the overlap check skipped because their repo merges them with `merge=union`, sorted. */
  readonly unionIgnored?: readonly string[];
  /** Repos whose git probe of `touches:` timed out this pick: their entries counted as not ignored, not merge=union and not merged by record. */
  readonly probeStalls?: readonly string[];
  /** Claim-holding lines whose branch changed files outside their `touches:`, which the overlap check counts as theirs. */
  readonly outsideTouches?: readonly { readonly id: string; readonly files: readonly string[] }[];
  /** Files of those branches not claimed: the header's `layout_check:` command calls their change layout only. */
  readonly layoutOnly?: readonly { readonly id: string; readonly files: readonly string[] }[];
  /** Why the `layout_check:` command answered nothing about files that therefore stay claimed. */
  readonly layoutFailures?: readonly LayoutFailure[];
  /** Lines whose branch changes git did not answer in time this pick: what was recorded before stands. */
  readonly outsideStalls?: readonly {
    readonly id: string;
    readonly tree: string;
    readonly cut?: boolean;
  }[];
  /** A pick over `probeLimits.slowPickMs`: where its time went. */
  readonly slowPick?: string;
  /** Lines not measured this pick because git was at work in their worktree (`why` says what showed it): what was recorded before stands. */
  readonly outsideBusy?: readonly {
    readonly id: string;
    readonly tree: string;
    readonly why: string;
  }[];
}

/** One reason the `layout_check:` command released nothing; no `id` = the header key itself is unreadable. */
export interface LayoutFailure {
  readonly id?: string;
  readonly why: string;
  readonly files: readonly string[];
}

/** `unknown key priority on X: ignored by this server` — one line per task with unknown keys. */
export function unknownKeyNotice(id: string, keys: readonly string[]): string {
  return `unknown key${keys.length > 1 ? "s" : ""} ${keys.join(", ")} on ${id}: ignored by this server`;
}

/** A YAML value as text: a scalar as written, anything else as JSON. */
const str = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null
    ? String(v)
    : (JSON.stringify(v) ?? "");
const scalarText = (v: unknown): string => (Array.isArray(v) ? v.map(str).join(", ") : str(v));

function parseNotes(v: unknown, at: string): QueueNote[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new QueueError(`${at}: notes: is a list`);
  return v.map((n, i) => {
    if (typeof n === "string") return { text: n };
    if (typeof n !== "object" || n === null || Array.isArray(n))
      throw new QueueError(`${at}: notes[${i}] is {from, date, text}`);
    const o = n as Record<string, unknown>;
    const bad = Object.keys(o).find(k => !NOTE_KEYS.has(k));
    if (bad !== undefined) throw new QueueError(`${at}: notes[${i}]: unknown key "${bad}"`);
    return {
      ...(o.from !== undefined ? { from: str(o.from) } : {}),
      ...(o.date !== undefined ? { date: str(o.date) } : {}),
      text: str(o.text ?? ""),
    };
  });
}

function parseTask(raw: unknown, index: number, file: string): QueueLine {
  const at = `${file}: tasks[${index}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new QueueError(`${at} is not a mapping`);
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === "string" || typeof o.id === "number" ? String(o.id) : "";
  if (!ID_RE.test(id)) throw new QueueError(`${at}: id "${id}" is not a task id`);
  const unknownKeys = Object.keys(o).filter(k => !(TASK_KEYS as readonly string[]).includes(k));
  const status = (o.status ?? "pending") as Status;
  if (!STATUSES.includes(status))
    throw new QueueError(
      `${at} (${id}): status "${String(o.status)}" is not one of ${STATUSES.join(", ")}`,
    );
  const meta: Record<string, string> = {};
  for (const k of [
    "difficulty",
    "kind",
    "priority",
    "model",
    "effort",
    "executor",
    "repo",
    "workflow",
    "cloud",
    "owner",
    "sweep",
    "on_end_tell_parent",
    "owed_handed",
    "dead_after_handed",
    "human_gate",
    "human_passed",
    "resumed",
    ...CLOUD_STATE_KEYS,
    "claim_session",
    "overlap_since",
    "after",
    "touches",
    "split_from",
    "split_into",
    "ended",
    "restored",
    "added",
    "base",
    "text_hash",
  ]) {
    const v = o[k];
    if (v === undefined || v === null) continue;
    if (LIST_KEYS.has(k) && !Array.isArray(v) && typeof v !== "string")
      throw new QueueError(`${at} (${id}): ${k}: is a list`);
    meta[k] = scalarText(v);
  }
  for (const k of BOOL_KEYS)
    if (o[k] !== undefined && o[k] !== null && typeof o[k] !== "boolean")
      throw new QueueError(`${at} (${id}): ${k}: is true or false`);
  if (o.exclusive === true) meta.exclusive = "yes";
  if (o.breaking === true) meta.breaking = "yes";
  const humanWait = parseHumanWait(o.human_wait, `${at} (${id})`);
  const outside = Array.isArray(o.outside_touches) ? o.outside_touches.map(str) : [];
  return {
    index,
    status,
    id,
    meta,
    paused: o.parked === true,
    text: o.text === undefined || o.text === null ? "" : str(o.text).trim(),
    notes: parseNotes(o.notes, `${at} (${id})`),
    unknownKeys,
    ...(humanWait ? { humanWait } : {}),
    ...(Array.isArray(o.touches) ? { touchList: o.touches.map(str) } : {}),
    ...(outside.length > 0 ? { outside } : {}),
  };
}

function parseHumanWait(v: unknown, at: string): HumanWaitRecord | undefined {
  if (v === undefined || v === null) return undefined;
  const o = typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const text = (k: string): string | undefined =>
    typeof o[k] === "string" && o[k] !== "" ? o[k] : undefined;
  const since = text("since");
  const session = text("session");
  const state = text("state");
  if (since === undefined || session === undefined || state === undefined)
    throw new QueueError(
      `${at}: human_wait: is the engine's {since, session, state, question, show}`,
    );
  const answered = text("answered");
  const route = text("route");
  return {
    since,
    session,
    state,
    question: text("question") ?? "",
    show: Array.isArray(o.show) ? o.show.map(str).filter(s => s !== "") : [],
    ...(o.frees_touches === true ? { freesTouches: true } : {}),
    ...(answered !== undefined ? { answered } : {}),
    ...(route !== undefined ? { route } : {}),
  };
}

/** `human_gate:` is one word: the kind of look the owner gives (`look`, `approve`). */
const HUMAN_GATE_RE = /^[a-z][a-z0-9_-]*$/;

/**
 * Words in a line's text that ask for an owner's look or approval before the land. A line that says so without
 * `human_gate:` would land unseen: the pick and `queue_add` / `queue_edit` warn, they never refuse.
 */
const HUMAN_LOOK_RE =
  /\b(?:hold before land|look: ?true|(?:owner|user|human)(?:'s)? (?:look|approval|sign-?off)|(?:owner|user|human) (?:looks? at|approves?|compares?)|(?:wait|pause) for (?:the )?(?:owner|user|human))\b/i;

/** The phrase of `line`'s text that asks for an owner's look while the line has no `human_gate:`, or null. */
export function humanGateHint(line: QueueLine): string | null {
  if (line.meta.human_gate !== undefined) return null;
  const m = HUMAN_LOOK_RE.exec(line.text);
  return m === null ? null : m[0];
}

/** The line's gate when it is still to be passed: its `human_gate:` kind while no `human_passed:` is recorded; null otherwise. */
export function gateDue(file: string, id: string): string | null {
  const line = lineOf(readQueue(file), id);
  return line.meta.human_gate !== undefined && line.meta.human_passed === undefined
    ? line.meta.human_gate
    : null;
}

/** `queue_add` / `queue_edit`'s warning for a pending line whose text asks for an owner's look and carries no `human_gate:`. */
function gateWarnings(line: QueueLine): string[] {
  const phrase = line.status === "pending" ? humanGateHint(line) : null;
  return phrase === null ? [] : [gateHintNote(line, phrase)];
}

/**
 * `after:` gates only admission, so on a running line it holds nothing: an edit that makes the
 * line wait for a dependency that is not done (one it did not wait for before) says so.
 */
function afterRunningWarnings(
  queue: Queue,
  line: QueueLine,
  before: ReturnType<typeof blockedBy>,
): string[] {
  if (line.status !== "running") return [];
  const now = blockedBy(line, new Map(queue.lines.map(l => [l.id, l])), queue.archived);
  if (now === null) return [];
  const widened =
    now.ids.some(i => !(before?.ids ?? []).includes(i)) || (now.stuck && now.why !== before?.why);
  if (!widened) return [];
  return [
    `${line.id}: is running, and after: gates only admission — it waits for nothing now (not done: ${now.why}); the line keeps running and its driver is not told. The edit is recorded for a rerun`,
  ];
}

const gateHintNote = (line: QueueLine, phrase: string): string =>
  `${line.id}: its text asks for an owner's look ("${phrase}") but the line has no human_gate: key — it would land unseen; queue_edit set human_gate: look`;

export function parseQueue(
  text: string,
  file: string,
  archived: ReadonlyMap<string, Status> = new Map(),
): Queue {
  let doc: unknown;
  try {
    doc = YAML.parse(text);
  } catch (err) {
    throw new QueueError(`${file}: not YAML: ${(err as Error).message}`);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    throw new QueueError(`${file}: not a queue (a mapping with batch_size: and tasks:)`);
  const top = doc as Record<string, unknown>;
  const header: Record<string, string> = {};
  for (const [k, v] of Object.entries(top))
    if (k !== "tasks" && v !== null && v !== undefined) header[k] = scalarText(v);
  const bs = top.batch_size;
  if (typeof bs !== "number" || !Number.isInteger(bs) || bs < 0)
    throw new QueueError(`${file}: no "batch_size: N" (a whole number ≥ 0) in the header`);
  const tasks = top.tasks ?? [];
  if (!Array.isArray(tasks)) throw new QueueError(`${file}: tasks: is a list`);
  const lines = tasks.map((t, i) => parseTask(t, i, file));
  const seen = new Set<string>();
  for (const l of lines) {
    if (seen.has(l.id)) throw new QueueError(`${file}: ${l.id} is in tasks: twice`);
    seen.add(l.id);
  }
  const bases = top.base === undefined || top.base === null ? [] : [top.base].flat();
  const baseRepos = bases
    .map(b => /^((?:\/|[A-Za-z]:[\\/])\S*?)=\S+$/.exec(str(b))?.[1])
    .filter((r): r is string => r !== undefined);
  const ov = (header.overlap ?? "paths").trim();
  const known = (OVERLAP_MODES as readonly string[]).includes(ov);
  const overlap: OverlapMode = known ? (ov as OverlapMode) : "paths";
  const overlapError = known
    ? undefined
    : `${file}: overlap: "${ov}" is not one of ${OVERLAP_MODES.join(", ")}`;
  const reason = header.reason?.trim();
  const slots = (v: unknown): number =>
    typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;
  return {
    file,
    source: text,
    lines,
    archived,
    batchSize: bs,
    reserveSlots: slots(top.reserve_slots),
    ...(header.cloud_slots !== undefined ? { cloudSlots: slots(top.cloud_slots) } : {}),
    ...(reason ? { batchComment: reason } : {}),
    header,
    baseRepos,
    overlap,
    ...(overlapError ? { overlapError } : {}),
  };
}

const parsedTouches = new WeakMap<QueueLine, Touch[] | null>();

/** The line's parsed `touches:` (null when it has none), parsed once per line: a pick asks for it for every pair of lines. */
function touchesOf(line: QueueLine): Touch[] | null {
  let touches = parsedTouches.get(line);
  if (touches === undefined) {
    touches = parseTouches(line);
    parsedTouches.set(line, touches);
  }
  return touches;
}

function parseTouches(line: QueueLine): Touch[] | null {
  if (line.meta.touches === undefined) return null; // overlaps everything
  return touchEntries(line).flatMap(e => parseTouch(e) ?? []);
}

/** A line's `touches:` entries as written: a list item naming a section is one whatever its heading holds, any other text splits on its commas. */
function touchEntries(line: QueueLine): string[] {
  const v = line.meta.touches;
  if (v === undefined) return [];
  return line.touchList?.flatMap(e => (e.includes("§") ? [e] : splitList(e))) ?? splitList(v);
}

/**
 * The `touches:` entries of `line` that name no path: no `/` or `.` in the first word, nothing of that name in the
 * line's repo, no `(new)` mark. An unresolved repo has no files to look in, so it judges nothing.
 */
function namelessTouches(queue: Queue, line: QueueLine): string[] {
  const repo = resolveRepo(queue, line);
  if (repo === null) return [];
  return touchEntries(line).filter(e => {
    if (parseTouch(e) === null || /\(\s*new\b/i.test(e)) return false;
    const word = stripParens(e.split("§")[0] ?? "")
      .trim()
      .split(/\s+/)[0];
    return !!word && !/[/\\.]/.test(word) && !fs.existsSync(path.join(repo, word));
  });
}

/** The paths of a line's `touches:` entries, each once. */
const touchPaths = (line: QueueLine): string[] => [
  ...new Set((touchesOf(line) ?? []).map(t => t.path)),
];

/** The line's `difficulty:`: undefined when absent or `-`/`—`; null when it is not 1..10. */
function difficultyOf(line: QueueLine): number | undefined | null {
  const v = line.meta.difficulty?.trim();
  if (!v || v === "-" || v === "—") return undefined;
  return parseDifficulty(v);
}

/**
 * The refusal of a pending line a pick would run that carries no `difficulty:`: the pane draws it
 * `?????` and the model table has no row for it. Backlog, parked, finished and parent-run (`model: —`)
 * lines need none. A write that makes a line read so is refused; lines already in the file are never.
 */
export function difficultyRequired(line: QueueLine): string | null {
  if (line.status !== "pending" || line.paused) return null;
  if ((line.meta.model ?? "").trim().startsWith("—")) return null;
  if (difficultyOf(line) !== undefined) return null;
  return `${line.id}: difficulty: <1-10> is required on a pending line (backlog, parked and model: — lines need none)`;
}

export { PRIORITIES, type Priority };

/** The pool offset of the line `id`'s priority (`TASK_PRIORITY_OFFSETS`); undefined when the line is absent or its priority unreadable. */
export function taskOffsetOf(queue: Queue, id: string): number | undefined {
  const line = queue.lines.find(l => l.id === id);
  const p = line ? priorityOf(line) : null;
  return p === null ? undefined : TASK_PRIORITY_OFFSETS[p];
}

/** The line's `priority:`: `normal` when absent or `-`/`—`; null when it is not a priority. */
function priorityOf(line: QueueLine): Priority | null {
  const v = line.meta.priority?.trim().toLowerCase();
  if (!v || v === "-" || v === "—") return "normal";
  return (PRIORITIES as readonly string[]).includes(v) ? (v as Priority) : null;
}

/** Rank for sorting: urgent first; an unreadable priority ranks as normal (the pick refuses it). */
const priorityRank = (l: QueueLine): number => PRIORITIES.indexOf(priorityOf(l) ?? "normal");

/** The line's cloud run gave its result (`returnFromCloud`): what is left of it is a land. */
const isResultBack = (l: QueueLine): boolean => l.meta.cloud_result !== undefined;

/** Urgent lines, then returned cloud results, then the rest. */
const turnOf = (l: QueueLine): number => (priorityOf(l) === "urgent" ? 0 : isResultBack(l) ? 1 : 2);

/** The order the picker visits pending lines in: `turnOf`, then priority, then file order. One comparator for the pick and for `admitOrder`. */
const admissionOrder = (a: QueueLine, b: QueueLine): number =>
  turnOf(a) - turnOf(b) || priorityRank(a) - priorityRank(b) || a.index - b.index;

export const KINDS = ["bug", "feature", "research"] as const;
export type Kind = (typeof KINDS)[number];

/** The line's `kind:`: `feature` when absent or `-`/`—`; null when it is not a kind. */
function kindOf(line: QueueLine): Kind | null {
  const v = line.meta.kind?.trim().toLowerCase();
  if (!v || v === "-" || v === "—") return "feature";
  return (KINDS as readonly string[]).includes(v) ? (v as Kind) : null;
}

/** Why a `kind:` value is refused. */
const kindError = (line: QueueLine): string =>
  `kind: "${line.meta.kind}" is not one of ${KINDS.join(", ")}`;

/** The line's `workflow:`: undefined when absent or `—`; null when it is not a workflow name. */
function workflowOf(line: QueueLine): string | undefined | null {
  const v = line.meta.workflow?.trim();
  if (!v || v === "-" || v === "—") return undefined;
  return ID_RE.test(v) ? v : null;
}

/** The filesystem answers of one synchronous `planPick` / `describeQueue`, which its lines share; undefined outside one. */
let planReads: Map<string | QueueLine, unknown> | undefined;

/** `read()`, asked at most once per `key` inside a plan; asked each time outside one. */
function once<T>(key: string | QueueLine, read: () => T): T {
  if (planReads === undefined) return read();
  if (!planReads.has(key)) planReads.set(key, read());
  return planReads.get(key) as T;
}

/** `plan()` over one set of filesystem answers (a nested call shares the outer's); the next call reads anew. */
function withPlanReads<T>(plan: () => T): T {
  if (planReads !== undefined) return plan();
  planReads = new Map();
  try {
    return plan();
  } finally {
    planReads = undefined;
  }
}

/** The project that holds the queue file. */
function queueRoot(queue: Queue): string {
  return once(`project\0${queue.file}`, () => projectRoot(path.dirname(queue.file)));
}

/**
 * The research workflows a session started in `repo` finds (see `researchWorkflows`): the repo's own, else the queue
 * project's, the server tier every session also loads.
 */
function researchWorkflowsFor(queue: Queue, repo: string): string[] {
  for (const root of [repo, queueRoot(queue)]) {
    const found = once(`research\0${root}`, () => researchWorkflows(root));
    if (found.length > 0) return found;
  }
  return [];
}

/**
 * The line's workflow, then the header's workflow, then the available research default;
 * undefined leaves the choice to the dispatcher's `task_workflow`.
 */
function effectiveWorkflow(queue: Queue, line: QueueLine, repo: string): string | undefined {
  const own = workflowOf(line) ?? undefined;
  if (own !== undefined) return own;
  const header = queue.header.workflow?.trim();
  if (header && ID_RE.test(header)) return header;
  if (kindOf(line) !== "research") return undefined;
  const found = researchWorkflowsFor(queue, repo);
  return found.length === 1 ? found[0] : undefined;
}

/** The workflow a line will run, as an answer says it: the line's own, the research pick, else the project default. */
function runsNote(queue: Queue, line: QueueLine): string[] {
  const repo = resolveRepo(queue, line);
  if (repo === null || kindOf(line) === null || workflowOf(line) === null) return [];
  const wf = effectiveWorkflow(queue, line, repo);
  if (wf !== undefined) return [`runs workflow ${wf}`];
  return kindOf(line) === "research" ? ["runs the project's default task workflow"] : [];
}

/** Warnings for a `kind: research` line whose workflow is not a research one. */
function kindWorkflowWarnings(queue: Queue, line: QueueLine): string[] {
  if (kindOf(line) !== "research") return [];
  const own = workflowOf(line);
  const repo = resolveRepo(queue, line);
  const effective = repo === null ? undefined : effectiveWorkflow(queue, line, repo);
  const found = repo === null ? [] : researchWorkflowsFor(queue, repo);
  if (effective !== undefined && !effective.includes("research") && !found.includes(effective))
    return [
      `${line.id} is kind: research but runs workflow ${effective}: the pane draws ${kindMark({ kind: "research" })} and the line runs ${effective}; without a line or header workflow, an available ${RESEARCH_WORKFLOW} is used`,
    ];
  if (own === undefined && repo !== null && effective === undefined && found.length > 1)
    return [
      `${line.id} is kind: research and ${found.join(", ")} all extend ${RESEARCH_WORKFLOW}: set workflow: on the line or the header; it runs the project's default task workflow`,
    ];
  if (own === undefined && repo !== null && effective === undefined)
    return [
      `${line.id} is kind: research but neither ${repo} nor the queue's project has .claude/workflows/${RESEARCH_WORKFLOW}.yaml or a workflow that extends ${RESEARCH_WORKFLOW}: it runs the project's default task workflow`,
    ];
  return [];
}

function ownerOf(line: QueueLine): string | null {
  const v = line.meta.owner;
  if (v === undefined) return null;
  const o = stripParens(v).trim().replace(/\s+/g, " ");
  return o === "" || o === "—" ? null : o;
}

/** The line's `on_end_tell_parent:` text, trimmed; null when absent or blank. Data for the dispatcher's OWED hand-back: no pick rule reads it. */
export function owedTextOf(line: QueueLine): string | null {
  const v = line.meta.on_end_tell_parent?.trim();
  return v === undefined || v === "" ? null : v;
}

/** The executors a line or the header may name: `codex` opts the task in to its table's Codex rows, else the engine's default ones. */
export const EXECUTORS = ["claude", "codex"] as const;
export type Executor = (typeof EXECUTORS)[number];

/** `v` as an executor; null when it is not one. */
function executorValue(v: string | undefined): Executor | null {
  const t = v?.trim();
  return (EXECUTORS as readonly string[]).includes(t ?? "") ? (t as Executor) : null;
}

/** The task's executor: the line's `executor:`, else the header's; undefined when neither names a valid one. */
function executorOf(queue: Queue, line: QueueLine): Executor | undefined {
  return executorValue(line.meta.executor) ?? executorValue(queue.header.executor) ?? undefined;
}

/** The line's `sweep:` command, trimmed; null when absent or blank. Carried as data: no pick rule reads it. */
function sweepOf(line: QueueLine): string | null {
  const v = line.meta.sweep?.trim();
  return v === undefined || v === "" ? null : v;
}

/** `exclusive:` with any value but an empty one or `—`: the line overlaps every other line. */
function exclusiveOf(line: QueueLine): boolean {
  const v = line.meta.exclusive?.trim();
  return v !== undefined && v !== "" && v !== "-" && v !== "—";
}

/** `breaking: true`: a format or protocol change running processes cannot follow; it runs alone in an empty window. */
function breakingOf(line: QueueLine): boolean {
  return line.meta.breaking?.trim() === "yes";
}

const pathOverlap = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const ownerOverlap = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
/**
 * A `touches:` entry that names one file: no glob, and a regular file under `repo` — or, when it
 * does not exist there (yet), its last segment holds a `.` (`Makefile` counts only once it exists).
 */
function isFileEntry(p: string, repo: string | null): boolean {
  if (/[*?[\]{}]/.test(p)) return false;
  if (repo !== null) {
    const abs = path.resolve(repo, p);
    const regular = once(`file\0${abs}`, () => {
      try {
        return fs.statSync(abs).isFile();
      } catch {
        return undefined; // not there: judged by its name
      }
    });
    if (regular !== undefined) return regular;
  }
  return (p.split("/").pop() ?? "").includes(".");
}

/** Count of git processes spawned for ignore checks (a test seam: one per repo per plan). */
export const ignoreProbes = { count: 0 };

/**
 * `timeoutMs`: how long a git probe of the queue's checks may run before it is killed and counts as 'no answer'
 * (the probes are synchronous: a git that never exits would hold the server's whole event loop).
 * `budgetMs`: the time a pick's reads of the running worktrees (git and `layout_check:`) share, well under the
 * pick step's limit. `slowPickMs`: a pick that took longer names where its time went. Seams for tests.
 */
export const probeLimits = { timeoutMs: 10_000, budgetMs: 30_000, slowPickMs: 10_000 };

/** How long a probe started now may run: its own limit, cut to what is left until `deadline` (epoch ms). */
const probeWait = (deadline: number | undefined): number =>
  deadline === undefined
    ? probeLimits.timeoutMs
    : Math.min(probeLimits.timeoutMs, deadline - Date.now());

/** The program the probes run and the arguments before git's own: `git` itself; a test points it at a stand-in child (`process.execPath` and a script), which works on every host. */
export const probeGit: { command: string; prefix: readonly string[] } = {
  command: "git",
  prefix: [],
};

/** The reply's note for a repo whose git probe timed out: said once per repo per plan. */
export const probeStallWarning = (repo: string): string =>
  `git probe of touches timed out in ${repo} (after ${Math.round(probeLimits.timeoutMs / 1000)} s): its entries are treated as not ignored, not merge=union and not merged by record`;

/** Whether a `spawnSync` error is its `timeout` killing the child. */
const probeTimedOut = (error: Error | undefined): boolean =>
  error !== undefined && "code" in error && error.code === "ETIMEDOUT";

/** One `git check-ignore --stdin -z` over `rels`: the entries it printed, its exit status and whether it timed out. */
function checkIgnore(
  repo: string,
  rels: readonly string[],
): { out: string[]; status: number | null; timedOut: boolean } {
  ignoreProbes.count++;
  const r = spawnSync(
    probeGit.command,
    [...probeGit.prefix, "-C", repo, "check-ignore", "--stdin", "-z"],
    {
      input: `${rels.join("\0")}\0`,
      encoding: "utf8",
      timeout: probeLimits.timeoutMs,
      killSignal: "SIGKILL",
    },
  );
  return {
    out: (r.stdout ?? "").split("\0").filter(x => x !== ""),
    status: r.status,
    timedOut: probeTimedOut(r.error),
  };
}

/**
 * The entries of `rels` that git ignores in `repo`: ONE `git check-ignore --stdin`; empty when `repo` is no work tree.
 * Exit 0/1 is the answer. Any other exit (an entry past a symlink is fatal) keeps what was printed and
 * asks one by one about the rest, so a bad entry costs only itself. A probe that times out is 'no answer': `repo`
 * goes into `stalled`, nothing is asked again (each ask would stall as well), and the entries count as not ignored.
 */
function gitIgnoredSet(
  repo: string,
  rels: readonly string[],
  stalled?: Set<string>,
): ReadonlySet<string> {
  if (rels.length === 0) return new Set();
  const all = checkIgnore(repo, rels);
  if (all.timedOut) {
    stalled?.add(repo);
    return new Set();
  }
  if (all.status === 0 || all.status === 1) return new Set(all.out);
  const found = new Set(all.out);
  for (const rel of rels) {
    if (found.has(rel)) continue;
    const one = checkIgnore(repo, [rel]);
    if (one.timedOut) {
      stalled?.add(repo);
      break;
    }
    if (one.status === 0 && one.out.includes(rel)) found.add(rel);
  }
  return found;
}

/** Whether `t` names a path inside `repo` (git refuses the whole batch on one that is not). */
const insideRepo = (repo: string, t: string): boolean =>
  !path.isAbsolute(t) && !path.relative(repo, path.resolve(repo, t)).startsWith("..");

const isGlob = (t: string): boolean => /[*?[\]{}]/.test(t);

/** repo -> its ignored `touches:` entries over the pending repo-bound lines: one git process per repo. */
function ignoredByRepo(
  queue: Queue,
  lines: readonly QueueLine[],
  stalled?: Set<string>,
): Map<string, ReadonlySet<string>> {
  const want = new Map<string, Set<string>>();
  for (const l of lines) {
    const v = l.meta.repo?.trim();
    if (!v || v === "-" || v === "—") continue;
    const repo = resolveRepo(queue, l);
    if (repo === null) continue;
    const set = want.get(repo) ?? new Set<string>();
    for (const t of touchPaths(l)) if (!isGlob(t) && insideRepo(repo, t)) set.add(t);
    want.set(repo, set);
  }
  return new Map([...want].map(([repo, set]) => [repo, gitIgnoredSet(repo, [...set], stalled)]));
}

/** Count of `git check-attr` processes spawned for the `merge` attribute (a test seam: one per repo per plan). */
export const unionProbes = { count: 0 };

/** The `merge` attribute of each of `rels` in `repo`: ONE `git check-attr -z --stdin`; empty when it fails or times out (`repo` goes into `stalled`). */
function gitMergeAttrs(
  repo: string,
  rels: readonly string[],
  stalled?: Set<string>,
  deadline?: number,
): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (rels.length === 0 || stalled?.has(repo) === true) return out;
  const wait = probeWait(deadline);
  if (wait <= 0) {
    stalled?.add(repo);
    return out;
  }
  unionProbes.count++;
  const r = spawnSync(
    probeGit.command,
    [...probeGit.prefix, "-C", repo, "check-attr", "-z", "--stdin", "merge"],
    {
      input: `${rels.join("\0")}\0`,
      encoding: "utf8",
      timeout: wait,
      killSignal: "SIGKILL",
    },
  );
  if (probeTimedOut(r.error)) stalled?.add(repo);
  if (r.status !== 0) return out;
  const f = (r.stdout ?? "").split("\0");
  for (let i = 0; i + 2 < f.length; i += 3) out.set(f[i] ?? "", f[i + 2] ?? "");
  return out;
}

/** The header's `record_merge:`: the `merge` attribute values whose driver merges a JSON file record by record. */
const recordDrivers = (queue: Queue): ReadonlySet<string> =>
  new Set(splitList(queue.header.record_merge ?? ""));

/** Whether a land merges `file` record by record: JSON whose `merge` attribute names a driver of `drivers`. */
const mergesByRecord = (
  file: string,
  attrs: ReadonlyMap<string, string>,
  drivers: ReadonlySet<string>,
): boolean => isJson(file) && drivers.has(attrs.get(file) ?? "");

/** Per repo key: the files a land never conflicts on (`merge=union`), and those it conflicts on only record by record. */
interface Merges {
  readonly union: ReadonlyMap<string, ReadonlySet<string>>;
  readonly records: ReadonlyMap<string, ReadonlySet<string>>;
}

const NO_MERGES: Merges = { union: new Map(), records: new Map() };

/**
 * How the repos of the lines that hold or want a claim merge their `touches:` files. Asked about an entry two
 * lines of one repo share (union), and under `record_merge:` about each JSON file a line claims: one git process
 * per repo, read for this plan only.
 */
function mergesByRepo(queue: Queue, stalled?: Set<string>): Merges {
  const drivers = recordDrivers(queue);
  const claims = new Map<string, { shared: Map<string, number>; json: Set<string> }>();
  for (const l of queue.lines) {
    if (l.status !== "pending" && l.status !== "running" && l.status !== "awaiting") continue;
    const key = repoKey(resolveRepo(queue, l));
    if (key === null) continue;
    const seen = claims.get(key) ?? { shared: new Map(), json: new Set() };
    const paths = touchPaths(l).filter(t => !isGlob(t) && insideRepo(key, t));
    for (const t of paths) seen.shared.set(t, (seen.shared.get(t) ?? 0) + 1);
    if (drivers.size > 0)
      for (const t of [...paths, ...(l.outside ?? []).map(e => parseOutside(e).path)])
        if (isJson(t) && insideRepo(key, t)) seen.json.add(t);
    claims.set(key, seen);
  }
  const union = new Map<string, ReadonlySet<string>>();
  const records = new Map<string, ReadonlySet<string>>();
  for (const [key, { shared, json }] of claims) {
    const both = [...shared].filter(([, n]) => n > 1).map(([t]) => t);
    const attrs = gitMergeAttrs(key, [...new Set([...both, ...json])], stalled);
    union.set(key, new Set(both.filter(t => attrs.get(t) === "union")));
    records.set(key, new Set([...json].filter(t => mergesByRecord(t, attrs, drivers))));
  }
  return { union, records };
}

/** The first `touches:` entry of a line that its repo's ignored set holds, or null. */
function ignoredTouch(line: QueueLine, ignored: ReadonlySet<string> | undefined): string | null {
  return touchPaths(line).find(t => ignored?.has(t) === true) ?? null;
}

/** Warnings for a line's `touches:` entries: git-ignored (the line runs in the parent), or a file whose directory is missing. */
function touchesWarnings(queue: Queue, line: QueueLine): string[] {
  const repo = resolveRepo(queue, line);
  if (repo === null) return [];
  const out: string[] = [];
  const v = line.meta.repo?.trim();
  const bound = !!v && v !== "-" && v !== "—";
  const stalled = new Set<string>();
  const ign = bound ? ignoredTouch(line, ignoredByRepo(queue, [line], stalled).get(repo)) : null;
  const touches = touchesOf(line) ?? [];
  const drivers = recordDrivers(queue);
  const named = drivers.size > 0 ? touches.filter(t => t.record !== undefined) : [];
  const attrs = gitMergeAttrs(
    repo,
    named.map(t => t.path),
    stalled,
  );
  for (const s of stalled) out.push(probeStallWarning(s));
  if (ign !== null)
    out.push(
      `touches ${ign} is git-ignored in ${repo}: the picker treats ${line.id} as parent-run`,
    );
  for (const t of touchPaths(line)) {
    if (queue.overlap === "files" && !/[*?[\]{}]/.test(t) && !isFileEntry(t, repo))
      out.push(
        `${t} is a directory: under overlap: files it conflicts with nothing — name the files`,
      );
  }
  for (const t of touches) {
    if (t.sectionIgnored === true)
      out.push(
        `touches ${t.path}: only a Markdown file has sections, so the whole file is claimed`,
      );
    else if (t.record !== undefined) {
      if (!mergesByRecord(t.path, attrs, drivers))
        out.push(`touches ${touchLabel(t)}: ${notByRecord(t)}`);
      else {
        const claim = claimedRecord(t, repo);
        if ("why" in claim) out.push(`touches ${touchLabel(t)}: ${claim.why}`);
        else if (claim.isNew)
          out.push(`touches ${touchLabel(t)}: no such record yet, so it is claimed as a new one`);
      }
    } else if (headingSections(t, repo)?.length === 0)
      out.push(`touches ${touchLabel(t)}: ${noHeading(t)}`);
  }
  for (const t of touchPaths(line)) {
    if (/[*?[\]{}]/.test(t) || !(t.split("/").pop() ?? "").includes(".")) continue;
    const dir = path.dirname(path.resolve(repo, t));
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {
      /* missing */
    }
    if (!isDir) out.push(`touches ${t}: directory ${path.dirname(t)} does not exist in ${repo}`);
  }
  return out;
}

/** A line's repo as compared across lines: the resolved path, through symlinks when it exists. */
function repoKey(repo: string | null): string | null {
  if (repo === null) return null;
  return once(`real\0${repo}`, () => {
    try {
      return fs.realpathSync(repo);
    } catch {
      return repo;
    }
  });
}

/** Two repo keys name one repo; a null key (a repo that resolves nowhere) counts as the same. */
function sameRepoKey(a: string | null, b: string | null): boolean {
  return a === null || b === null || a === b;
}

/**
 * The header's `exclusive_hold:` — `no` / `false` turn the hold of a waiting exclusive line off;
 * absent or any other value = on.
 */
export function exclusiveHoldOn(queue: Queue): boolean {
  const v = queue.header.exclusive_hold?.trim().toLowerCase();
  return v !== "no" && v !== "false";
}

/** The statuses whose line holds a claim, so only they carry `outside_touches:`. */
const holdsClaim = (l: QueueLine): boolean => l.status === "running" || l.status === "awaiting";

/** One bounded git read in `dir`: its NUL-separated output, or null when it failed or timed out (none past `deadline`). */
function gitRead(
  dir: string,
  args: readonly string[],
  deadline?: number,
): { out: string[] | null; timedOut: boolean } {
  const wait = probeWait(deadline);
  // spawnSync reads a timeout of 0 as none
  if (wait <= 0) return { out: null, timedOut: true };
  const r = spawnSync(
    probeGit.command,
    [...probeGit.prefix, "--no-optional-locks", "-C", dir, ...args],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: wait,
      killSignal: "SIGKILL",
    },
  );
  const timedOut = probeTimedOut(r.error);
  const ok = r.error === undefined && r.status === 0;
  return { out: ok ? (r.stdout ?? "").split("\0").filter(x => x !== "") : null, timedOut };
}

/** `file` as `repo`'s HEAD holds it (as the working tree does when HEAD has none); null when neither reads. */
function baseText(repo: string | null, file: string): string | null {
  if (repo === null) return null;
  return once(`base\0${repo}\0${file}`, () => {
    const r = gitRead(repo, ["show", `HEAD:./${file}`]);
    if (r.out !== null) return r.out.join("");
    if (r.timedOut) return null;
    try {
      return fs.readFileSync(path.resolve(repo, file), "utf8");
    } catch {
      return null; // no such file (yet)
    }
  });
}

/** The sections of `baseText`. */
function baseSections(repo: string | null, file: string): Section[] | null {
  const text = baseText(repo, file);
  return text === null ? null : markdownSections(text);
}

/** A JSON text parsed, or null when it does not parse. */
function jsonDocument(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text.replace(/^\uFEFF/, "")) };
  } catch {
    return null;
  }
}

/** `baseText` parsed, once per plan; null when it does not read or parse. */
function baseDocument(repo: string | null, file: string): { value: unknown } | null {
  return once(`json\0${repo}\0${file}`, () => {
    const text = baseText(repo, file);
    return text === null ? null : jsonDocument(text);
  });
}

/** Why a record entry of a file no land merges by record claims the whole file. */
const notByRecord = (t: Touch): string =>
  `${t.path} is not merged record by record (header record_merge: and its git merge attribute), so "${t.record}" counts as the whole file`;

/** The record an entry names in its file's `baseDocument`, or why the entry counts as the whole file. */
function claimedRecord(
  t: Touch,
  repo: string | null,
): { at: RecordPath; isNew: boolean } | { why: string } {
  const whole = (why: string): { why: string } => ({
    why: `${why}, so the entry counts as the whole file`,
  });
  const at = parseRecord(t.record ?? "");
  if (at === null) return whole(`"${t.record}" is no key path of ${t.path}`);
  const doc = baseDocument(repo, t.path);
  if (doc === null) return whole(`${t.path} does not parse or is not there`);
  const state = recordState(doc.value, at);
  if (state === null)
    return whole(`${t.path} has no record "${t.record}", nor a parent to add it to`);
  return { at, isNew: state === "new" };
}

/**
 * What the record rule says of two claims on one file, `byRecord` when a land merges it so: null when they are
 * two records apart, else what the refusal adds.
 */
function recordClash(
  x: Touch,
  y: Touch,
  byRecord: boolean,
  repoX: string | null,
  repoY: string | null,
): string | null {
  const said = (why: readonly string[]): string => [...new Set(why)].map(w => `; ${w}`).join("");
  if (!byRecord) return said([x, y].filter(t => t.record !== undefined).map(notByRecord));
  const cx = x.record === undefined ? undefined : claimedRecord(x, repoX);
  const cy = y.record === undefined ? undefined : claimedRecord(y, repoY);
  const whole = [cx, cy].flatMap(c => (c !== undefined && "why" in c ? [c.why] : []));
  if (whole.length > 0) return said(whole);
  if (cx === undefined || cy === undefined || "why" in cx || "why" in cy)
    return said([
      `${x.path} is merged record by record, but a bare entry claims the whole file: name the records it edits (\`${x.path} § <key path>\`)`,
    ]);
  if (!recordsMeet(cx.at, cy.at)) return null;
  return said([cx.at.length === cy.at.length ? "the same record" : "a record and its parent"]);
}

/** What an entry's heading names in its file: undefined for an entry with no section, empty when the heading is not found. */
function headingSections(t: Touch, repo: string | null): Section[] | undefined {
  if (t.heading === undefined) return undefined;
  return sectionsNamed(baseSections(repo, t.path) ?? [], t.heading);
}

/** Why an entry whose heading is not found claims its whole file. */
const noHeading = (t: Touch): string =>
  `no heading "${t.heading}" in ${t.path}, so the entry counts as the whole file`;

/** The `wt` / `worktree` a session's context names, or undefined. */
function sessionTree(session: string | undefined): string | undefined {
  if (!session) return undefined;
  const dir = stateDir({ STATE_DIR: process.env.STATE_DIR || process.env.WF_STATE_DIR });
  try {
    const file = path.join(dir, `${session.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`);
    const context = (JSON.parse(fs.readFileSync(file, "utf8")) as { context?: unknown }).context;
    const { wt, worktree } = (context ?? {}) as { wt?: unknown; worktree?: unknown };
    const tree = wt || worktree;
    return typeof tree === "string" && path.isAbsolute(tree) ? tree : undefined;
  } catch {
    return undefined; // no such session: the default worktree is still asked
  }
}

/**
 * The line's own worktree: the one its `claim_session` names, else `<repo>/../.wt/<repo-name>/<ID>`. Only a
 * LINKED worktree counts (`.git` is a file): a main checkout's dirty files belong to no one line.
 */
function lineTree(line: QueueLine, repo: string): string | null {
  const own = path.join(path.dirname(repo), ".wt", path.basename(repo), line.id);
  for (const tree of [sessionTree(line.meta.claim_session), own]) {
    if (tree === undefined) continue;
    try {
      if (fs.statSync(path.join(tree, ".git")).isFile() && repoKey(tree) !== repoKey(repo))
        return tree;
    } catch {
      /* no worktree there */
    }
  }
  return null;
}

/** What the claim-holding lines' branches changed outside their `touches:`: an id absent from `files` was not measured. */
interface OutsideTouches {
  readonly files: ReadonlyMap<string, readonly string[]>;
  readonly stalled: readonly Stall[];
  readonly busy: readonly { readonly id: string; readonly tree: string; readonly why: string }[];
  readonly layoutOnly: readonly { readonly id: string; readonly files: readonly string[] }[];
  readonly layoutFailures: readonly LayoutFailure[];
  /** Where the time went: each line's git reads, and the `layout_check:` runs. */
  readonly gitMs: readonly { readonly id: string; readonly ms: number }[];
  readonly layoutMs: number;
}

/** A line git did not answer for; `cut` = the pick's probe budget was spent. */
interface Stall {
  readonly id: string;
  readonly tree: string;
  readonly cut?: boolean;
}

/**
 * What git keeps in a tree's git dir while it writes there (`index.lock`) or stands stopped half-way, when the
 * tree holds files that are not the branch's and HEAD may lack commits that are. A stopped cherry-pick or revert
 * moves no base, so it is measured.
 */
const GIT_AT_WORK = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "index.lock"] as const;

/** `tree`'s HEAD commit and what says git is at work there; null when git does not answer. */
function treeState(
  tree: string,
  deadline?: number,
): {
  state: { head: string; busy: string | undefined } | null;
  timedOut: boolean;
} {
  const r = gitRead(tree, ["rev-parse", "--absolute-git-dir", "HEAD"], deadline);
  if (r.out === null) return { state: null, timedOut: r.timedOut };
  const out = r.out.join("").trim().split("\n");
  const head = out.pop() ?? "";
  const gitDir = out.join("\n");
  const has = (file: string): boolean => fs.existsSync(path.join(gitDir, file));
  // no index: `git worktree add` has not finished the checkout
  const busy = GIT_AT_WORK.find(has) ?? (has("index") ? undefined : "no index yet");
  return { state: { head, busy }, timedOut: false };
}

/**
 * What `tree` changed of the Markdown file `file` since `base` outside the sections `declared` names, as
 * `outside_touches:` entries: the section of each changed line, else the whole file (new, deleted, or a line
 * under no heading). Nothing when a declared heading is not found on the repo's HEAD: that entry is the whole file.
 */
function outsideSections(
  repo: string,
  tree: string,
  base: string,
  file: string,
  declared: readonly Touch[],
  deadline: number,
): { entries: string[]; timedOut: boolean } {
  const whole = { entries: [file], timedOut: false };
  const sections = declared.map(t => headingSections(t, repo) ?? []);
  if (sections.some(s => s.length === 0)) return { entries: [], timedOut: false };
  if (!fs.existsSync(path.join(tree, file))) return whole;
  const flags = ["-U0", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv"];
  const diff = gitRead(tree, ["diff", base, ...flags, "--", `:(top,literal)${file}`], deadline);
  const was = gitRead(tree, ["show", `${base}:${file}`], deadline);
  if (diff.timedOut || was.timedOut) return { entries: [], timedOut: true };
  if (diff.out === null || was.out === null) return whole;
  const before = markdownSections(was.out.join(""));
  const changed = changedSections(before, diff.out.join(""));
  if (changed === null) return whole;
  const own = declared.flatMap(t => sectionsNamed(before, t.heading ?? ""));
  const outside = changed.filter(c => !own.some(o => o.start <= c.start && c.end <= o.end));
  const entries = outside.map(c => touchLabel({ path: file, heading: c.title }));
  return { entries: [...new Set(entries)], timedOut: false };
}

/**
 * What `tree` changed of the record-merged JSON file `file` since `base` outside the records `declared` names, as
 * `outside_touches:` entries: each changed record of the two parsed documents, else the whole file (new, deleted,
 * unparsed, or changed at its root). Nothing when a declared record names nothing on the repo's HEAD: that entry
 * is the whole file.
 */
function outsideRecords(
  repo: string,
  tree: string,
  base: string,
  file: string,
  declared: readonly Touch[],
  deadline: number,
): { entries: string[]; timedOut: boolean } {
  const whole = { entries: [file], timedOut: false };
  const claims = declared.map(t => claimedRecord(t, repo));
  const own = claims.flatMap(c => ("at" in c ? [c.at] : []));
  if (own.length < claims.length) return { entries: [], timedOut: false };
  const was = gitRead(tree, ["show", `${base}:${file}`], deadline);
  if (was.timedOut) return { entries: [], timedOut: true };
  let now: string;
  try {
    now = fs.readFileSync(path.join(tree, file), "utf8");
  } catch {
    return whole; // deleted
  }
  const before = was.out === null ? null : jsonDocument(was.out.join(""));
  const after = jsonDocument(now);
  if (before === null || after === null) return whole;
  const changed = changedRecords(before.value, after.value);
  if (changed === null) return whole;
  const outside = changed.filter(c => !own.some(o => recordHolds(o, c)));
  return {
    entries: outside.map(c => touchLabel({ path: file, record: formatRecord(c) })),
    timedOut: false,
  };
}

/**
 * `changed` files of `tree` as `outside_touches:` entries, a Markdown file by its sections and one of `byRecord`
 * by its records; null when git did not answer.
 */
function sectioned(
  repo: string,
  tree: string,
  head: string,
  changed: readonly string[],
  declared: readonly Touch[],
  byRecord: ReadonlySet<string>,
  deadline: number,
): string[] | null {
  if (!changed.some(f => isMarkdown(f) || byRecord.has(f))) return [...changed];
  const merge = gitRead(tree, ["merge-base", head, "HEAD"], deadline);
  const base = merge.out?.join("").trim();
  if (base === undefined) return merge.timedOut ? null : [...changed];
  const out: string[] = [];
  for (const f of changed) {
    const own = declared.filter(t => t.path === f);
    let found: { entries: string[]; timedOut: boolean };
    if (isMarkdown(f))
      found = outsideSections(
        repo,
        tree,
        base,
        f,
        own.filter(t => t.heading !== undefined),
        deadline,
      );
    else if (byRecord.has(f))
      found = outsideRecords(
        repo,
        tree,
        base,
        f,
        own.filter(t => t.record !== undefined),
        deadline,
      );
    else {
      out.push(f);
      continue;
    }
    if (found.timedOut) return null;
    out.push(...found.entries);
  }
  return out;
}

/** The regular files of `files` as `base` holds them, with their blobs; null when git did not answer. */
function baseBlobs(
  tree: string,
  base: string,
  files: readonly string[],
  deadline: number,
): { subjects: LayoutSubject[] | null; timedOut: boolean } {
  const subjects: LayoutSubject[] = [];
  // in slices: one command line holds only so many names
  for (let i = 0; i < files.length; i += 100) {
    const r = gitRead(tree, ["ls-tree", "-z", base, "--", ...files.slice(i, i + 100)], deadline);
    if (r.out === null) return { subjects: null, timedOut: r.timedOut };
    for (const entry of r.out) {
      const m = /^100\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
      if (m?.[1] !== undefined && m[2] !== undefined) subjects.push({ baseBlob: m[1], file: m[2] });
    }
  }
  return { subjects, timedOut: false };
}

/** What one tree's `layout_check:` released, and why it answered nothing about the rest. */
interface LayoutFound {
  readonly released: ReadonlySet<string>;
  readonly failures: readonly { readonly why: string; readonly files: readonly string[] }[];
}

/**
 * Which of the `outside` files of `tree` the header's `layout_check:` calls changed in layout only. Asked only about
 * a file a structural merge driver of the key merges (a plain line merge would conflict on it), that no `touches:`
 * entry of the line names. null when git did not answer.
 */
async function layoutReleased(
  asker: LayoutAsker,
  tree: string,
  head: string,
  outside: readonly string[],
  declared: readonly Touch[],
  attrs: ReadonlyMap<string, string>,
  deadline: number,
): Promise<{ found: LayoutFound | null; timedOut: boolean }> {
  const none = { found: { released: new Set<string>(), failures: [] }, timedOut: false };
  const asked = outside.filter(
    f =>
      asker.check.drivers.has(attrs.get(f) ?? "") &&
      !declared.some(t => f === t.path || f.startsWith(`${t.path}/`)),
  );
  if (asked.length === 0) return none;
  const merge = gitRead(tree, ["merge-base", head, "HEAD"], deadline);
  const base = merge.out?.join("").trim();
  if (base === undefined) return merge.timedOut ? { found: null, timedOut: true } : none;
  const blobs = baseBlobs(tree, base, asked, deadline);
  if (blobs.subjects === null) return blobs.timedOut ? { found: null, timedOut: true } : none;
  const answer = await asker.ask(tree, base, blobs.subjects, deadline);
  return { found: { released: answer.released, failures: answer.failed }, timedOut: false };
}

/**
 * The `outside_touches:` entries of one line's `tree`: the files changed since its merge base with `head`
 * (committed, uncommitted, untracked and not ignored) that no `touches:` entry names or covers, less the
 * `merge=union` ones and those `asker` calls layout only; of a Markdown file, the changed sections
 * (`outsideSections`), of a record-merged JSON file, the changed records (`outsideRecords`). `entries` is null when
 * git did not answer.
 */
async function treeOutside(
  queue: Queue,
  repo: string,
  tree: string,
  head: string,
  declared: readonly Touch[],
  asker: LayoutAsker | undefined,
  deadline: number,
): Promise<{ entries: string[] | null; timedOut: boolean; layout?: LayoutFound }> {
  const names = ["--name-only", "--no-renames", "-z"];
  const since = gitRead(tree, ["diff", "--merge-base", head, ...names], deadline);
  // a tracked file the tree holds as `head` does is not the branch's change: a merge that has written main's
  // files but not moved HEAD yet leaves the merge base behind them
  const apart = since.out?.length ? gitRead(tree, ["diff", head, ...names], deadline) : since;
  const untracked =
    apart.out === null
      ? apart
      : gitRead(tree, ["ls-files", "--others", "--exclude-standard", "-z"], deadline);
  if (since.out === null || apart.out === null || untracked.out === null)
    return { entries: null, timedOut: since.timedOut || apart.timedOut || untracked.timedOut };
  const differs = new Set(apart.out);
  const covers = (t: Touch, f: string): boolean =>
    t.heading === undefined && (f === t.path || f.startsWith(`${t.path}/`));
  const changed = [...new Set([...since.out.filter(f => differs.has(f)), ...untracked.out])]
    .filter(f => !declared.some(t => t.record === undefined && covers(t, f)))
    .sort();
  const silent = new Set<string>();
  const attrs = gitMergeAttrs(repo, changed, silent, deadline);
  // read with no attributes, a `merge=union` file would be claimed
  if (silent.size > 0) return { entries: null, timedOut: true };
  const drivers = recordDrivers(queue);
  const byRecord = new Set(changed.filter(f => mergesByRecord(f, attrs, drivers)));
  // a record entry of a file no land merges by record is the whole file
  const outside = changed.filter(
    f => attrs.get(f) !== "union" && (byRecord.has(f) || !declared.some(t => covers(t, f))),
  );
  let layout: LayoutFound | undefined;
  if (asker !== undefined) {
    const r = await layoutReleased(asker, tree, head, outside, declared, attrs, deadline);
    if (r.found === null) return { entries: null, timedOut: r.timedOut };
    layout = r.found;
  }
  const claimed = outside.filter(f => layout?.released.has(f) !== true);
  const entries = sectioned(repo, tree, head, claimed, declared, byRecord, deadline);
  return { entries, timedOut: entries === null, ...(layout ? { layout } : {}) };
}

/** What the reads of one line's `tree` gave; `at` = the directory git did not answer for. */
type LineMeasure =
  | { readonly kind: "stalled"; readonly at: string }
  | { readonly kind: "busy"; readonly why: string }
  | {
      readonly kind: "measured";
      readonly entries: readonly string[];
      readonly layout: LayoutFound | undefined;
    }
  | null;

/** `treeOutside` of one line, git's state read on both sides of it; null when git failed, which says nothing. */
async function measureLine(
  queue: Queue,
  repo: string,
  tree: string,
  declared: readonly Touch[],
  asker: LayoutAsker | undefined,
  deadline: number,
): Promise<LineMeasure> {
  const stalled = (timedOut: boolean, at: string): LineMeasure =>
    timedOut ? { kind: "stalled", at } : null;
  const before = treeState(tree, deadline);
  if (before.state === null) return stalled(before.timedOut, tree);
  if (before.state.busy !== undefined) return { kind: "busy", why: before.state.busy };
  // read after the tree's state: a head read earlier could be behind what the tree has since taken in
  const main = gitRead(repo, ["rev-parse", "--verify", "-q", "HEAD"], deadline);
  const head = main.out?.[0]?.trim();
  if (head === undefined) return stalled(main.timedOut, repo);
  const found = await treeOutside(queue, repo, tree, head, declared, asker, deadline);
  if (found.entries === null) return stalled(found.timedOut, tree);
  // outside the budget: cut here, a measurement already made would be lost
  const after = treeState(tree);
  if (after.state === null) return stalled(after.timedOut, tree);
  const moved = after.state.head === before.state.head ? undefined : "HEAD moved during the read";
  const why = after.state.busy ?? moved;
  if (why !== undefined) return { kind: "busy", why };
  return { kind: "measured", entries: found.entries, layout: found.layout };
}

/**
 * `treeOutside` of every claim-holding line with a worktree. A tree git is at work in, before the reads or after
 * them, or whose HEAD moved between, is not measured. Bounded git reads and the `layout_check:` command share
 * `probeLimits.budgetMs`, which may still take seconds: call it OUTSIDE the queue lock.
 */
async function measureOutside(queue: Queue): Promise<OutsideTouches> {
  const deadline = Date.now() + probeLimits.budgetMs;
  const files = new Map<string, readonly string[]>();
  const stalled: Stall[] = [];
  const busy: { id: string; tree: string; why: string }[] = [];
  const layoutOnly: { id: string; files: readonly string[] }[] = [];
  const layoutFailures: LayoutFailure[] = [];
  const gitMs: { id: string; ms: number }[] = [];
  const header = queue.header.layout_check?.trim();
  const check = header ? parseLayoutCheck(header) : null;
  if (header && check === null)
    layoutFailures.push({
      why: "the header's layout_check: is not <driver>[,<driver>]=<command>",
      files: [],
    });
  const asker = check === null ? undefined : new LayoutAsker(queue.file, check);
  for (const l of claimsAmong(queue.lines.filter(holdsClaim))) {
    const declared = touchesOf(l);
    const repo = declared === null ? null : resolveRepo(queue, l);
    const tree = repo === null ? null : lineTree(l, repo);
    if (declared === null || repo === null || tree === null) continue;
    const started = Date.now();
    const asked = asker?.spentMs ?? 0;
    const found = await measureLine(queue, repo, tree, declared, asker, deadline);
    gitMs.push({ id: l.id, ms: Date.now() - started - ((asker?.spentMs ?? 0) - asked) });
    if (found === null) continue;
    if (found.kind === "stalled")
      stalled.push({ id: l.id, tree: found.at, cut: Date.now() >= deadline });
    else if (found.kind === "busy") busy.push({ id: l.id, tree, why: found.why });
    else {
      files.set(l.id, found.entries);
      if (found.layout?.released.size)
        layoutOnly.push({ id: l.id, files: [...found.layout.released].sort() });
      for (const f of found.layout?.failures ?? []) layoutFailures.push({ id: l.id, ...f });
    }
  }
  return {
    files,
    stalled,
    busy,
    layoutOnly,
    layoutFailures,
    gitMs,
    layoutMs: asker?.spentMs ?? 0,
  };
}

/** The line of a pick over `slowPickMs`: where its time went. */
function slowPickNote(totalMs: number, measured: OutsideTouches, lockedMs: number): string {
  const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
  const lines = measured.gitMs.map(g => `${g.id} ${s(g.ms)}`).join(", ");
  return `slow pick, ${s(totalMs)}: git probes per running line: ${lines || "none"}; layout_check ${s(measured.layoutMs)}; queue lock, plan and write ${s(lockedMs)}`;
}

/** `queue` as the pick reads it: a measured line carries what was measured, a line holding no claim carries nothing. */
function withOutside(queue: Queue, measured: OutsideTouches): Queue {
  return {
    ...queue,
    lines: queue.lines.map(l => {
      const outside = holdsClaim(l) ? (measured.files.get(l.id) ?? l.outside) : undefined;
      if (outside === l.outside) return l;
      return { ...l, outside: outside?.length ? outside : undefined };
    }),
  };
}

const OUTSIDE_NOTE = "edits outside touches: ";

/** Writes each line of `next` whose `outside_touches:` differs, with one engine note for the files no earlier note names. */
function applyOutside(e: Editable, was: Queue, next: Queue): boolean {
  let changed = false;
  for (const l of was.lines) {
    const now = next.lines[l.index]?.outside ?? [];
    if (JSON.stringify(now) === JSON.stringify(l.outside ?? [])) continue;
    changed = true;
    const node = taskNode(e, l);
    if (now.length === 0) node.delete("outside_touches");
    else setOrdered(e, node, "outside_touches", e.doc.createNode(now, { flow: true }));
    const noted = l.notes
      .filter(n => n.from === "engine" && n.text.startsWith(OUTSIDE_NOTE))
      .map(n => `, ${n.text.slice(OUTSIDE_NOTE.length)}, `);
    // matched whole between the separators: a heading may itself hold a comma
    const fresh = now.filter(f => !noted.some(n => n.includes(`, ${f}, `)));
    if (fresh.length > 0) addNote(e, node, `${OUTSIDE_NOTE}${fresh.join(", ")}`, "engine");
  }
  return changed;
}

/**
 * What `line` claims in `repo`, worked out once per plan: every pair of lines asks for it. The declared `touches:`
 * (in `files` mode only those that name a file), and what a claim's branch changed outside them.
 */
function claimsOf(
  line: QueueLine,
  declared: readonly Touch[],
  mode: OverlapMode,
  repo: string | null,
): readonly Touch[] {
  const byRepo = once(line, () => new Map<string | null, Touch[]>());
  let claims = byRepo.get(repo);
  if (claims === undefined) {
    claims = [
      ...(mode === "files" ? declared.filter(t => isFileEntry(t.path, repo)) : declared),
      // outside entries are files by construction
      ...(holdsClaim(line) ? (line.outside ?? []).map(parseOutside) : []),
    ];
    byRepo.set(repo, claims);
  }
  return claims;
}

/**
 * Why `a` and `b` may not run together, or null. `repoA`/`repoB` are their repo keys: `touches:`
 * (and its absence) compares only within one repo (a null key, a repo that resolves nowhere, counts
 * as the same) and so does `exclusive:` (it excludes its own repo only); `owner:` compares across repos.
 */
function conflict(
  a: QueueLine,
  b: QueueLine,
  mode: OverlapMode,
  repoA: string | null,
  repoB: string | null,
  merges: Merges = NO_MERGES,
  skipped: Set<string> = new Set(),
): { reason: string; touch?: string } | null {
  const sameRepo = sameRepoKey(repoA, repoB);
  if (sameRepo && exclusiveOf(a)) return { reason: `exclusive ${a.id}` };
  if (sameRepo && exclusiveOf(b)) return { reason: `exclusive ${b.id}` };
  if (sameRepo) {
    const ta = touchesOf(a);
    const tb = touchesOf(b);
    if (ta === null || tb === null) return { reason: "no touches:" };
    const fa = claimsOf(a, ta, mode, repoA);
    const fb = claimsOf(b, tb, mode, repoB);
    const merged = merges.union.get(repoA ?? repoB ?? "");
    const isMerged = (p: string): boolean => merged?.has(p) === true;
    const records = merges.records.get(repoA ?? repoB ?? "");
    for (const x of fa)
      for (const y of fb)
        if (pathOverlap(x.path, y.path)) {
          const sx = headingSections(x, repoA);
          const sy = headingSections(y, repoB);
          let rule = "";
          if (x.path === y.path) {
            // two sections of one file that neither is nor holds the other
            if (sx?.length && sy?.length && !sectionsMeet(sx, sy)) continue;
            const clash = recordClash(x, y, records?.has(x.path) === true, repoA, repoB);
            // two records of one file, neither in the other
            if (clash === null) continue;
            rule = clash;
            // two claims on the same file the repo merges with `merge=union` never conflict a land: skipped, and named in the pick's explain; a directory claim over it still conflicts
            if (isMerged(x.path)) {
              skipped.add(x.path);
              continue;
            }
          }
          const unknown = [...(sx?.length === 0 ? [x] : []), ...(sy?.length === 0 ? [y] : [])];
          const why = [...new Set(unknown.map(noHeading))].map(n => `; ${n}`).join("") + rule;
          return {
            reason: `touches ${touchLabel(x)} ~ ${touchLabel(y)}${why}`,
            touch: touchLabel(x),
          };
        }
  }
  const oa = ownerOf(a);
  const ob = ownerOf(b);
  if (oa !== null && ob !== null && ownerOverlap(oa, ob)) return { reason: `owner ${oa}` };
  return null;
}

/**
 * What keeps a pending line out of a pick, as ids: `after` the queue lines its `after:` waits on that are not done, `stuck`
 * when part of that wait is no line's end (a prose condition, an unknown or archived id), `against` the line it may not run
 * beside (an overlap, a hold, a breaking line). `planPick` fills one per line it does not admit when it is asked (`PickOpts.blocks`).
 */
export interface PickBlock {
  readonly after: readonly string[];
  readonly stuck: boolean;
  /** The ids in `after` that ended `failed` or `dropped` with no `split_into`: the line can never be admitted. */
  readonly dead?: readonly string[];
  readonly against?: {
    readonly how: "overlap" | "hold" | "runs-alone" | "window-not-empty";
    readonly id: string;
    readonly touch?: string;
  };
}

/** The `split_into:` ids of a line, in order (empty when it was not split). */
function splitIntoOf(line: QueueLine): string[] {
  return (line.meta.split_into ?? "")
    .split(",")
    .map(t => t.trim())
    .filter(t => t !== "");
}

/**
 * What a split line (`failed` with `split_into:`) leaves a dependent to wait for: its slices, as the slices'
 * own ends read (a slice that was split in turn through its own slices). null = the line was not split. A split
 * line whose slices are all done lets its dependents go, so an `after:` on the parent is the slices' end.
 */
function splitWaits(
  line: QueueLine,
  byId: ReadonlyMap<string, QueueLine>,
  archived: ReadonlyMap<string, Status>,
  seen: ReadonlySet<string> = new Set(),
): { readonly waits: string[]; readonly ids: string[]; readonly stuck: boolean } | null {
  const into = splitIntoOf(line);
  if (into.length === 0) return null;
  const out = { waits: [] as string[], ids: [] as string[], stuck: false };
  for (const s of into) {
    const sl = byId.get(s);
    if (sl === undefined) {
      const gone = archived.get(s);
      if (gone === "done") continue;
      out.waits.push(gone === undefined ? `${s}?` : `${s} (${gone}, archived)`);
      out.stuck = true;
    } else if (sl.status === "done") continue;
    else {
      const deeper =
        sl.status === "failed" && !seen.has(s)
          ? splitWaits(sl, byId, archived, new Set([...seen, line.id]))
          : null;
      if (deeper !== null) {
        out.waits.push(...deeper.waits);
        out.ids.push(...deeper.ids);
        out.stuck ||= deeper.stuck;
      } else {
        out.waits.push(`${s} (${sl.status})`);
        out.ids.push(s);
      }
    }
  }
  return out;
}

/** null = every dependency is done; otherwise why the line must wait, and the queue lines whose end ends the wait. */
function blockedBy(
  line: QueueLine,
  byId: ReadonlyMap<string, QueueLine>,
  archived: ReadonlyMap<string, Status>,
): {
  readonly why: string;
  readonly ids: readonly string[];
  readonly stuck: boolean;
  readonly dead: readonly string[];
} | null {
  const v = line.meta.after;
  if (v === undefined) return null;
  const waits: string[] = [];
  const ids: string[] = [];
  let stuck = false;
  // Every id token is consumed; a plain word stays and makes the residue non-empty: prose beside
  // the ids is a condition only a human can judge.
  const rest = stripParens(v).replace(/[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g, tok => {
    const dep = byId.get(tok);
    const gone = dep ? undefined : archived.get(tok);
    if (dep) {
      const slices = dep.status === "failed" ? splitWaits(dep, byId, archived) : null;
      if (slices !== null) {
        for (const w of slices.waits) waits.push(`${tok} (split) → ${w}`);
        for (const i of slices.ids) if (!ids.includes(i)) ids.push(i);
        if (slices.stuck) stuck = true;
      } else if (dep.status !== "done") {
        waits.push(`${tok} (${dep.status})`);
        if (!ids.includes(tok)) ids.push(tok);
      }
    } else if (gone !== undefined) {
      if (gone !== "done") {
        waits.push(`${tok} (${gone}, archived)`);
        stuck = true;
      }
    } else if (/^[A-Z]/.test(tok) && /\d/.test(tok)) {
      waits.push(`${tok}?`);
      stuck = true;
    } else {
      return tok;
    }
    return " ";
  });
  const residue = rest.replace(/[\s,+&;✅—–-]+/g, "");
  if (residue !== "") {
    waits.push(`manual: "${stripParens(v).trim()}"`);
    stuck = true;
  }
  const dead = ids.filter(i => isDeadAfter(byId.get(i)));
  return waits.length === 0 ? null : { why: waits.join(", "), ids, stuck, dead };
}

/** A line an `after:` can never wait out: ended `failed` or `dropped` and not split (a split line's slices are what a dependent waits for). */
function isDeadAfter(l: QueueLine | undefined): boolean {
  return (
    l !== undefined &&
    (l.status === "failed" || l.status === "dropped") &&
    splitIntoOf(l).length === 0
  );
}

/** A line still waiting for admission, so its `after:` is a wait that matters (running and awaiting lines were admitted past it). */
const waitsOnAfter = (l: QueueLine): boolean => l.status === "pending" || l.status === "backlog";

/** The waiting lines whose `after:` names `id`, in file order. */
function dependentsOf(queue: Queue, id: string): QueueLine[] {
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  return queue.lines.filter(
    l => l.id !== id && waitsOnAfter(l) && afterIdsOf(l.meta.after, byId).includes(id),
  );
}

/** What to do about a dead `after:`: the one instruction every surface repeats. */
export const DEAD_AFTER_FIX =
  "queue_edit its after: — drop it when the premise was already met, or retarget it to the requeued or split line";

/**
 * The repo a line works in, absolute: `repo:` as an absolute path; a name = the `base:` repo of
 * that basename, else the directory of that name beside the queue's project; no `repo:` = the
 * queue's project (the git root of the queue file's directory). null = the name resolves nowhere.
 */
export function resolveRepo(queue: Queue, line: QueueLine): string | null {
  return repoNamed(queue, line.meta.repo);
}

/** `resolveRepo` for a `repo:` value (undefined = the queue's project). */
export function repoNamed(queue: Queue, repo: string | undefined): string | null {
  const own = queueRoot(queue);
  const v = repo?.trim();
  if (!v || v === "-" || v === "—") return own;
  if (path.isAbsolute(v)) return path.resolve(v);
  const base = queue.baseRepos.find(r => path.basename(r) === v);
  if (base) return base;
  const sibling = path.join(path.dirname(own), v);
  return once(`sibling\0${sibling}`, () => {
    try {
      return fs.statSync(sibling).isDirectory() ? sibling : null;
    } catch {
      return null; // no such directory
    }
  });
}

/** `dir` through symlinks, in the on-disk spelling; `dir` itself when it does not exist. */
function onDisk(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

/** The main checkout `dir` belongs to, as `onDisk` spells it. */
const checkoutOf = (dir: string): string => onDisk(projectRoot(onDisk(dir)));

/**
 * Why a session of line `id` of the queue `file` may not start as `workflow` in `cwd`; null when it may, or when the
 * queue does not read or does not hold the line. `taskWorkflow` is the dispatcher's default for a line that nothing
 * else gives a workflow. A repo outside any git checkout refuses no `cwd`.
 */
export function startRefusal(
  file: string,
  id: string,
  workflow: string,
  cwd: string,
  taskWorkflow: string | undefined,
): string | null {
  let queue: Queue;
  try {
    queue = readQueue(file);
  } catch {
    return null; // an unreadable queue holds no line
  }
  const line = queue.lines.find(l => l.id === id);
  if (line === undefined) return null;
  const repo = resolveRepo(queue, line);
  if (repo === null) return `${id}: repo: "${line.meta.repo}" resolves to no directory`;
  const why: string[] = [];
  const home = checkoutOf(repo);
  if (fs.existsSync(path.join(home, ".git")) && checkoutOf(cwd) !== home)
    why.push(
      `the line works in ${repo} and cwd ${cwd} is not a checkout of it: pass cwd: "${repo}" or a worktree of it`,
    );
  if (workflowOf(line) === null)
    why.push(`workflow: "${line.meta.workflow}" is not a workflow name`);
  else {
    const runs = effectiveWorkflow(queue, line, repo) ?? taskWorkflow;
    if (runs !== undefined && canonicalWorkflowName(runs, `${id} in ${queue.file}`) !== workflow)
      why.push(
        `the line runs workflow ${runs}, not ${workflow}: pass workflow: "${runs}" (to run another, queue_edit its workflow: first)`,
      );
  }
  return why.length === 0 ? null : `${id}: ${why.join("; ")}`;
}

/** The lines whose `touches:` / `owner:` / `exclusive:` claim stands: a wait that `frees_touches` claims nothing, unless the line is exclusive or owned. */
function claimsAmong(taken: readonly QueueLine[]): QueueLine[] {
  return taken.filter(
    t =>
      !(
        t.status === "awaiting" &&
        t.humanWait?.freesTouches === true &&
        !exclusiveOf(t) &&
        ownerOf(t) === null
      ),
  );
}

/** One blocker of an overlap refusal: the claim's id and why, saying when it is an awaiting line (no slot, claim kept). */
function blockerText(t: QueueLine, reason: string): string {
  const note = t.status === "awaiting" ? `; ${t.id} is awaiting: it holds no slot` : "";
  return `${t.id} (${reason}${note})`;
}

/** Why a line that would fit only in a reserve slot waits. */
export const RESERVE_WHY = "not admitted: reserve is for answered/urgent lines";

/** What `--explain-all` and the plan pane's Next say of a line whose cloud result is back. */
export const LANDS_HERE = "its cloud result is back: it lands here";

/** Why such a line waits while others land. One text for every line, so `--explain` folds them into one row. */
export const LANDS_WAIT = `${LANDS_HERE}, after one of the results landing now`;

/** The returned results that run at once: lands take turns at one lock, so one lands and the next is ready to. */
const LANDS_AT_ONCE = 2;

/** The value of a line's `window:` key: the cloud window holds the line. No key = the ordinary window or its reserve. */
const CLOUD_WINDOW = "cloud";

/** A running line of the cloud window: it takes no slot here, and no session of this machine runs it. */
export const inCloudWindow = (l: QueueLine): boolean =>
  l.status === "running" && l.meta.window === CLOUD_WINDOW;

/** A line failed for time whose run may still push its result: not retried, dropped or taken by a session of this machine since. */
export const isOverdueCloudLine = (l: QueueLine): boolean =>
  l.status === "failed" &&
  l.meta.window === CLOUD_WINDOW &&
  l.meta.cloud_overdue !== undefined &&
  l.meta.cloud_overdue === l.meta.cloud_started;

/** The header's `cloud_hold:`: what the client asked or answered instead of starting a session. No line goes to the cloud until a person removes it. */
export const cloudHoldOf = (queue: Queue): string | undefined =>
  queue.header.cloud_hold?.trim() || undefined;

/** The running lines that take the slots of `batch_size` and `reserve_slots`. */
const runningHere = (queue: Queue): QueueLine[] =>
  queue.lines.filter(l => l.status === "running" && !inCloudWindow(l));

const CLOUD_FULL = "cloud window full";
const CLOUD_PAUSED = "cloud window paused (cloud_slots 0)";
const CLOUD_HELD = "cloud window held (cloud_hold: in the header says why)";
export const CLOUD_SESSION_LINK = /^https:\/\/claude\.ai\/code\/\w+$/;

/** Why the project's settings keep `line` out of the cloud window; null when they let it in. */
type CloudDefault = (line: QueueLine) => string | null;

/** The project's `cloud.lines` as a test of one line; `error` when the settings do not read (then no line passes). */
function cloudDefault(queue: Queue): { readonly test: CloudDefault; readonly error?: string } {
  let lines: ReturnType<typeof projectCloudLines>;
  try {
    lines = projectCloudLines(path.dirname(queue.file));
  } catch (err) {
    return { test: () => "the project's settings do not read", error: (err as Error).message };
  }
  if (lines === undefined)
    return { test: () => "no `cloud: true`, and the project's settings have no cloud.lines" };
  const { workflow, repo } = lines;
  const repos = repo?.map(r => repoKey(repoNamed(queue, r))).filter(r => r !== null);
  const test: CloudDefault = line => {
    const at = resolveRepo(queue, line);
    const key = repoKey(at);
    if (repos !== undefined && (key === null || !repos.includes(key)))
      return `repo ${line.meta.repo ?? "of the queue"} is not in the settings' cloud.lines.repo`;
    const runs =
      (at === null ? undefined : effectiveWorkflow(queue, line, at)) ?? DEFAULT_WORKFLOW_WORD;
    if (workflow !== undefined && !workflow.includes(runs))
      return `workflow ${runs} is not in the settings' cloud.lines.workflow`;
    return null;
  };
  return { test };
}

/**
 * Why `line` itself may never go to the cloud window, whatever is free in it; null when it may. An urgent line and one that
 * waits for a person stay here whatever `cloud:` says; a line whose cloud result came back has only its land left.
 */
function cloudBar(line: QueueLine, byDefault: CloudDefault): string | null {
  const { cloud, cloud_result, human_gate, human_passed } = line.meta;
  if (cloud_result !== undefined) return LANDS_HERE;
  if (priorityOf(line) === "urgent") return "urgent lines run here";
  if (human_gate !== undefined && human_passed === undefined)
    return `human_gate: ${human_gate} is answered here`;
  if (cloud === "true") return null;
  if (cloud === "false") return "cloud: false";
  if (cloud !== undefined) return `cloud: "${cloud}" is not true or false`;
  return byDefault(line);
}

interface PickOpts {
  readonly ignoreWindow?: boolean;
  readonly only?: string;
  /** filled with what keeps each line out that waits on other lines (not a parked, paused or malformed one) */
  readonly blocks?: Map<string, PickBlock>;
  /** Filled with parent-run ids even when another refusal takes precedence. */
  readonly parentRun?: Set<string>;
}

/** The admission pass over a parsed queue; writes nothing. A bad `overlap:` header is refused. */
export function planPick(queue: Queue, opts: PickOpts = {}): Omit<PickResult, "dryRun"> {
  return withPlanReads(() => admissionPass(queue, opts));
}

/** A pick would put lines into the cloud window and start none here: it is worth running, and it wakes nobody. */
export const admitsCloudOnly = (plan: Pick<PickResult, "admitted" | "cloud">): boolean =>
  plan.admitted.length === 0 && (plan.cloud?.admitted.length ?? 0) > 0;

function admissionPass(queue: Queue, opts: PickOpts): Omit<PickResult, "dryRun"> {
  if (opts.only === undefined && queue.overlapError !== undefined)
    throw new QueueError(queue.overlapError);
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  const running = queue.lines.filter(l => l.status === "running");
  // an awaiting line holds no window slot, but keeps its touches / owner / exclusive claim: its worktree waits for the answer
  const awaiting = queue.lines.filter(l => l.status === "awaiting");
  const taken: QueueLine[] = [...running, ...awaiting];
  const admitted: AdmittedTask[] = [];
  const reasons: { id: string; why: string; index: number }[] = [];
  const overtakes: string[] = [];
  const deadAfter: { id: string; dead: readonly string[] }[] = [];
  const prio = (x: QueueLine): string => priorityOf(x) ?? "normal";
  const here = runningHere(queue);
  const inCloud = running.filter(inCloudWindow);
  // the cloud window counts its own lines; a hand mark and a view with the windows ignored ask nothing of it
  const cloudSlots =
    opts.only === undefined && opts.ignoreWindow !== true ? queue.cloudSlots : undefined;
  const byDefault = cloudSlots === undefined ? undefined : cloudDefault(queue);
  const cloudAdmitted: AdmittedTask[] = [];
  const cloudReasons: { id: string; why: string; index: number }[] = [];
  /** Why `l` takes no cloud slot now; null when one is free for it. */
  const cloudWhy = (l: QueueLine): string | null => {
    if (cloudSlots === undefined || byDefault === undefined) return CLOUD_PAUSED;
    const bar = cloudBar(l, byDefault.test);
    if (bar !== null) return bar;
    if (cloudSlots === 0) return CLOUD_PAUSED;
    if (cloudHoldOf(queue) !== undefined) return CLOUD_HELD;
    return inCloud.length + cloudAdmitted.length >= cloudSlots ? CLOUD_FULL : null;
  };
  // the ordinary window first; above it up to `reserve_slots` more lines run: an answered wait, an `urgent` pending line
  // or a returned cloud result
  const count = (): number => here.length + admitted.length;
  const reserve = queue.reserveSlots;
  const reserveOpen = (): boolean => count() < queue.batchSize + reserve;
  // lands take turns at one lock, so more returned results at once would only hold slots; they never take the last one
  let landing = here.filter(isResultBack).length;
  const landsAtOnce = Math.max(1, Math.min(LANDS_AT_ONCE, queue.batchSize + reserve - 1));
  const returned: string[] = [];
  const holdOn = exclusiveHoldOn(queue);
  /** The pending exclusive lines waiting only for running lines of their repo: the repo key each holds. */
  const holds: { readonly id: string; readonly key: string | null }[] = [];
  const repoKeys = new Map<QueueLine, string | null>(
    taken.map(l => [l, repoKey(resolveRepo(queue, l))]),
  );
  // answered waits come back first, before any pending line: by priority, then the longest wait
  const waitingLeft: string[] = [];
  const answered = awaiting
    .filter(l => l.humanWait?.answered !== undefined)
    .sort(
      (a, b) =>
        priorityRank(a) - priorityRank(b) ||
        (a.humanWait?.since ?? "").localeCompare(b.humanWait?.since ?? "") ||
        a.index - b.index,
    );
  for (const l of opts.only === undefined ? answered : []) {
    const w = l.humanWait as HumanWaitRecord;
    const ordinary =
      queue.batchSize > 0 && (opts.ignoreWindow === true || count() < queue.batchSize);
    const inReserve = !ordinary && reserveOpen();
    if (!ordinary && !inReserve) {
      waitingLeft.push(`${l.id} (answered ${w.route ?? "?"}, resumes first)`);
      continue;
    }
    const repo = resolveRepo(queue, l) ?? "";
    const workflow = repo === "" ? undefined : effectiveWorkflow(queue, l, repo);
    const difficulty = difficultyOf(l) ?? undefined;
    const priority = priorityOf(l);
    const executor = executorOf(queue, l);
    admitted.push({
      id: l.id,
      model: l.meta.model ?? "opus",
      effort: l.meta.effort ?? "-",
      repo,
      ...(workflow ? { workflow } : {}),
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(executor !== undefined ? { executor } : {}),
      kind: kindOf(l) ?? "feature",
      ...(priority !== null && priority !== "normal" ? { priority } : {}),
      resume: w.session,
      ...(inReserve ? { reserve: true as const } : {}),
      text: l.text,
    });
    if (isResultBack(l)) landing++;
  }
  for (const l of [...awaiting].sort((a, b) =>
    (a.humanWait?.since ?? "").localeCompare(b.humanWait?.since ?? ""),
  ))
    if (l.humanWait?.answered === undefined)
      waitingLeft.push(`${l.id} (since ${l.humanWait?.since ?? "?"})`);
  const stalled = new Set<string>();
  const ignoredIn = ignoredByRepo(
    queue,
    opts.only === undefined ? queue.lines.filter(l => l.status === "pending") : [],
    stalled,
  );
  const merges = mergesByRepo(queue, stalled);
  const unionSkipped = new Set<string>();
  const order = [...queue.lines].sort(admissionOrder);
  for (const l of order) {
    if (l.status !== "pending") continue;
    // `only`: a hand mark asks about one line; the window, a pause and parent-run are not its concern.
    if (opts.only !== undefined && l.id !== opts.only) continue;
    const hand = opts.only !== undefined;
    const parentModel = (l.meta.model ?? "").startsWith("—");
    if (!hand && opts.parentRun !== undefined) {
      const touchRepo = ignoredIn.size > 0 ? resolveRepo(queue, l) : null;
      if (parentModel || (touchRepo !== null && ignoredTouch(l, ignoredIn.get(touchRepo)) !== null))
        opts.parentRun.add(l.id);
    }
    let why: string | null = null;
    let repo: string | null = null;
    let block: PickBlock | undefined;
    // above the ordinary window: a reserve slot takes an `urgent` line or a returned result, every other rule applying unchanged
    // a dead after: is counted whatever else keeps the line out (a full window, a pause)
    const afterBlock = blockedBy(l, byId, queue.archived);
    if (afterBlock !== null && afterBlock.dead.length > 0)
      deadAfter.push({ id: l.id, dead: afterBlock.dead });
    // a line that fits both windows goes to the cloud: that window exists to leave this machine's slots to the lines that need them
    const cloudNo = cloudWhy(l);
    const viaCloud = cloudNo === null;
    const above = !hand && opts.ignoreWindow !== true && !viaCloud && count() >= queue.batchSize;
    const back = isResultBack(l);
    if (back && !hand) returned.push(l.id);
    const urgent = priorityOf(l) === "urgent";
    const viaReserve = above && reserveOpen() && (urgent || back);
    // an urgent result is the owner's own override of the bound
    const landsFull =
      back && !urgent && !hand && opts.ignoreWindow !== true && landing >= landsAtOnce;
    if (!hand && opts.ignoreWindow !== true && !viaCloud && queue.batchSize === 0 && reserve === 0)
      why = "paused (batch_size 0)";
    else if (landsFull) why = LANDS_WAIT;
    else if (above && !viaReserve) why = reserveOpen() ? RESERVE_WHY : "window full";
    else if (!hand && parentModel) why = "parent-run (model —)";
    else if (l.paused) why = "parked";
    else {
      const after = afterBlock;
      if (after !== null) {
        why = `after: ${after.why}`;
        block = {
          after: after.ids,
          stuck: after.stuck,
          ...(after.dead.length > 0 ? { dead: after.dead } : {}),
        };
      } else {
        repo = resolveRepo(queue, l);
        if (repo === null) why = `repo: "${l.meta.repo}" resolves to no directory`;
        else if (workflowOf(l) === null)
          why = `workflow: "${l.meta.workflow}" is not a workflow name`;
        else if (difficultyOf(l) === null) why = difficultyError(l.meta.difficulty);
        else if (kindOf(l) === null) why = kindError(l);
        else if (priorityOf(l) === null)
          why = `priority: "${l.meta.priority}" is not one of ${PRIORITIES.join(", ")}`;
        else if (!hand) {
          const ign = ignoredTouch(l, ignoredIn.get(repo));
          if (ign !== null) why = `parent-run (touches ${ign} is git-ignored in its repo)`;
        }
      }
      if (why === null) {
        const key = repoKey(repo);
        const brk = taken.find(breakingOf);
        if (brk !== undefined) {
          why = `breaking ${brk.id} runs alone`;
          block = { after: [], stuck: false, against: { how: "runs-alone", id: brk.id } };
        } else if (breakingOf(l) && taken.length > 0) {
          why = `breaking: window not empty (${taken[0]?.id})`;
          block = {
            after: [],
            stuck: false,
            against: { how: "window-not-empty", id: taken[0]?.id ?? "" },
          };
        }
        const held = hand ? undefined : holds.find(h => sameRepoKey(key, h.key));
        if (held !== undefined && why === null) {
          why = `held for exclusive ${held.id}`;
          block = { after: [], stuck: false, against: { how: "hold", id: held.id } };
        }
        let overlapped = false;
        for (const t of why === null ? claimsAmong(taken) : []) {
          const c = conflict(
            l,
            t,
            queue.overlap,
            key,
            repoKeys.get(t) ?? null,
            merges,
            unionSkipped,
          );
          if (c !== null) {
            why = `overlaps ${blockerText(t, c.reason)}`;
            block = {
              after: [],
              stuck: false,
              against: {
                how: "overlap",
                id: t.id,
                ...(c.touch !== undefined ? { touch: c.touch } : {}),
              },
            };
            overlapped = true;
            break;
          }
        }
        if (
          overlapped &&
          holdOn &&
          !hand &&
          exclusiveOf(l) &&
          taken.some(r => sameRepoKey(key, repoKeys.get(r) ?? null))
        ) {
          holds.push({ id: l.id, key });
          for (const a of [...admitted, ...cloudAdmitted]) {
            const al = byId.get(a.id);
            if (al !== undefined && sameRepoKey(key, repoKeys.get(al) ?? null))
              overtakes.push(
                `${a.id} (${prio(al)}) admitted ahead of exclusive ${l.id} (${prio(l)})`,
              );
          }
        }
      }
    }
    if (why === null && repo !== null) {
      const workflow = effectiveWorkflow(queue, l, repo);
      const difficulty = difficultyOf(l) ?? undefined;
      const priority = priorityOf(l);
      const kind = kindOf(l) ?? "feature";
      const sweep = sweepOf(l) ?? undefined;
      const executor = executorOf(queue, l);
      (viaCloud ? cloudAdmitted : admitted).push({
        id: l.id,
        model: l.meta.model ?? "opus",
        effort: l.meta.effort ?? "-",
        repo,
        ...(workflow ? { workflow } : {}),
        ...(difficulty !== undefined ? { difficulty } : {}),
        ...(executor !== undefined ? { executor } : {}),
        kind,
        ...(priority !== null && priority !== "normal" ? { priority } : {}),
        ...(sweep !== undefined ? { sweep } : {}),
        ...(viaReserve ? { reserve: true as const } : {}),
        text: l.text,
      });
      taken.push(l);
      repoKeys.set(l, repoKey(repo));
      if (back) landing++;
    } else {
      reasons.push({ id: l.id, why: why ?? "?", index: l.index });
      if (block !== undefined) opts.blocks?.set(l.id, block);
    }
    if (cloudNo !== null || why !== null)
      cloudReasons.push({ id: l.id, why: cloudNo ?? why ?? "?", index: l.index });
  }
  const gateHints = [...admitted, ...cloudAdmitted].flatMap(a => {
    const line = byId.get(a.id);
    const phrase = line === undefined ? null : humanGateHint(line);
    return line === undefined || phrase === null ? [] : [gateHintNote(line, phrase)];
  });
  const outsideTouches = claimsAmong(taken.filter(holdsClaim)).flatMap(l =>
    l.outside === undefined ? [] : [{ id: l.id, files: l.outside }],
  );
  const code: PickCode =
    admitted.length > 0
      ? QUEUE_EXIT.ADMITTED
      : running.length > 0 || awaiting.length > 0 || cloudAdmitted.length > 0
        ? QUEUE_EXIT.WAIT
        : heldByWindow(queue, opts)
          ? QUEUE_EXIT.PAUSED
          : QUEUE_EXIT.DONE;
  const inFileOrder = (rs: readonly { id: string; why: string; index: number }[]) =>
    [...rs].sort((a, b) => a.index - b.index).map(({ id, why }) => ({ id, why }));
  const cloud: CloudPick | undefined =
    queue.cloudSlots === undefined && inCloud.length === 0
      ? undefined
      : {
          ...(queue.cloudSlots !== undefined ? { slots: queue.cloudSlots } : {}),
          running: inCloud.map(l => l.id),
          admitted: cloudAdmitted,
          reasons: cloudSlots === undefined ? [] : inFileOrder(cloudReasons),
          ...(byDefault?.error !== undefined ? { settingsError: byDefault.error } : {}),
        };
  return {
    file: queue.file,
    code,
    batchSize: queue.batchSize,
    ...(queue.reserveSlots > 0 ? { reserveSlots: queue.reserveSlots } : {}),
    batchComment: queue.batchComment,
    running: here.map(l => l.id),
    pending: queue.lines.filter(l => l.status === "pending").length,
    admitted,
    ...(cloud !== undefined ? { cloud } : {}),
    ...(overtakes.length > 0 ? { overtakes } : {}),
    ...(waitingLeft.length > 0 ? { awaiting: waitingLeft } : {}),
    ...(gateHints.length > 0 ? { gateHints } : {}),
    ...(deadAfter.length > 0 ? { deadAfter } : {}),
    ...(unionSkipped.size > 0 ? { unionIgnored: [...unionSkipped].sort() } : {}),
    ...(stalled.size > 0 ? { probeStalls: [...stalled].sort() } : {}),
    ...(outsideTouches.length > 0 ? { outsideTouches } : {}),
    ...(returned.length > 0 ? { returned } : {}),
    reasons: inFileOrder(reasons),
    unknownKeys: queue.lines
      .filter(l => l.unknownKeys.length > 0)
      .map(l => ({ id: l.id, keys: l.unknownKeys })),
  };
}

/**
 * Window 0 keeps out a line an open window would admit: the run is paused, whatever the reserve is, not
 * finished. Lines another rule keeps out too (parked, `after:`, parent-run) leave it finished.
 */
function heldByWindow(queue: Queue, opts: PickOpts): boolean {
  if (queue.batchSize !== 0 || opts.only !== undefined || opts.ignoreWindow === true) return false;
  return admissionPass(queue, { ignoreWindow: true }).admitted.length > 0;
}

/** Minutes an urgent or high line may be skipped for overlap before the pick alerts, unless the header says. */
export const STARVED_AFTER_DEFAULT_MIN = 60;

/** The header's `starved_after: N` (a whole number of minutes ≥ 1); absent = `STARVED_AFTER_DEFAULT_MIN`. */
export function starvedAfter(queue: Queue): number | undefined {
  const raw = queue.header.starved_after?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw))
    throw new QueueError(
      `${queue.file}: starved_after: "${raw}" is not a whole number of minutes (1 or more)`,
    );
  return Number(raw);
}

const isStarvable = (l: QueueLine): boolean => {
  const p = priorityOf(l);
  return p === "urgent" || p === "high";
};

/**
 * Those of `lines` (pending) that only an overlap keeps out of a pick, each with every claim it overlaps.
 * The window is not asked (a line that overlaps cannot use a free slot either); a paused queue starves nothing.
 */
function overlapBlocked(queue: Queue, lines: readonly QueueLine[]): Map<string, string> {
  return withPlanReads(() => blockedByClaims(queue, lines));
}

function blockedByClaims(queue: Queue, lines: readonly QueueLine[]): Map<string, string> {
  const out = new Map<string, string>();
  if (lines.length === 0 || (queue.batchSize === 0 && queue.reserveSlots === 0)) return out;
  const taken = queue.lines.filter(l => l.status === "running" || l.status === "awaiting");
  // a breaking line runs alone: what it keeps out waits for it, whatever either touches
  if (taken.some(breakingOf)) return out;
  const claims = claimsAmong(taken).map(t => ({ t, key: repoKey(resolveRepo(queue, t)) }));
  if (claims.length === 0) return out;
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  const ignored = ignoredByRepo(queue, lines);
  const merges = mergesByRepo(queue);
  for (const l of lines) {
    // any other refusal stands on its own: such a line is not skipped for overlap
    if (l.paused || (l.meta.model ?? "").startsWith("—") || breakingOf(l)) continue;
    if (workflowOf(l) === null || difficultyOf(l) === null) continue;
    if (kindOf(l) === null || priorityOf(l) === null) continue;
    if (blockedBy(l, byId, queue.archived) !== null) continue;
    const repo = resolveRepo(queue, l);
    if (repo === null || ignoredTouch(l, ignored.get(repo)) !== null) continue;
    const key = repoKey(repo);
    const hits = claims.flatMap(c => {
      const hit = conflict(l, c.t, queue.overlap, key, c.key, merges);
      return hit === null ? [] : [blockerText(c.t, hit.reason)];
    });
    if (hits.length > 0) out.set(l.id, `overlaps ${hits.join(" and ")}`);
  }
  return out;
}

/** The `overlap_since:` writes `queue` is due: a time for an urgent or high line newly skipped for overlap, null to drop a stale one. */
function skipMarks(queue: Queue, now: Date): Map<string, string | null> {
  const skipped = overlapBlocked(
    queue,
    queue.lines.filter(l => l.status === "pending" && isStarvable(l)),
  );
  const out = new Map<string, string | null>();
  for (const l of queue.lines) {
    const has = l.meta.overlap_since !== undefined;
    if (skipped.has(l.id) && !has) out.set(l.id, now.toISOString());
    else if (!skipped.has(l.id) && has) out.set(l.id, null);
  }
  return out;
}

function applySkipMarks(
  e: Editable,
  lines: readonly QueueLine[],
  marks: ReadonlyMap<string, string | null>,
): void {
  for (const l of lines) {
    const since = marks.get(l.id);
    if (since === undefined) continue;
    if (since === null) taskNode(e, l).delete("overlap_since");
    else setOrdered(e, taskNode(e, l), "overlap_since", since);
  }
}

/** Writes the `overlap_since:` marks under the lock when they differ: a line no pick has weighed yet is timed too. */
export async function refreshSkipMarks(file: string): Promise<void> {
  if (skipMarks(readQueue(file), new Date()).size === 0) return;
  await writing(
    file,
    e => {
      const marks = skipMarks(e.queue, new Date());
      applySkipMarks(e, e.queue.lines, marks);
      return marks.size;
    },
    undefined,
    size => size === 0,
  );
}

/** A starved line: `key` names the episode (its mark, who waits), `text` what the parent reads. */
export interface Starved {
  readonly id: string;
  readonly key: string;
  readonly text: string;
}

/**
 * The pending lines the parent must hear of: an urgent or high one skipped for overlap for `starved_after:` minutes,
 * and any line a running session waits on (`waited`: line id → the waiters) that the pick cannot admit.
 */
export function starvedLines(
  queue: Queue,
  now: number,
  waited: ReadonlyMap<string, readonly string[]> = new Map(),
): Starved[] {
  const limit = (starvedAfter(queue) ?? STARVED_AFTER_DEFAULT_MIN) * 60_000;
  const skippedFor = (l: QueueLine): number => now - Date.parse(l.meta.overlap_since ?? "");
  const overdue = (l: QueueLine): boolean => isStarvable(l) && skippedFor(l) >= limit;
  const asked = queue.lines.filter(l => l.status === "pending" && (overdue(l) || waited.has(l.id)));
  const blocked = overlapBlocked(queue, asked);
  // the ordinary pick's own refusals, window included: a holder may occupy the slot its awaited line needs
  let refused: ReadonlyMap<string, string> | undefined;
  const refusal = (l: QueueLine): string | undefined => {
    if ((l.meta.model ?? "").startsWith("—")) return "parent-run (model —)";
    refused ??= new Map(planPick(queue).reasons.map(r => [r.id, r.why]));
    return refused.get(l.id);
  };
  return asked.flatMap(l => {
    const who = waited.get(l.id);
    const overlap = blocked.get(l.id);
    const why = overlap ?? (who === undefined ? undefined : refusal(l));
    if (why === undefined) return [];
    const long = overlap !== undefined && overdue(l);
    const skipped = long
      ? `, skipped for overlap for ${formatSeconds(Math.floor(skippedFor(l) / 1000))}`
      : "";
    const waiting = who === undefined ? "" : `, waited on by ${who.join(", ")}`;
    return [
      {
        id: l.id,
        key: `${l.id}:${long ? l.meta.overlap_since : ""}:${(who ?? []).join(",")}`,
        text: `task=${l.id} priority=${priorityOf(l) ?? "normal"} the pick cannot admit it: ${why}${skipped}${waiting}. End what keeps it out (answer it, narrow a touches:, widen the window) or end the wait`,
      },
    ];
  });
}

export interface QueueLineView {
  readonly id: string;
  readonly status: Status;
  readonly difficulty?: string;
  /** The line's kind, `feature` when it has none. */
  readonly kind: Kind;
  /** The kind's glyph (`kindMark`), the one the dashboard's views and the plan pane draw after the difficulty bar. */
  readonly mark: string;
  /** The line's workflow, else the header's, else the available research default; absent = the dispatcher's default. */
  readonly workflow?: string;
  readonly model?: string;
  readonly after?: string;
  /** The queue ids `after` names, as the picker resolves them. */
  readonly afterIds: readonly string[];
  readonly exclusive: boolean;
  readonly paused: boolean;
  /** `cloud` on a running line the cloud window holds; absent on every other line. */
  readonly window?: typeof CLOUD_WINDOW;
  /** With `window`: when its cloud session was asked for, which names the run (`cloud-status.ts`). */
  readonly cloudStarted?: string;
  /** With `window`: the link of the cloud session that runs the line. */
  readonly cloudSession?: string;
  /** With `window`: why no cloud session is started for the line yet, or why a late one's result cannot be read. */
  readonly cloudWait?: string;
  readonly owner?: string;
  /** The line's `sweep:` command, when it has one. */
  readonly sweep?: string;
  /** The line's `on_end_tell_parent:` text: the step the parent owes when the line ends (done or failed). */
  readonly onEndTellParent?: string;
  readonly touches?: string;
  readonly notes: number;
  /** The date of the task's last note (a land writes one), when it has one. */
  readonly lastNoteDate?: string;
  /** The first line of the task's last note (a failed mark writes its reason there), when it has one. */
  readonly lastNote?: string;
  /** The commit the line landed as, read from its notes (`landedShaOf`): a land of a line with `repo:` set is in that repo, whose commits carry no `Slice:` trailer, so the plan pane's Landed row has no other source. */
  readonly landedSha?: string;
  /** The day (`YYYY-MM-DD`) `queue_mark` moved the line to done, failed or dropped, when it recorded one. */
  readonly ended?: string;
  /** The day (`YYYY-MM-DD`) `wf-queue --restore` brought the line back from the archive; the auto-archive counts its age from the later of this and `ended`. */
  readonly restored?: string;
  /** The ISO time `queue_add` / `wf-queue --add` wrote the line; absent on a line from before the record. */
  readonly added?: string;
  /** HEAD of the line's repo when its text, touches, owner, sweep or repo was last written (`queue_add` / `queue_edit`); absent on an older line or outside git. */
  readonly base?: string;
  /** The short hash of that text, touches, owner and sweep (`lineTextHash`); absent on an older line. */
  readonly textHash?: string;
  /** The line's `human_gate:` kind: it lands only after its task passed a human wait. */
  readonly humanGate?: string;
  /** When the task passed its human wait (`human_passed:`). */
  readonly humanPassed?: string;
  /** An `awaiting` line's wait: the question, what to show, since when, and the answer once recorded. */
  readonly humanWait?: HumanWaitRecord;
  readonly text: string;
  /** Pending lines only: `ready`, or the picker's own reason (window ignored). */
  readonly reason?: string;
  /** Pending lines the picker keeps out: the short tail a Next row draws (`waits: <id> (overlap)`, `after: <id> (running)`, `parked`, `breaking`), cut from the same refusal as `reason` (`waitTail`). */
  readonly wait?: string;
  /** A ready line's place in the picker's order (priority, then file order). */
  readonly pickOrder?: number;
  /**
   * A pending line's place in the pick after running lines end and ready lines are admitted.
   * Absent on ready lines and lines still blocked in that pass.
   */
  readonly unblockOrder?: number;
  /** A pending line's place among the pending lines in the picker's visiting order (priority, then file order), whatever keeps it out now: the top of the waiting ones is the line that goes next once its wait clears. */
  readonly admitOrder?: number;
  /** Set when not `normal`. */
  readonly priority?: Priority;
}

const prioOf = (l: QueueLine): Priority | undefined => {
  const p = priorityOf(l);
  return p === null || p === "normal" ? undefined : p;
};

const lastNoteOf = (l: QueueLine): { lastNote?: string } => {
  const first = (l.notes.at(-1)?.text ?? "").trim().split("\n")[0]?.trim() ?? "";
  return first === "" ? {} : { lastNote: first };
};

/** The commit a `landed <sha>` note names (the mark's note of a land, any case; a trailing `YYYY-MM-DD;` detail follows it in some queues): the latest such note of the line, else none. */
export function landedShaOf(l: QueueLine): string | undefined {
  for (const n of [...l.notes].reverse()) {
    const m = /^landed\s+([0-9a-f]{7,40})\b/i.exec(n.text.trim());
    if (m !== null) return (m[1] ?? "").toLowerCase();
  }
  return undefined;
}

/** Preview the next pick after running lines finish, keeping the ready lines' admission claims. */
function unblockedByRunning(
  queue: Queue,
  ready: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> {
  if (
    (queue.batchSize === 0 && queue.reserveSlots === 0) ||
    !queue.lines.some(l => l.status === "running")
  )
    return new Map();
  const after = planPick(
    {
      ...queue,
      lines: queue.lines.map(l => {
        if (l.status === "running") return { ...l, status: "done" };
        if (ready.has(l.id)) return { ...l, status: "running" };
        return l;
      }),
    },
    { ignoreWindow: true },
  );
  return new Map(after.admitted.filter(a => a.resume === undefined).map((a, i) => [a.id, i]));
}

/** `effectiveWorkflow` of a line whose repo and workflow read; undefined otherwise. */
function workflowView(queue: Queue, line: QueueLine): string | undefined {
  const repo = resolveRepo(queue, line);
  return repo === null || workflowOf(line) === null
    ? undefined
    : effectiveWorkflow(queue, line, repo);
}

/** One blocker from the picker refusal for the live pane's Next preview. */
function nextWait(
  why: string,
  block: PickBlock | undefined,
  byId: ReadonlyMap<string, QueueLine>,
): string {
  if (why === RESERVE_WHY) return "paused";
  const dependency = block?.after[0];
  if (dependency !== undefined) {
    const status = byId.get(dependency)?.status;
    if (status !== undefined) {
      return `after ${dependency} (${status === "awaiting" ? "awaiting you" : status})`;
    }
  }
  const against = block?.against;
  if (against?.how === "overlap") {
    const detail = why.slice(`overlaps ${against.id} (`.length, -1);
    return `overlap ${against.id}: ${against.touch ?? detail}`;
  }
  return waitTail(why, against);
}

/** Every line of a queue with, for each pending one, the picker's reason evaluated without the window. */
export function describeQueue(queue: Queue): ReturnType<typeof queueView> {
  return withPlanReads(() => queueView(queue));
}

function queueView(queue: Queue): {
  readonly file: string;
  readonly batchSize: number;
  readonly windowWakePending?: true;
  /** The header's `reserve_slots:`, set only when above 0. */
  readonly reserveSlots?: number;
  /** The header's `cloud_slots:` (0 = paused), set only when the header has the key. */
  readonly cloudSlots?: number;
  /** The header's `land_branch:` (the branch the queue's lands target), set only when the header names one. */
  readonly landBranch?: string;
  /** The ids moved to the queue's archive (`<queue>.archive.yaml`), set only when there are some: a land inside the plan pane's window can be of an archived line. */
  readonly archivedIds?: readonly string[];
  /** Unparked pending lines in picker order, excluding parent-run lines, with at most one short blocker each. */
  readonly next: readonly { id: string; wait?: string }[];
  readonly lines: readonly QueueLineView[];
} {
  const blocks = new Map<string, PickBlock>();
  const parentRun = new Set<string>();
  const plan = planPick(queue, { ignoreWindow: true, blocks, parentRun });
  const landBranch = queue.header.land_branch?.trim() ?? "";
  const why = new Map(plan.reasons.map(r => [r.id, r.why]));
  const fresh = plan.admitted.filter(a => a.resume === undefined);
  const ready = new Map(fresh.map((a, i) => [a.id, i]));
  const unblock = unblockedByRunning(queue, ready);
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  const pending = queue.lines.filter(l => l.status === "pending").sort(admissionOrder);
  const admit = new Map(pending.map((l, i) => [l.id, i]));
  const next = pending
    .filter(l => !l.paused && !parentRun.has(l.id))
    .map(l => {
      const refusal = why.get(l.id);
      if (refusal !== undefined)
        return { id: l.id, wait: nextWait(refusal, blocks.get(l.id), byId) };
      // a ready returned result says why it stands before lines of a higher priority
      return isResultBack(l) ? { id: l.id, wait: LANDS_HERE } : { id: l.id };
    });
  return {
    file: queue.file,
    batchSize: queue.batchSize,
    ...(pendingWindowWake(queue) ? { windowWakePending: true as const } : {}),
    ...(queue.reserveSlots > 0 ? { reserveSlots: queue.reserveSlots } : {}),
    ...(queue.cloudSlots !== undefined ? { cloudSlots: queue.cloudSlots } : {}),
    ...(landBranch !== "" ? { landBranch } : {}),
    ...(queue.archived.size > 0 ? { archivedIds: [...queue.archived.keys()] } : {}),
    next,
    lines: queue.lines.map(l => ({
      id: l.id,
      afterIds: afterIdsOf(l.meta.after, byId),
      status: l.status,
      ...(l.meta.difficulty !== undefined ? { difficulty: l.meta.difficulty } : {}),
      kind: kindOf(l) ?? "feature",
      mark: kindMark({ kind: kindOf(l) }),
      ...(workflowView(queue, l) !== undefined ? { workflow: workflowView(queue, l) } : {}),
      ...(l.meta.model !== undefined ? { model: l.meta.model } : {}),
      ...(l.meta.after !== undefined ? { after: l.meta.after } : {}),
      ...(l.meta.owner !== undefined ? { owner: l.meta.owner } : {}),
      ...(l.meta.sweep !== undefined ? { sweep: l.meta.sweep } : {}),
      ...(owedTextOf(l) !== null ? { onEndTellParent: owedTextOf(l) ?? "" } : {}),
      ...(l.meta.touches !== undefined ? { touches: l.meta.touches } : {}),
      exclusive: exclusiveOf(l),
      paused: l.paused,
      ...(inCloudWindow(l)
        ? {
            window: CLOUD_WINDOW,
            ...(l.meta.cloud_started !== undefined ? { cloudStarted: l.meta.cloud_started } : {}),
            // the one check of the link: the pane and the dashboard draw what stands here
            ...(CLOUD_SESSION_LINK.test(l.meta.cloud_session ?? "")
              ? { cloudSession: l.meta.cloud_session }
              : {}),
            ...(l.meta.cloud_wait !== undefined ? { cloudWait: l.meta.cloud_wait } : {}),
          }
        : {}),
      notes: l.notes.length,
      ...(l.notes.at(-1)?.date !== undefined ? { lastNoteDate: l.notes.at(-1)?.date } : {}),
      ...lastNoteOf(l),
      ...(landedShaOf(l) !== undefined ? { landedSha: landedShaOf(l) } : {}),
      ...(l.meta.ended !== undefined ? { ended: l.meta.ended } : {}),
      ...(l.meta.restored !== undefined ? { restored: l.meta.restored } : {}),
      ...(l.meta.added !== undefined ? { added: l.meta.added } : {}),
      ...(l.meta.base !== undefined ? { base: l.meta.base } : {}),
      ...(l.meta.text_hash !== undefined ? { textHash: l.meta.text_hash } : {}),
      ...(l.meta.human_gate !== undefined ? { humanGate: l.meta.human_gate } : {}),
      ...(l.meta.human_passed !== undefined ? { humanPassed: l.meta.human_passed } : {}),
      ...(l.humanWait !== undefined ? { humanWait: l.humanWait } : {}),
      text: l.text,
      ...(l.status === "pending"
        ? { reason: ready.has(l.id) ? "ready" : (why.get(l.id) ?? "?") }
        : {}),
      ...(l.status === "pending" && !ready.has(l.id)
        ? { wait: waitTail(why.get(l.id) ?? "?", blocks.get(l.id)?.against) }
        : {}),
      ...(ready.has(l.id) ? { pickOrder: ready.get(l.id) } : {}),
      ...(unblock.has(l.id) ? { unblockOrder: unblock.get(l.id) } : {}),
      ...(admit.has(l.id) ? { admitOrder: admit.get(l.id) } : {}),
      ...(prioOf(l) !== undefined ? { priority: prioOf(l) } : {}),
    })),
  };
}

/** The queue name a `queue:` argument may carry: one file-name stem, no path. */
const QUEUE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The queue file a tool or `wf-queue` call means. `file` (a full path) wins; else `queue` names
 * `.claude/batch/<queue>.yaml`, and neither names the project's default `.claude/batch/queue.yaml` —
 * the project being the git root of `cwd` (a linked worktree resolves to its main checkout).
 */
export function resolveQueueFile(
  sel: { readonly file?: string; readonly queue?: string },
  cwd: string = process.cwd(),
): string {
  if (sel.file !== undefined) {
    if (sel.queue !== undefined) throw new QueueError("give `file` or `queue`, not both");
    return path.resolve(cwd, sel.file);
  }
  const name = sel.queue ?? "queue";
  if (!QUEUE_NAME_RE.test(name))
    throw new QueueError(`refused queue name "${name}" (a file-name stem, no path)`);
  // A name is the stem: "q.yaml" would resolve to q.yaml.yaml and queue_add would create it.
  const ext = /\.(ya?ml|md)$/i.exec(name);
  if (ext)
    throw new QueueError(
      `refused queue name "${name}" (the stem without .${ext[1]}: "${name.slice(0, ext.index)}")`,
    );
  return path.join(projectRoot(cwd), ".claude", "batch", `${name}.yaml`);
}

function readText(file: string): { abs: string; text: string } {
  const abs = path.resolve(file);
  try {
    return { abs, text: fs.readFileSync(abs, "utf8") };
  } catch (err) {
    throw new QueueError(`${abs}: ${(err as NodeJS.ErrnoException).code ?? String(err)}`);
  }
}

/** The last parse of each queue file `readQueue` read. */
const lastParse = new Map<string, Queue>();

/**
 * The queue of `file`, read now; parsed only when its text or its archive changed since the last read. A large queue
 * takes long to parse and a server asks for it on every pane poll and watchdog step. Callers share the `Queue`: it is
 * read-only.
 */
export function readQueue(file: string): Queue {
  const { abs, text } = readText(file);
  const archived = archivedStatuses(abs);
  const last = lastParse.get(abs);
  if (last?.source === text && last.archived === archived) return last;
  const queue = parseQueue(text, abs, archived);
  lastParse.set(abs, queue);
  return queue;
}

/** The archive beside a queue: `queue.yaml` → `queue.archive.yaml`. */
export function archivePath(file: string): string {
  const abs = path.resolve(file);
  return /\.ya?ml$/i.test(abs) ? abs.replace(/\.(ya?ml)$/i, ".archive.$1") : `${abs}.archive.yaml`;
}

const archiveCache = new Map<
  string,
  { readonly stamp: string; readonly ids: ReadonlyMap<string, Status> }
>();

/** One object, so that two reads of a queue with no archive compare equal. */
const NO_ARCHIVE: ReadonlyMap<string, Status> = new Map();

/** id → status of every line in the queue's archive (empty when there is none); re-read only when the file changed. */
function archivedStatuses(file: string): ReadonlyMap<string, Status> {
  const arch = archivePath(file);
  let st: fs.Stats;
  try {
    st = fs.statSync(arch);
  } catch {
    return NO_ARCHIVE;
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const hit = archiveCache.get(arch);
  if (hit?.stamp === stamp) return hit.ids;
  let doc: unknown;
  try {
    doc = YAML.parse(fs.readFileSync(arch, "utf8"));
  } catch (err) {
    throw new QueueError(`${arch}: not YAML: ${(err as Error).message}`);
  }
  const tasks = (doc as { tasks?: unknown } | null)?.tasks ?? [];
  if (!Array.isArray(tasks)) throw new QueueError(`${arch}: tasks: is a list`);
  const ids = new Map<string, Status>();
  tasks.forEach((t, i) => {
    const l = parseTask(t, i, arch);
    ids.set(l.id, l.status);
  });
  archiveCache.set(arch, { stamp, ids });
  return ids;
}

const REPLAN_TRIES = 5;

/**
 * Writes `text` over the queue only while the file still reads as `queue` did: a hand edit made
 * since the read (outside the lock) is never overwritten — false, and the caller plans again.
 */
function writeText(queue: Queue, text: string): boolean {
  if (fs.readFileSync(queue.file, "utf8") !== queue.source) return false;
  const tmp = `${queue.file}.wf-queue.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, queue.file);
  return true;
}

/** `attempt` until it writes (true) or needs no write (a result); a queue that keeps changing is an error. */
function replanning<T>(file: string, attempt: () => T | false): T {
  for (let i = 0; i < REPLAN_TRIES; i++) {
    const r = attempt();
    if (r !== false) return r;
  }
  throw new QueueError(`${file} changed under every one of ${REPLAN_TRIES} writes`);
}

/**
 * Exclusive lock beside the queue: the directory `<file>.lock` (mkdir is atomic across
 * processes), so every writer of one queue excludes the others.
 */
export async function withQueueLock<T>(file: string, fn: () => T): Promise<T> {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new QueueError(`${abs}: not found`);
  let release: (() => Promise<void>) | undefined;
  try {
    try {
      release = await lockfile.lock(abs, {
        stale: LOCK_STALE_MS,
        retries: LOCK_RETRIES,
        realpath: false,
      });
    } catch (err) {
      throw new QueueError(
        `${abs}.lock is held — another pick is writing the queue (${String(err)})`,
      );
    }
    return fn();
  } finally {
    if (release) await release();
  }
}

/** The editable form of a read queue: its document, and the `tasks:` list (made block-style). */
interface Editable {
  readonly queue: Queue;
  readonly doc: Document;
  readonly tasks: YAMLSeq;
}

function editable(file: string): Editable {
  const queue = readQueue(file);
  const doc = YAML.parseDocument(queue.source);
  const found: unknown = doc.get("tasks", true);
  const seq = isSeq(found) ? found : new YAMLSeq();
  if (seq !== found) doc.set("tasks", seq);
  seq.flow = false;
  return { queue, doc, tasks: seq };
}

function taskNode(e: Editable, line: QueueLine): YAMLMap {
  const node = e.tasks.items[line.index];
  if (!isMap(node)) throw new QueueError(`${line.id}: not a mapping in ${e.queue.file}`);
  return node;
}

/**
 * One write under the lock: `change` edits the document and returns the answer; the text it prints
 * must read back as a queue (and pass `check`) before it is written.
 */
function writing<T>(
  file: string,
  change: (e: Editable) => T,
  check?: (next: Queue, answer: T) => void,
  skipWrite?: (answer: T) => boolean,
): Promise<T> {
  return withQueueLock(
    file,
    () =>
      replanning(file, () => {
        const e = editable(file);
        const answer = change(e);
        if (skipWrite?.(answer)) return { answer };
        const text = e.doc.toString(YAML_OUT);
        const next = parseQueue(text, e.queue.file, e.queue.archived);
        check?.(next, answer);
        return writeText(e.queue, text) ? { answer } : false;
      }).answer,
  );
}

/** The refusal of an id the queue's archive holds: a new line may not take it. */
function archivedIdError(queue: Queue, id: string): QueueError {
  return new QueueError(`${id} is already in ${archivePath(queue.file)} (archived)`);
}

/**
 * `text` must read as a queue, and none of the lines it adds to `queue` may carry an id the archive
 * holds (a line already in both files, left by a crash, stays readable).
 */
export function refuseArchivedIds(queue: Queue, text: string): void {
  const had = new Set(queue.lines.map(l => l.id));
  for (const l of parseQueue(text, queue.file, queue.archived).lines)
    if (!had.has(l.id) && queue.archived.has(l.id)) throw archivedIdError(queue, l.id);
}

/**
 * The queue's whole text rewritten by `change` under the lock, written only while the file still
 * reads as it did (else re-read and run again); the result must read as a queue. Returns `change`'s
 * answer of the last run.
 */
export async function rewriteQueue<T>(
  file: string,
  change: (text: string) => { readonly text: string; readonly answer: T },
): Promise<T> {
  return withQueueLock(file, () =>
    replanning(file, () => {
      const queue = readQueue(file);
      const r = change(queue.source);
      refuseArchivedIds(queue, r.text);
      return writeText(queue, r.text) ? r.answer : false;
    }),
  );
}

/** The header's `archive_after_days: N` (a whole number ≥ 0); absent = no automatic archiving. */
export function archiveAfterDays(queue: Queue): number | undefined {
  const raw = queue.header.archive_after_days?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!/^\d+$/.test(raw))
    throw new QueueError(
      `${queue.file}: archive_after_days: "${raw}" is not a whole number of days`,
    );
  return Number(raw);
}

/**
 * The header's `lessons_every: N` (a whole number ≥ 1): how many lands the dispatcher agent lets pass between its LESSONS
 * messages; absent = the agent's default.
 */
export function lessonsEvery(queue: Queue): number | undefined {
  const raw = queue.header.lessons_every?.trim();
  if (raw === undefined || raw === "") return undefined;
  return parseLessonsEvery(queue.file, raw);
}

function parseLessonsEvery(file: string, raw: string): number {
  if (!/^[1-9]\d*$/.test(raw))
    throw new QueueError(
      `${file}: lessons_every: "${raw}" is not a whole number of lands (1 or more)`,
    );
  return Number(raw);
}

/** Minutes a running task session may stand STALE before the dispatcher's `collect` raises it as a NEEDS-PARENT line. */
export const STALE_TASK_AFTER_DEFAULT_MIN = 60;

/**
 * The header's `stale_task_after: N` (a whole number of minutes ≥ 1): how long a task session may stay STALE
 * before `collect` surfaces it as a NEEDS-PARENT line; absent = `STALE_TASK_AFTER_DEFAULT_MIN`.
 */
export function staleTaskAfter(queue: Queue): number | undefined {
  const raw = queue.header.stale_task_after?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9]\d*$/.test(raw))
    throw new QueueError(
      `${queue.file}: stale_task_after: "${raw}" is not a whole number of minutes (1 or more)`,
    );
  return Number(raw);
}

/**
 * The header's `agent_ping_after: N` / `agent_parent_after: N` (whole minutes ≥ 1): the silent-agent watch's
 * limits for this queue's campaign. No `agent_ping_after` = no watch unless a state sets `ping_after`.
 */
export function agentWatchAfter(queue: Queue): { ping?: number; parent?: number } {
  const minutes = (key: "agent_ping_after" | "agent_parent_after"): number | undefined => {
    const raw = queue.header[key]?.trim();
    if (raw === undefined || raw === "") return undefined;
    if (!/^[1-9]\d*$/.test(raw))
      throw new QueueError(
        `${queue.file}: ${key}: "${raw}" is not a whole number of minutes (1 or more)`,
      );
    return Number(raw);
  };
  return { ping: minutes("agent_ping_after"), parent: minutes("agent_parent_after") };
}

/**
 * Pick under the lock and mark every admitted task running; `dryRun` reads without the lock or a write.
 * With the header's `archive_after_days: N`, the done / failed / dropped lines that ended more than N days ago
 * move to the archive first, under the same lock (what `archiveQueue` moves; no line without `ended:`).
 */
export async function pickQueue(
  file: string,
  opts: { readonly dryRun?: boolean } = {},
): Promise<PickResult> {
  const started = Date.now();
  lessonsEvery(readQueue(file));
  staleTaskAfter(readQueue(file));
  agentWatchAfter(readQueue(file));
  starvedAfter(readQueue(file));
  const alerts = (queue: Queue): { starved?: string[] } => {
    const starved = starvedLines(queue, Date.now()).map(s => `STARVED: ${s.text}`);
    return starved.length > 0 ? { starved } : {};
  };
  const measured = await measureOutside(readQueue(file));
  const stalls = {
    ...(measured.stalled.length > 0 ? { outsideStalls: measured.stalled } : {}),
    ...(measured.busy.length > 0 ? { outsideBusy: measured.busy } : {}),
    ...(measured.layoutOnly.length > 0 ? { layoutOnly: measured.layoutOnly } : {}),
    ...(measured.layoutFailures.length > 0 ? { layoutFailures: measured.layoutFailures } : {}),
  };
  const measuredAt = Date.now();
  const timed = (r: PickResult): PickResult => {
    const now = Date.now();
    return now - started < probeLimits.slowPickMs
      ? r
      : { ...r, slowPick: slowPickNote(now - started, measured, now - measuredAt) };
  };
  if (opts.dryRun === true) {
    const queue = withOutside(readQueue(file), measured);
    return timed({ ...planPick(queue), ...alerts(queue), ...stalls, dryRun: true });
  }
  const picked = await withQueueLock(file, () => {
    const days = archiveAfterDays(readQueue(file));
    const archived = days === undefined ? [] : archiveLocked(file, { olderThanDays: days }).moved;
    // A due curator run joins the queue as an ordinary line, so the window, the pick and the land count it.
    const curator = curatorAdmission(readQueue(file));
    return replanning(file, () => {
      const e = editable(file);
      let queue = e.queue;
      const add = curator.line;
      if (add !== undefined && !queue.lines.some(l => l.id === add.id)) {
        const node = e.doc.createNode({
          id: add.id,
          status: "pending",
          difficulty: add.difficulty,
          priority: add.priority,
          workflow: CURATOR_WORKFLOW,
          touches: [],
          text: add.text,
        }) as YAMLMap;
        setOrdered(e, node, "added", new Date().toISOString());
        e.tasks.items.push(node);
        queue = parseQueue(e.doc.toString(YAML_OUT), queue.file, queue.archived);
      }
      const seen = withOutside(queue, measured);
      const plan = planPick(seen);
      const toCloud = new Set(plan.cloud?.admitted.map(a => a.id));
      const ids = new Set([...plan.admitted.map(a => a.id), ...toCloud]);
      // the claims as this pick leaves them: a line it admitted keeps others out from now on
      const left: Queue = {
        ...seen,
        lines: seen.lines.map(l => (ids.has(l.id) ? { ...l, status: "running" } : l)),
      };
      const marks = skipMarks(left, new Date());
      const drifted = applyOutside(e, queue, seen);
      if (ids.size > 0 || queue !== e.queue || marks.size > 0 || drifted) {
        applySkipMarks(e, queue.lines, marks);
        for (const l of queue.lines) {
          if (!ids.has(l.id)) continue;
          if (l.status === "pending") {
            const node = taskNode(e, l);
            node.set("status", "running");
            if (toCloud.has(l.id)) enterCloud(e, node);
            else leaveCloud(node);
          }
          if (l.status === "awaiting") {
            // resumed: the answer is on its session now, the wait record goes; `resumed:` starts the driver's stall clock
            const node = taskNode(e, l);
            node.set("status", "running");
            node.delete("human_wait");
            setOrdered(e, node, "resumed", new Date().toISOString());
          }
        }
        if (!writeText(e.queue, e.doc.toString(YAML_OUT))) return false;
      }
      return {
        ...plan,
        ...alerts(left),
        ...stalls,
        dryRun: false,
        ...(archived.length > 0 ? { archived } : {}),
        ...(curator.note !== undefined ? { curator: curator.note } : {}),
      };
    });
  });
  return timed(picked);
}

export interface ArchiveResult {
  readonly archive: string;
  /** The ids moved (or, on a dry run, that would move), in file order. */
  readonly moved: readonly string[];
  /** Ended lines old enough but kept: a failed or dropped line an open line's `after:` names. */
  readonly keptNamed: readonly string[];
  /** done / failed / dropped lines with no `ended:`: they stay unless `includeUnended`. */
  readonly unended: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly dryRun: boolean;
}

/** The local date `days` before `now`, `YYYY-MM-DD`. */
function daysBefore(days: number, now: Date): string {
  const d = new Date(now);
  d.setDate(d.getDate() - days);
  return today(d);
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The day a line's archive age counts from: its `ended:`, or the later `restored:` day of a line brought back from the archive; none without a dated `ended:`. */
function ageDay(meta: Readonly<Record<string, string>>): string | undefined {
  const ended = meta.ended;
  if (ended === undefined || !DAY_RE.test(ended)) return undefined;
  const restored = meta.restored;
  return restored !== undefined && DAY_RE.test(restored) && restored > ended ? restored : ended;
}

function archivePlan(
  queue: Queue,
  opts: {
    readonly olderThanDays: number;
    readonly includeUnended?: boolean;
    readonly now?: Date;
  },
): Pick<ArchiveResult, "moved" | "keptNamed" | "unended"> {
  const cutoff = daysBefore(opts.olderThanDays, opts.now ?? new Date());
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  const named = new Set<string>();
  for (const l of queue.lines)
    if (!isClosedStatus(l.status)) for (const t of afterIdsOf(l.meta.after, byId)) named.add(t);
  // a split line a line waits on is waited on through its slices, at every level of the split
  const down = [...named];
  for (let t = down.pop(); t !== undefined; t = down.pop()) {
    const l = byId.get(t);
    if (l === undefined) continue;
    for (const s of splitIntoOf(l))
      if (!named.has(s)) {
        named.add(s);
        down.push(s);
      }
  }
  const moved: string[] = [];
  const keptNamed: string[] = [];
  let unended = 0;
  for (const l of queue.lines) {
    if (!isClosedStatus(l.status)) continue;
    const kept = l.status !== "done" && named.has(l.id);
    const ended = ageDay(l.meta);
    const dated = ended !== undefined;
    if (!dated) {
      if (opts.includeUnended === true) {
        if (kept) keptNamed.push(l.id);
        else moved.push(l.id);
      } else unended++;
    } else if (ended < cutoff) {
      if (kept) keptNamed.push(l.id);
      else moved.push(l.id);
    }
  }
  return { moved, keptNamed, unended };
}

/**
 * Moves done, failed and dropped lines that ended before `olderThanDays` days ago into the queue's archive
 * (`archivePath`), appending, under the queue's lock. A line with no `ended:` stays unless
 * `includeUnended`; a failed or dropped line an open line's `after:` names stays. The archive is written first,
 * so a crash between the two writes leaves a line in both, and a re-run only removes it from the queue.
 */
export async function archiveQueue(
  file: string,
  opts: {
    readonly olderThanDays: number;
    readonly includeUnended?: boolean;
    readonly dryRun?: boolean;
    readonly now?: Date;
  },
): Promise<ArchiveResult> {
  if (!Number.isInteger(opts.olderThanDays) || opts.olderThanDays < 0)
    throw new QueueError("older-than is a whole number of days (0 or more)");
  const archive = archivePath(file);
  if (opts.dryRun === true) {
    const q = readQueue(file);
    const size = Buffer.byteLength(q.source);
    return {
      archive,
      ...archivePlan(q, opts),
      bytesBefore: size,
      bytesAfter: size,
      dryRun: true,
    };
  }
  return withQueueLock(file, () => archiveLocked(file, opts));
}

/** The archive move itself, for a caller already holding the queue's lock. */
function archiveLocked(
  file: string,
  opts: {
    readonly olderThanDays: number;
    readonly includeUnended?: boolean;
    readonly now?: Date;
  },
): ArchiveResult {
  const archive = archivePath(file);
  return replanning(file, () => {
    const e = editable(file);
    const plan = archivePlan(e.queue, opts);
    const bytesBefore = Buffer.byteLength(e.queue.source);
    if (plan.moved.length === 0)
      return {
        archive,
        ...plan,
        bytesBefore,
        bytesAfter: bytesBefore,
        dryRun: false,
      };
    const adoc = YAML.parseDocument(
      fs.existsSync(archive) ? fs.readFileSync(archive, "utf8") : "tasks: []\n",
    );
    const found: unknown = adoc.get("tasks", true);
    const aseq = isSeq(found) ? found : new YAMLSeq();
    if (aseq !== found) adoc.set("tasks", aseq);
    aseq.flow = false;
    const have = e.queue.archived;
    const out = new Set(plan.moved);
    let appended = 0;
    for (const l of e.queue.lines) {
      if (!out.has(l.id)) continue;
      const node = taskNode(e, l);
      if (!have.has(l.id)) {
        aseq.add(node);
        appended++;
        continue;
      }
      // held in both files (a crash between the writes): the queue's copy is the fresher one
      const at = aseq.items.findIndex(n => isMap(n) && String(n.get("id")) === l.id);
      const held = aseq.items[at];
      if (isMap(held) && JSON.stringify(held.toJSON()) !== JSON.stringify(node.toJSON())) {
        aseq.items[at] = node;
        appended++;
      }
    }
    const gone = new Set(e.queue.lines.filter(l => out.has(l.id)).map(l => l.index));
    for (let i = e.tasks.items.length - 1; i >= 0; i--) if (gone.has(i)) e.tasks.items.splice(i, 1);
    const text = e.doc.toString(YAML_OUT);
    const merged = new Map(have);
    for (const l of e.queue.lines) if (out.has(l.id)) merged.set(l.id, l.status);
    parseQueue(text, e.queue.file, merged);
    const archiveText = adoc.toString(YAML_OUT);
    if (appended > 0) {
      const tmp = `${archive}.wf-queue.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      if (fs.readFileSync(e.queue.file, "utf8") !== e.queue.source) return false;
      fs.writeFileSync(tmp, archiveText);
      fs.renameSync(tmp, archive);
    }
    if (!writeText(e.queue, text)) return false;
    return {
      archive,
      ...plan,
      bytesBefore,
      bytesAfter: Buffer.byteLength(text),
      dryRun: false,
    };
  });
}

export interface RestoreResult {
  readonly id: string;
  readonly status: Status;
  readonly archive: string;
  /** The line was already in the queue (a crash left it in both files): only the archive's copy went. */
  readonly inQueue: boolean;
}

/**
 * Moves one line, whole, from the queue's archive back into the queue (appended at the end), under
 * the queue's lock; its status and `ended:` stay as archived, and a done / failed / dropped line gets `restored:` (today), so the auto-archive counts its age from the restore. The queue is written first, so a crash
 * between the writes leaves the line in both files and a re-run only removes the archive's copy.
 */
export async function restoreQueue(file: string, id: string): Promise<RestoreResult> {
  const archive = archivePath(file);
  return withQueueLock(file, () =>
    replanning(file, () => {
      const e = editable(file);
      const status = e.queue.archived.get(id);
      if (status === undefined) throw new QueueError(`${id} is not in ${archive}`);
      const adoc = YAML.parseDocument(fs.readFileSync(archive, "utf8"));
      const found: unknown = adoc.get("tasks", true);
      const aseq = isSeq(found) ? found : new YAMLSeq();
      const at = aseq.items.findIndex(n => isMap(n) && String(n.get("id")) === id);
      const node = aseq.items[at];
      if (!isMap(node)) throw new QueueError(`${id} is not in ${archive}`);
      const inQueue = e.queue.lines.some(l => l.id === id);
      let text = e.queue.source;
      if (!inQueue) {
        if (isMap(node) && isClosedStatus(status)) setOrdered(e, node, "restored", today());
        e.tasks.items.push(node);
        text = e.doc.toString(YAML_OUT);
      }
      aseq.items.splice(at, 1);
      const rest = new Map(e.queue.archived);
      rest.delete(id);
      parseQueue(text, e.queue.file, rest);
      const settled = inQueue
        ? fs.readFileSync(e.queue.file, "utf8") === e.queue.source
        : writeText(e.queue, text);
      if (!settled) return false;
      const tmp = `${archive}.wf-queue.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      fs.writeFileSync(tmp, adoc.toString(YAML_OUT));
      fs.renameSync(tmp, archive);
      return { id, status, archive, inQueue };
    }),
  );
}

/** The answer of an archive: what moved, what stayed and why, and the queue's size. */
export function formatArchive(r: ArchiveResult): string {
  const lines = [
    `${r.dryRun ? "would archive" : "archived"} ${r.moved.length} line(s) → ${r.archive}`,
    `queue ${r.bytesBefore} → ${r.bytesAfter} bytes`,
  ];
  if (r.keptNamed.length > 0)
    lines.push(`kept (failed or dropped, named by an open after:): ${r.keptNamed.join(", ")}`);
  if (r.unended > 0)
    lines.push(
      `kept ${r.unended} done/failed/dropped line(s) with no ended: (--include-unended moves them)`,
    );
  return lines.join("\n");
}

export interface MarkResult {
  readonly id: string;
  readonly from: Status;
  readonly to: Status;
  /** A retry of a task with `difficulty:`: the value it had and the one written (+1, at most 10). */
  readonly difficulty?: { readonly from: number; readonly to: number };
  /** The retried line went back to the cloud window that held it: no session is started for it here. */
  readonly cloud?: true;
  /** The task's keys this server does not know (kept, ignored). */
  readonly unknownKeys?: readonly string[];
  /** `ifRunning`: the line was not `running`, so nothing was written (`from` = `to` = what it is). */
  readonly skipped?: true;
  readonly otherSession?: string;
  /** The temporary window (`queue_header` `until`) this mark ended: the header is back to what it was before. */
  readonly windowRestored?: WindowRestored;
  /** The open lines whose `after:` names the line this mark ended `failed` or `dropped` (no `split_into`): they can never be admitted. */
  readonly deadDependents?: readonly string[];
}

/** A temporary window that ended with its line's mark. */
export interface WindowRestored {
  readonly task: string;
  readonly from: number;
  readonly to: number;
  readonly reason: string;
}

/** The answer of a mark: `ID: failed → running`, plus the difficulty a retry raised and a window it ended. */
export function formatMark(r: MarkResult): string {
  if (r.skipped) return `${r.id}: still ${r.from}, nothing marked`;
  const d = r.difficulty;
  const bump = !d
    ? ""
    : d.to > d.from
      ? ` (difficulty ${d.from} → ${d.to})`
      : ` (difficulty ${d.to}: already the cap)`;
  const extra = r.unknownKeys?.length ? `\n${unknownKeyNotice(r.id, r.unknownKeys)}` : "";
  const w = r.windowRestored;
  const restored = w
    ? `\nbatch_size ${w.from} → ${w.to}${w.reason ? `  # ${w.reason}` : ""}  (the window set until ${w.task} done ends with it)`
    : "";
  const dead =
    r.deadDependents !== undefined && r.deadDependents.length > 0
      ? `\nafter: on ${r.id} can never be met (${r.to}, no split_into) by ${r.deadDependents.join(", ")}: ${DEAD_AFTER_FIX}`
      : "";
  const cloud = r.cloud === true ? " in the cloud window (start no session here)" : "";
  return `${r.id}: ${r.from} → ${r.to}${cloud}${bump}${extra}${restored}${dead}`;
}

/** Today as `YYYY-MM-DD` (local time): a note's date. */
export function today(now: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * The short hash of what a recon reads of a line: its text, touches, owner and, when it has one, its
 * sweep command (`\n`-joined, touches as the picker reads the list; a line without `sweep:` hashes as it did
 * before the key existed). Equal hashes = the brief is the one the line was written with.
 */
export function textHashOf(text: string, touches: string, owner: string, sweep = ""): string {
  const parts = [text.trim(), touches.trim(), owner.trim()];
  if (sweep.trim() !== "") parts.push(sweep.trim());
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 12);
}

/** `textHashOf` for a parsed line. */
export const lineTextHash = (line: QueueLine): string =>
  textHashOf(line.text, line.meta.touches ?? "", line.meta.owner ?? "", line.meta.sweep ?? "");

/** `textHashOf` for a task node. */
function nodeTextHash(node: YAMLMap): string {
  const o = node.toJSON() as {
    text?: unknown;
    touches?: unknown;
    owner?: unknown;
    sweep?: unknown;
  };
  const list = Array.isArray(o.touches) ? o.touches.map(str).join(", ") : str(o.touches ?? "");
  return textHashOf(str(o.text ?? ""), list, str(o.owner ?? ""), str(o.sweep ?? ""));
}

/** HEAD of the git repo `repo`, or null (no such directory, not a repo, no commit). */
function headOf(repo: string | null): string | null {
  if (repo === null) return null;
  const r = spawnSync("git", ["-C", repo, "rev-parse", "--verify", "-q", "HEAD"], {
    encoding: "utf8",
    timeout: probeLimits.timeoutMs,
    killSignal: "SIGKILL",
  });
  const sha = (r.stdout ?? "").trim();
  return r.status === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/**
 * Records where a line was written: `text_hash` of the node's text, touches, owner and sweep, and `base`,
 * HEAD of the node's repo (left out, or dropped, when that repo is not git).
 */
function stampBase(e: Editable, node: YAMLMap): void {
  setOrdered(e, node, "text_hash", nodeTextHash(node));
  const repo = node.get("repo");
  const head = headOf(repoNamed(e.queue, typeof repo === "string" ? repo : undefined));
  if (head !== null) setOrdered(e, node, "base", head);
  else if (node.has("base")) node.delete("base");
}

/** Whether `repo:` now names another directory than `was`; a re-spelling of the same repo is not a change, a name that resolves nowhere is compared as written. */
function repoChanged(queue: Queue, was: string | undefined, now: unknown): boolean {
  const next = typeof now === "string" ? now : undefined;
  const a = repoNamed(queue, was);
  const b = repoNamed(queue, next);
  return a === null || b === null ? (was?.trim() ?? "") !== (next?.trim() ?? "") : a !== b;
}

function checkNote(note: string | undefined): void {
  if (note !== undefined && note.trim() === "" && note !== "")
    throw new QueueError("a note is not blank");
}

/** Appends `{from, date, text}` to the task's `notes:` (created when absent); `date` defaults to today. */
function addNote(e: Editable, node: YAMLMap, text: string, from: string, date = today()): void {
  const found: unknown = node.get("notes", true);
  const seq = isSeq(found) ? found : new YAMLSeq();
  if (seq !== found) node.set("notes", seq);
  seq.flow = false;
  seq.add(e.doc.createNode({ from, date, text }));
}

/** Sets `k` on a task node; a new key goes where TASK_KEYS orders it among the present ones. */
function setOrdered(e: Editable, node: YAMLMap, k: string, v: unknown): void {
  if (node.has(k)) {
    node.set(k, v);
    return;
  }
  const order = TASK_KEYS.indexOf(k as (typeof TASK_KEYS)[number]);
  const at = node.items.findIndex(
    p =>
      TASK_KEYS.indexOf(
        String(isScalar(p.key) ? p.key.value : p.key) as (typeof TASK_KEYS)[number],
      ) > order,
  );
  const pair = e.doc.createPair(k, v);
  if (at < 0) node.items.push(pair);
  else node.items.splice(at, 0, pair);
}

/** Why the picker would not admit this pending line (window, pause and parent-run aside); null = it would. */
function admitRefusal(queue: Queue, id: string): string | null {
  const plan = planPick(queue, { only: id });
  return plan.reasons.find(r => r.id === id)?.why ?? null;
}

/** The cloud window takes the line, with nothing left of an earlier run of it there. */
function enterCloud(e: Editable, node: YAMLMap): void {
  for (const k of ["cloud_started", "cloud_session", "cloud_wait", "cloud_overdue"]) node.delete(k);
  setOrdered(e, node, "window", CLOUD_WINDOW);
}

/** The line is no longer the cloud window's; the link of the session it had there stays. */
function leaveCloud(node: YAMLMap): void {
  for (const k of ["window", "cloud_started", "cloud_wait", "cloud_overdue"]) node.delete(k);
}

/** Writes the task session that runs the line. A session of this machine takes the line out of the cloud window: it uses a slot here. */
function bindSession(e: Editable, node: YAMLMap, session: string): void {
  setOrdered(e, node, "claim_session", session);
  leaveCloud(node);
}

/** Bind a running line to the session that is starting it. Keep the claim across failure and retry. */
export async function claimQueueLine(file: string, id: string, session: string): Promise<void> {
  try {
    if (!readQueue(file).lines.some(line => line.id === id && line.status === "running")) return;
  } catch {
    // Workflows can carry queue context even when no readable queue is available.
    return;
  }
  await writing(
    file,
    e => {
      const line = e.queue.lines.find(l => l.id === id);
      if (
        line?.status !== "running" ||
        (line.meta.claim_session === session && !inCloudWindow(line))
      )
        return { changed: false };
      bindSession(e, taskNode(e, line), session);
      return { changed: true };
    },
    undefined,
    result => !result.changed,
  );
}

/**
 * One task's status under the lock, only from the status `to` expects; `note` goes to its `notes:`.
 * `retry` (with `running` only) restarts a failed task: failed → running, and raises its
 * `difficulty:` by one (at most 10) — the retried task's session starts a row up.
 * `dropped` closes a line by decision, from any open status or from `failed` (the re-mark of a line the parent
 * closed by decision) and with no force: it needs a `note` (the reason), writes `ended:`, and an awaiting line
 * loses its wait record.
 */
export async function markQueue(
  file: string,
  id: string,
  to: MarkTarget,
  note?: string,
  opts: {
    readonly retry?: boolean;
    readonly from?: string;
    readonly force?: string;
    /** `failed` / `released` only: a line that is not `running` is left as it is, no refusal. */
    readonly ifRunning?: boolean;
    /** A terminal mark or in-place retry by a task session. Resolve old lines while holding the lock. */
    readonly session?: { readonly id: string; readonly legacyOwner: () => string | undefined };
  } = {},
): Promise<MarkResult> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  checkNote(note);
  if (opts.ifRunning === true && to !== "failed" && to !== "released")
    throw new QueueError("if-running goes with `failed` or `released` only");
  if (opts.retry === true && to !== "running")
    throw new QueueError("retry restarts a failed task: it goes with `running` only");
  const { from, to: status }: { from: readonly Status[]; to: Status } =
    opts.retry === true ? { from: ["failed"], to: "running" } : MARK_TARGETS[to];
  if (to === "dropped" && !note?.trim())
    throw new QueueError(`${id}: dropped needs a note: the reason the line is closed by decision`);
  const change = (e: Editable): MarkResult => {
    const line = lineOf(e.queue, id);
    if (opts.session) {
      const owner = line.meta.claim_session || opts.session.legacyOwner();
      if (owner !== undefined && owner !== opts.session.id) {
        if (opts.ifRunning) return { id, from: line.status, to: line.status, otherSession: owner };
        throw new QueueError(`${id} belongs to session ${owner}: retry there`);
      }
    }
    if (opts.ifRunning === true && line.status !== "running")
      return { id, from: line.status, to: line.status, skipped: true };
    if (opts.retry === true && line.meta.split_into !== undefined)
      throw new QueueError(
        `${id} was split into ${splitIntoOf(line).join(", ")}: a retry would run it again beside its slices`,
      );
    if (opts.retry && opts.session && line.status === "running") {
      bindSession(e, taskNode(e, line), opts.session.id);
      const difficulty = difficultyOf(line);
      return {
        id,
        from: "running",
        to: "running",
        ...(typeof difficulty === "number"
          ? { difficulty: { from: difficulty, to: difficulty } }
          : {}),
      };
    }
    if (to === "dropped" && line.meta.split_into !== undefined)
      throw new QueueError(
        `${id} was split into ${splitIntoOf(line).join(", ")}: it is closed by its slices, and an after: on it follows them; drop a slice instead`,
      );
    if (!from.includes(line.status)) {
      const hint =
        line.status === "failed" && to === "running" ? " (retry: true restarts a failed task)" : "";
      throw new QueueError(`${id} is ${line.status}, expected ${from.join(" | ")}${hint}`);
    }
    let forced: string | undefined;
    if (to === "running" && opts.retry !== true) {
      const why = admitRefusal(e.queue, id);
      if (why !== null) {
        const reason = opts.force?.trim();
        if (!reason)
          throw new QueueError(
            `${id} would not be admitted: ${why} (force: "<reason>" marks it anyway, the reason goes into its notes)`,
          );
        forced = `forced running over: ${why}; ${reason}`;
      }
    }
    if (to === "promoted") {
      const why = difficultyRequired({ ...line, status: "pending" });
      if (why !== null) throw new QueueError(why);
    }
    if (
      status === "done" &&
      line.meta.human_gate !== undefined &&
      line.meta.human_passed === undefined
    )
      throw new QueueError(
        `${id} carries human_gate: ${line.meta.human_gate} and has not passed its human wait: it cannot land unseen (the task's human wait state records the pass when the owner's answer is taken; removing human_gate: with queue_edit is the owner's call)`,
      );
    const node = taskNode(e, line);
    node.set("status", status);
    // a failed line keeps the window that held it, and a retry with no session behind it goes back there while the line still
    // may; any other mark ends the hold
    const cloudAgain =
      opts.retry === true &&
      opts.session === undefined &&
      line.meta.window === CLOUD_WINDOW &&
      e.queue.cloudSlots !== undefined &&
      withPlanReads(() => cloudBar(line, cloudDefault(e.queue).test)) === null;
    if (cloudAgain) enterCloud(e, node);
    else if (status !== "failed") leaveCloud(node);
    if (opts.retry && opts.session) bindSession(e, node, opts.session.id);
    // a retry (or any mark out of failed / dropped) revives the line: a later death is a new episode the parent is told again
    if (isDeadAfter(line) && status !== "failed" && status !== "dropped")
      for (const w of dependentsOf(e.queue, id)) taskNode(e, w).delete("dead_after_handed");
    if (line.status === "awaiting") node.delete("human_wait");
    if (isClosedStatus(status)) setOrdered(e, node, "ended", today());
    else {
      node.delete("ended");
      node.delete("restored");
    }
    if (forced !== undefined) addNote(e, node, forced, opts.from ?? "mark");
    const text = note?.trim();
    if (text) addNote(e, node, text, opts.from ?? "mark");
    const was = opts.retry === true ? difficultyOf(line) : undefined;
    let difficulty: MarkResult["difficulty"];
    if (typeof was === "number") {
      difficulty = { from: was, to: Math.min(was + 1, DIFFICULTY_MAX) };
      node.set("difficulty", difficulty.to);
    }
    const windowRestored =
      line.status === "running" || status === "dropped" ? endWindow(e, id) : undefined;
    const deadDependents =
      (status === "failed" || status === "dropped") && splitIntoOf(line).length === 0
        ? dependentsOf(e.queue, id).map(l => l.id)
        : [];
    return {
      id,
      from: line.status,
      to: status,
      ...(deadDependents.length > 0 ? { deadDependents } : {}),
      ...(difficulty ? { difficulty } : {}),
      ...(cloudAgain ? { cloud: true as const } : {}),
      ...(line.unknownKeys.length > 0 ? { unknownKeys: line.unknownKeys } : {}),
      ...(windowRestored ? { windowRestored } : {}),
    };
  };
  return writing(
    file,
    change,
    undefined,
    result => result.skipped === true || result.otherSession !== undefined,
  );
}

/**
 * The cloud session of a line gave its result: running in the cloud window → pending, with `cloud_result:` naming where the
 * result is (`result`, one line: a branch). From here the line takes the ordinary path, which is its land: a pick admits it
 * into the ordinary window or the reserve and never into the cloud again (`cloudBar`), and the workflow that lands it reads
 * the key. Refused for a line the cloud window does not hold.
 */
export async function returnFromCloud(file: string, id: string, result: string): Promise<void> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  const at = result.trim();
  if (at === "" || /[\n\r]/.test(at))
    throw new QueueError(`${id}: a cloud result is one non-empty line (where the result is)`);
  await writing(file, e => {
    const line = lineOf(e.queue, id);
    if (!inCloudWindow(line))
      throw new QueueError(`${id} is ${line.status} and the cloud window does not hold it`);
    const node = taskNode(e, line);
    node.set("status", "pending");
    leaveCloud(node);
    setOrdered(e, node, "cloud_result", at);
  });
}

/** One write on a line the cloud window holds; false, and nothing written, when it holds the line no more or `change` declines. */
async function onCloudLine(
  file: string,
  id: string,
  change: (e: Editable, node: YAMLMap, line: QueueLine) => boolean,
): Promise<boolean> {
  const r = await writing(
    file,
    e => {
      const line = e.queue.lines.find(l => l.id === id);
      if (line === undefined || !inCloudWindow(line)) return { done: false };
      return { done: change(e, taskNode(e, line), line) };
    },
    undefined,
    answer => !answer.done,
  );
  return r.done;
}

/** Claims the start of a cloud session for `id` (`cloud_started: at`): true for one caller only, so no line gets two sessions. */
export const takeCloudStart = (file: string, id: string, at: string): Promise<boolean> =>
  onCloudLine(file, id, (e, node, line) => {
    if (line.meta.cloud_started !== undefined) return false;
    node.delete("cloud_wait");
    setOrdered(e, node, "cloud_started", at);
    return true;
  });

/** The link of the cloud session that runs `id`. */
export const setCloudSession = (file: string, id: string, link: string): Promise<boolean> =>
  onCloudLine(file, id, (e, node) => {
    setOrdered(e, node, "cloud_session", link);
    return true;
  });

/** Written before the watch fails `id` for time: the result its run may still push is then taken (`isOverdueCloudLine`). */
export const setCloudOverdue = (file: string, id: string): Promise<boolean> =>
  onCloudLine(file, id, (e, node, line) => {
    setOrdered(e, node, "cloud_overdue", line.meta.cloud_started);
    return true;
  });

/**
 * The run that started at `run` left a result after its line was failed for time. With `result` the line goes to pending as
 * `returnFromCloud` puts it; without it (the result is no land) the line stays failed and is asked for no more. False, and
 * nothing written, when the line is not failed for that run any more.
 */
export async function settleOverdueCloud(
  file: string,
  id: string,
  run: string,
  result?: string,
): Promise<boolean> {
  const r = await writing(
    file,
    e => {
      const line = e.queue.lines.find(l => l.id === id);
      if (line === undefined || !isOverdueCloudLine(line) || line.meta.cloud_started !== run)
        return { done: false };
      const node = taskNode(e, line);
      if (result === undefined) node.delete("cloud_overdue");
      else {
        if (isDeadAfter(line))
          for (const w of dependentsOf(e.queue, id)) taskNode(e, w).delete("dead_after_handed");
        node.set("status", "pending");
        leaveCloud(node);
        node.delete("ended");
        node.delete("restored");
        setOrdered(e, node, "cloud_result", result);
        addNote(e, node, "its cloud result came back after the time limit", "cloud");
      }
      return { done: true };
    },
    undefined,
    answer => !answer.done,
  );
  return r.done;
}

/** What `id` waits for (`cloud_wait:`; undefined = nothing); written only when it changed. */
export const setCloudWait = (file: string, id: string, why: string | undefined): Promise<boolean> =>
  onCloudLine(file, id, (e, node, line) => {
    if (line.meta.cloud_wait === why) return false;
    if (why === undefined) node.delete("cloud_wait");
    else setOrdered(e, node, "cloud_wait", why);
    return true;
  });

/**
 * The line goes back unstarted: running in the cloud window → pending. With `hold` (what the client asked or answered) the
 * header gets `cloud_hold:` in the same write and the text joins the line's notes, so no pick sends it or another line into
 * the same question.
 */
export const releaseFromCloud = (file: string, id: string, hold?: string): Promise<boolean> =>
  onCloudLine(file, id, (e, node) => {
    node.set("status", "pending");
    leaveCloud(node);
    node.delete("cloud_session");
    if (hold !== undefined) {
      addNote(e, node, `no cloud session was started: ${hold}`, "cloud");
      setHeaderKey(e, "cloud_hold", hold);
    }
    return true;
  });

/** Where the result of `id`'s cloud run is (`cloud_result:`); null when none came back, or the line is unknown. */
export const cloudResultOf = (file: string, id: string): string | null =>
  readQueue(file).lines.find(l => l.id === id)?.meta.cloud_result ?? null;

/** The lines of `queue` that `line`'s `after:` names. */
export function afterLines(queue: Queue, line: QueueLine): QueueLine[] {
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  return afterIdsOf(line.meta.after, byId).flatMap(id => byId.get(id) ?? []);
}

/** The header key a temporary window keeps what it replaced in. */
const WINDOW_UNTIL = "window_until";
/** The pending window raise, including the pane conversation that can claim a dispatcher-start wake. */
const WINDOW_WAKE = "window_wake";

interface WindowUntil {
  readonly task: string;
  readonly batch_size: number;
  readonly reason: string;
}

/** The pending revert of a temporary window (`window_until:` in the header), if the file holds a readable one. */
function windowUntilOf(header: Readonly<Record<string, string>>): WindowUntil | undefined {
  const raw = header[WINDOW_UNTIL];
  if (raw === undefined) return undefined;
  try {
    const w = JSON.parse(raw) as Partial<WindowUntil>;
    return typeof w.task === "string" && Number.isInteger(w.batch_size)
      ? { task: w.task, batch_size: w.batch_size as number, reason: w.reason ?? "" }
      : undefined;
  } catch {
    return undefined;
  }
}

/** A mark of `id` that leaves `running` ends the temporary window set until it: the window and its reason go back. */
function endWindow(e: Editable, id: string): WindowRestored | undefined {
  const w = windowUntilOf(e.queue.header);
  if (w?.task !== id) return undefined;
  e.doc.set("batch_size", w.batch_size);
  if (w.reason !== "") e.doc.set("reason", w.reason);
  else e.doc.delete("reason");
  e.doc.delete(WINDOW_UNTIL);
  e.doc.delete(WINDOW_WAKE);
  return { task: id, from: e.queue.batchSize, to: w.batch_size, reason: w.reason };
}

function lineOf(queue: Queue, id: string): QueueLine {
  const line = queue.lines.find(l => l.id === id);
  const gone = queue.archived.get(id);
  if (!line && gone !== undefined)
    throw new QueueError(`${id} is archived (${gone}) in ${archivePath(queue.file)}`);
  if (!line) throw new QueueError(`no task ${id} in ${queue.file}`);
  return line;
}

/** The `after:` ids that pick would wait on as unknown (`X?`). */
function unknownAfterIds(
  after: string,
  byId: ReadonlyMap<string, QueueLine>,
  archived: ReadonlyMap<string, Status>,
): string[] {
  const unknown: string[] = [];
  for (const tok of stripParens(after).match(/[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g) ?? [])
    if (!byId.has(tok) && !archived.has(tok) && /^[A-Z]/.test(tok) && /\d/.test(tok))
      unknown.push(tok);
  return unknown;
}

/** The queue ids an `after:` text names, as the picker reads it (text in parentheses is prose). */
function afterIdsOf(after: string | undefined, byId: ReadonlyMap<string, QueueLine>): string[] {
  const toks = stripParens(after ?? "").match(/[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*/g) ?? [];
  return [...new Set(toks)].filter(t => byId.has(t));
}

/** A dependency path from `id` back to itself through `after:` ids, or null. */
function afterCycle(queue: Queue, id: string): string[] | null {
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  const deps = (l: QueueLine): string[] => afterIdsOf(l.meta.after, byId);
  const seen = new Set<string>();
  const walk = (cur: string, trail: string[]): string[] | null => {
    for (const d of deps(byId.get(cur) as QueueLine)) {
      if (d === id) return [...trail, d];
      if (seen.has(d)) continue;
      seen.add(d);
      const found = walk(d, [...trail, d]);
      if (found) return found;
    }
    return null;
  };
  return walk(id, [id]);
}

/**
 * Checks the fields `keys` of `line` (every field when `keys` is undefined) as a pick would read
 * them in `queue` (which holds the task): `after:` names only tasks of the queue and closes no
 * cycle, `workflow:` is one word, `repo:` resolves, `difficulty:` is 1..10,
 * `kind:` and `priority:` are one of theirs, `executor:` is claude or codex, `sweep:` is one non-empty line,
 * every `touches:` entry outside `heldTouches` (those the line already had) names a path.
 */
function checkFields(
  queue: Queue,
  line: QueueLine,
  keys?: ReadonlySet<string>,
  heldTouches: ReadonlySet<string> = new Set(),
): void {
  const has = (k: string): boolean =>
    (keys === undefined || keys.has(k)) && line.meta[k] !== undefined;
  if (has("touches")) {
    const bad = namelessTouches(queue, line).filter(e => !heldTouches.has(e));
    if (bad.length > 0)
      throw new QueueError(
        `${line.id}: touches: ${bad.map(e => `"${e}"`).join(", ")} names no path (no \`/\` or \`.\`, nothing of that name in ${resolveRepo(queue, line)}): write the path from the repo's root, or mark a file the line creates \`(new)\``,
      );
  }
  if (has("after")) {
    const byId = new Map(queue.lines.map(l => [l.id, l]));
    const unknown = unknownAfterIds(line.meta.after, byId, queue.archived);
    if (unknown.length > 0)
      throw new QueueError(`${line.id}: after: ${unknown.join(", ")} — no such task in the queue`);
    const dead = afterIdsOf(line.meta.after, byId).filter(i => isDeadAfter(byId.get(i)));
    if (dead.length > 0)
      throw new QueueError(
        `${line.id}: after: ${dead.map(i => `${i} (${byId.get(i)?.status})`).join(", ")} ended without a split_into: the line could never be admitted. Drop that after, or name the requeued or split line that replaces it`,
      );
    const cycle = afterCycle(queue, line.id);
    if (cycle) throw new QueueError(`${line.id}: after: closes a cycle ${cycle.join(" → ")}`);
  }
  if (has("split_from")) {
    const from = line.meta.split_from ?? "";
    if (!ID_RE.test(from) || from === line.id)
      throw new QueueError(`${line.id}: split_from: is the id of the line this one was split from`);
    if (!queue.lines.some(l => l.id === from) && !queue.archived.has(from))
      throw new QueueError(`${line.id}: split_from: ${from} — no such task in the queue`);
  }
  if (has("workflow") && workflowOf(line) === null)
    throw new QueueError(`${line.id}: workflow: "${line.meta.workflow}" is not a workflow name`);
  if (has("repo") && resolveRepo(queue, line) === null)
    throw new QueueError(`${line.id}: repo: "${line.meta.repo}" resolves to no directory`);
  if (has("difficulty") && difficultyOf(line) === null)
    throw new QueueError(`${line.id}: ${difficultyError(line.meta.difficulty)}`);
  if (has("kind") && kindOf(line) === null) throw new QueueError(`${line.id}: ${kindError(line)}`);
  if (has("priority") && priorityOf(line) === null)
    throw new QueueError(
      `${line.id}: priority: "${line.meta.priority}" is not one of ${PRIORITIES.join(", ")}`,
    );
  if (has("human_gate") && !HUMAN_GATE_RE.test(line.meta.human_gate ?? ""))
    throw new QueueError(
      `${line.id}: human_gate: is one lower-case word, the kind of look the owner gives (\`look\`, \`approve\`)`,
    );
  if (has("executor") && executorValue(line.meta.executor) === null)
    throw new QueueError(
      `${line.id}: executor: "${line.meta.executor}" is not one of ${EXECUTORS.join(", ")}`,
    );
  if (has("cloud") && line.meta.cloud !== "true" && line.meta.cloud !== "false")
    throw new QueueError(`${line.id}: cloud: is true or false`);
  if (has("sweep") && (sweepOf(line) === null || /[\n\r]/.test(line.meta.sweep ?? "")))
    throw new QueueError(`${line.id}: sweep: is one non-empty line (the command)`);
  if (
    has("on_end_tell_parent") &&
    (owedTextOf(line) === null || /[\n\r]/.test(line.meta.on_end_tell_parent ?? ""))
  )
    throw new QueueError(
      `${line.id}: on_end_tell_parent: is one non-empty line (the step the parent owes)`,
    );
}

/**
 * The `OWED-DUE:` lines of `queue`: a done or failed line carrying `on_end_tell_parent:` that has no `owed_handed:`
 * (the day the engine recorded the hand-back on the line, so no later dispatcher session repeats it). The text is the
 * owed step; `sha` is the line's `landed <sha>` note, else none.
 */
export function owedDueLines(queue: Queue): string[] {
  const out: string[] = [];
  for (const l of queue.lines) {
    if ((l.status !== "done" && l.status !== "failed") || l.meta.owed_handed !== undefined)
      continue;
    const text = owedTextOf(l);
    if (text === null) continue;
    out.push(`OWED-DUE: task=${l.id} status=${l.status} sha=${landedShaOf(l) ?? "none"}: ${text}`);
  }
  return out;
}

/**
 * The `DEAD-AFTER-DUE:` lines of `queue`: an open line whose `after:` names a failed or dropped line with no
 * `split_into` (it can never be admitted) and whose `dead_after_handed:` does not already hold exactly those ids,
 * so a later dispatcher session repeats nothing, and a retarget to another dead line is told again.
 */
export function deadAfterDueLines(queue: Queue): string[] {
  const byId = new Map(queue.lines.map(l => [l.id, l]));
  const out: string[] = [];
  for (const l of queue.lines) {
    if (!waitsOnAfter(l)) continue;
    const dead = afterIdsOf(l.meta.after, byId).filter(i => isDeadAfter(byId.get(i)));
    if (dead.length === 0 || l.meta.dead_after_handed === dead.join(",")) continue;
    out.push(
      `DEAD-AFTER-DUE: task=${l.id} after=${dead.map(i => `${i} (${byId.get(i)?.status})`).join(", ")}: ${DEAD_AFTER_FIX}`,
    );
  }
  return out;
}

/**
 * The line's session entered a human wait: running → awaiting under the lock, with the wait's record (`human_wait:`);
 * a pass recorded earlier (`human_passed:`) is dropped, so a new round must be passed again. The window slot is free
 * from this write on. A line already awaiting for the same session gets the new record.
 */
export async function markAwaiting(
  file: string,
  id: string,
  wait: Omit<HumanWaitRecord, "answered" | "route">,
): Promise<void> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  await writing(file, e => {
    const line = lineOf(e.queue, id);
    if (line.meta.claim_session && line.meta.claim_session !== wait.session)
      throw new QueueError(`${id} belongs to session ${line.meta.claim_session}`);
    const again = line.status === "awaiting" && line.humanWait?.session === wait.session;
    if (line.status !== "running" && !again)
      throw new QueueError(`${id} is ${line.status}, expected running`);
    const node = taskNode(e, line);
    node.set("status", "awaiting");
    bindSession(e, node, wait.session);
    node.delete("human_passed");
    const { show, freesTouches, ...rest } = wait;
    const record = {
      ...rest,
      ...(show.length > 0 ? { show: [...show] } : {}),
      ...(freesTouches === true ? { frees_touches: true } : {}),
    };
    setOrdered(e, node, "human_wait", e.doc.createNode(record));
  });
}

/** The owner's answer reached the line's session: `answered:` and `route:` on its `human_wait:`, so the pick resumes it first. */
export async function markAnswered(
  file: string,
  id: string,
  session: string,
  route: string,
  at: string = new Date().toISOString(),
): Promise<void> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  await writing(file, e => {
    const line = lineOf(e.queue, id);
    if (line.status !== "awaiting" || line.humanWait?.session !== session)
      throw new QueueError(`${id} is ${line.status}, not awaiting session ${session}`);
    const wait = taskNode(e, line).get("human_wait", true);
    if (!isMap(wait)) throw new QueueError(`${id}: human_wait: is not a mapping`);
    wait.set("answered", at);
    wait.set("route", route);
  });
}

/** What `takeAwaiting` found: the line is taken (running again), is not awaiting this session, or has no free slot. */
export type TakeAwaiting = "taken" | "none" | "full";

/**
 * The answer is being taken by a move out of the wait before a pick resumed the line: awaiting (this session) →
 * running, but only where the pick would admit it, the ordinary window first and then the reserve; a full window
 * leaves the line awaiting (`full`), so the move is refused and the pick resumes it on a free slot. A queue that cannot
 * be written now (lock held, unreadable, changing under every try) throws: the slot is not known to be free.
 */
export async function takeAwaiting(
  file: string,
  id: string,
  session: string,
): Promise<TakeAwaiting> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  // no queue file and no such line are `none`; a held lock, a queue that keeps changing and one that does not parse throw
  if (!fs.existsSync(path.resolve(file))) return "none";
  const r = await writing(file, (e): { got: TakeAwaiting } => {
    const line = e.queue.lines.find(l => l.id === id);
    if (line === undefined || line.status !== "awaiting" || line.humanWait?.session !== session)
      return { got: "none" };
    const running = runningHere(e.queue).length;
    const { batchSize, reserveSlots } = e.queue;
    if (running >= batchSize + reserveSlots) return { got: "full" };
    const node = taskNode(e, line);
    node.set("status", "running");
    node.delete("human_wait");
    return { got: "taken" };
  });
  return r.got;
}

/** A passing answer was taken: `human_passed: <time>` on a line that carries `human_gate:`; any other line is left as it is. */
export async function markHumanPassed(file: string, id: string): Promise<boolean> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  const r = await writing(file, e => {
    const line = lineOf(e.queue, id);
    if (line.meta.human_gate === undefined) return { set: false };
    setOrdered(e, taskNode(e, line), "human_passed", new Date().toISOString());
    return { set: true };
  });
  return r.set;
}

/** The session of an awaiting line ended without its answer (an abort): awaiting → failed, with the reason as a note. */
export async function failAwaiting(
  file: string,
  id: string,
  session: string,
  note: string,
): Promise<boolean> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  const r = await writing(file, e => {
    const line = lineOf(e.queue, id);
    if (line.status !== "awaiting" || line.humanWait?.session !== session) return { failed: false };
    const node = taskNode(e, line);
    node.set("status", "failed");
    node.delete("human_wait");
    setOrdered(e, node, "ended", today());
    addNote(e, node, note, "engine");
    return { failed: true };
  });
  return r.failed;
}

/** Records on the line, under the queue lock, that its owed step was handed to the parent (`owed_handed: <today>`); a line without the field, or already recorded, is left as it is. */
export async function markOwedHanded(file: string, id: string): Promise<boolean> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  return writing(
    file,
    e => {
      const line = lineOf(e.queue, id);
      if (owedTextOf(line) === null || line.meta.owed_handed !== undefined) return false;
      setOrdered(e, taskNode(e, line), "owed_handed", today());
      return true;
    },
    undefined,
    answer => !answer,
  );
}

/** Records on the line, under the queue lock, that its dead `after:` was handed to the parent (`dead_after_handed: <the dead ids>`); a line with no dead after, or already recorded, is left as it is. */
export async function markDeadAfterHanded(
  file: string,
  id: string,
  expected?: string,
): Promise<boolean> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  return writing(
    file,
    e => {
      const line = lineOf(e.queue, id);
      const byId = new Map(e.queue.lines.map(l => [l.id, l]));
      const dead = afterIdsOf(line.meta.after, byId).filter(i => isDeadAfter(byId.get(i)));
      if (dead.length === 0 || line.meta.dead_after_handed === dead.join(",")) return false;
      // a notice about other dead ids than these is obsolete: marking now would suppress the one that names these
      if (expected !== undefined && expected !== dead.join(",")) return false;
      setOrdered(e, taskNode(e, line), "dead_after_handed", dead.join(","));
      return true;
    },
    undefined,
    answer => !answer,
  );
}

/** Splits a list given as one string on its top-level commas (a `(…)` keeps its commas). */
export function splitList(v: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of v) {
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map(s => s.trim()).filter(s => s !== "" && s !== "—" && s !== "-");
}

/**
 * A task field's value as written: `after`/`touches` a list (a string is split on its commas),
 * `exclusive`/`breaking`/`parked` a boolean (`no`/`false`/`""` false), `cloud` a boolean whose false is kept, `difficulty` a number when it is one,
 * `text` a block scalar; null removes the field (`""`, null, or a false flag).
 */
function fieldValue(e: Editable, key: string, raw: unknown): unknown {
  if (raw === null || raw === undefined || raw === "") return null;
  if (LIST_KEYS.has(key)) {
    const list = Array.isArray(raw) ? raw.map(x => str(x).trim()) : splitList(str(raw));
    const seq = e.doc.createNode(list) as YAMLSeq;
    seq.flow = true;
    return seq;
  }
  if (BOOL_KEYS.has(key)) {
    const on = typeof raw === "boolean" ? raw : !/^(no|false|0|—|-)$/i.test(str(raw).trim());
    return on ? true : null;
  }
  // unlike a flag, `cloud: false` says something else than no key: it stays; any other value is refused by `checkFields`
  if (key === "cloud") {
    const said = str(raw).trim().toLowerCase();
    if (said === "true" || said === "yes") return true;
    return said === "false" || said === "no" ? false : said;
  }
  if (key === "difficulty") return /^\d+$/.test(str(raw).trim()) ? Number(raw) : str(raw);
  if (typeof raw !== "string") throw new QueueError(`${key}: a value is a string`);
  if (key === "text") {
    const s = new Scalar(raw.trim());
    s.type = Scalar.BLOCK_LITERAL;
    return s;
  }
  if (/[\n\r]/.test(raw)) throw new QueueError(`${key}: a value is one line`);
  return raw.trim();
}

export interface AddResult {
  readonly id: string;
  /** 1-based line number of the new task in the file. */
  readonly lineNo: number;
  /** True when the queue file did not exist and this call created it. */
  readonly created?: true;
  /** The workflow the line will run, set for a research line and a line with its own `workflow:`. */
  readonly runs?: string;
  /** Notes on the written line (`touches:` entries the picker cannot run in a worktree; a research line on a non-research workflow). */
  readonly warnings?: readonly string[];
  /** The keys the project's hygiene rules filled in, as `key: value (rule)`. */
  readonly filled?: readonly string[];
}

/** A new queue file's content: the minimal header a pick reads. */
const NEW_QUEUE = "batch_size: 1\ntasks: []\n";

/** A task given to `addQueueLine`: its id, fields by key, and its first notes. */
export type NewTask = Readonly<Record<string, unknown>>;

/** The 1-based line of task `id` in `text`. */
function lineNoOf(text: string, id: string): number {
  const doc = YAML.parseDocument(text);
  const tasks = doc.get("tasks", true);
  if (!isSeq(tasks)) return 0;
  const node = tasks.items.find(
    n => isMap(n) && isScalar(n.get("id", true)) && String(n.get("id")) === id,
  );
  const at = (node as { range?: [number, number, number] } | undefined)?.range?.[0] ?? 0;
  return text.slice(0, at).split("\n").length;
}

/** The id and status of a new task, or the refusal of a key a caller may not set (the checks `addQueueLine` and `addQueueLines` share). */
function refuseNewTask(task: NewTask): { readonly id: string; readonly status: string } {
  const id = typeof task.id === "string" ? task.id.trim() : "";
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${String(task.id)}"`);
  const unknown = Object.keys(task).find(k => !(TASK_KEYS as readonly string[]).includes(k));
  if (unknown !== undefined)
    throw new QueueError(`${id}: unknown key "${unknown}" (keys: ${listedKeys(TASK_KEYS)})`);
  if (task.ended !== undefined)
    throw new QueueError(
      `${id}: ended is written by queue_mark when a line ends, not set on a new one`,
    );
  if (task.restored !== undefined)
    throw new QueueError(
      `${id}: restored is written by the archive restore, not set on a new line`,
    );
  for (const k of ["added", "base", "text_hash", "owed_handed", "dead_after_handed"])
    if (task[k] !== undefined)
      throw new QueueError(`${id}: ${k} is written by queue_add / queue_edit, not set`);
  for (const k of ["human_wait", "human_passed", "resumed"])
    if (task[k] !== undefined)
      throw new QueueError(`${id}: ${k} is written by the engine's human wait, not set`);
  for (const k of ["claim_session", "overlap_since", "outside_touches", ...CLOUD_STATE_KEYS])
    if (task[k] !== undefined)
      throw new QueueError(`${id}: ${k} is written by the engine, not set`);
  if (task.split_into !== undefined)
    throw new QueueError(
      `${id}: split_into is written by the split mark of queue_add_batch, not set`,
    );
  const status = task.status ?? "pending";
  if (status !== "pending" && status !== "backlog")
    throw new QueueError(`${id}: a new task is pending or backlog, not ${str(status)}`);
  return { id, status };
}

/** The queue project's hygiene rules (`jobs.hygiene` of its curator config) and the file that holds them; null when it has none or the config does not read (the curator reports that). */
function hygieneOf(queue: Queue): { readonly job: JobConfig; readonly file: string } | null {
  try {
    const project = queueProject(queue.file);
    const file = curatorConfigFile({ project, queueFile: queue.file, header: queue.header });
    if (file === null) return null;
    const job = readCuratorConfig(file, project).jobs.find(j => j.name === "hygiene");
    return job === undefined ? null : { job, file };
  } catch {
    return null;
  }
}

/** The refusal of a line that breaks the project's hygiene rules, naming each rule. */
function hygieneRefusal(
  id: string,
  file: string,
  violations: readonly HygieneViolation[],
): QueueError | null {
  if (violations.length === 0) return null;
  return new QueueError(
    `${id}: refused by the hygiene rules of ${file} (jobs.hygiene): ${violations.map(v => v.detail).join("; ")}`,
  );
}

/** What a write that filled keys in tells: `filled <key>: <value> (<rule>)`, one per key. */
export const filledNote = (filled: readonly string[]): string =>
  filled.length === 0 ? "" : `; filled by the project's hygiene rules: ${filled.join(", ")}`;

/** A new task with the keys its project's single-value rules ask for filled in, and what was filled. */
function filledTask(
  task: NewTask,
  status: string,
  hygiene: { readonly job: JobConfig } | null,
): { readonly task: NewTask; readonly fills: readonly HygieneFill[] } {
  const id = typeof task.id === "string" ? task.id.trim() : "";
  if (hygiene === null || isCuratorLineId(id)) return { task, fills: [] };
  const fills = fillSingleValues(subjectOfRecord(task, status), hygiene.job.options, EDIT_KEYS);
  return { task: { ...task, ...Object.fromEntries(fills.map(f => [f.key, f.value])) }, fills };
}

/** The refusal of a written line that still breaks the rules after the fills (the checks `addQueueLine` and `addQueueLines` share). */
function hygieneCheck(line: QueueLine, hygiene: { job: JobConfig; file: string } | null): void {
  if (hygiene === null || isCuratorLineId(line.id)) return;
  const s = subjectOfLine(line);
  const err = hygieneRefusal(line.id, hygiene.file, [
    ...requireViolations(s, hygiene.job.options),
    ...ruleViolations(s, hygiene.job.options),
    ...wordViolations(s, hygiene.job.options),
  ]);
  if (err !== null) throw err;
}

/** The refusal of an id the queue or its archive already holds. */
function refuseTakenId(queue: Queue, id: string): void {
  if (queue.lines.some(l => l.id === id)) throw new QueueError(`${id} is already in ${queue.file}`);
  if (queue.archived.has(id)) throw archivedIdError(queue, id);
}

/** The node of a new task: its keys in TASK_KEYS order, `added` and `base` / `text_hash` stamped. */
function newTaskNode(e: Editable, task: NewTask, id: string, status: string): YAMLMap {
  const node = e.doc.createNode({ id }) as YAMLMap;
  for (const k of TASK_KEYS) {
    if (k === "id" || task[k] === undefined) continue;
    if (k === "status") node.set("status", status);
    else if (k === "notes") {
      for (const n of parseNotes(task.notes, id))
        addNote(e, node, n.text, n.from ?? "parent", n.date);
    } else {
      const v = fieldValue(e, k, task[k]);
      if (v !== null) node.set(k, v);
    }
  }
  if (task.status === undefined) node.items.splice(1, 0, e.doc.createPair("status", status));
  setOrdered(e, node, "added", new Date().toISOString());
  stampBase(e, node);
  return node;
}

/**
 * A new pending (or backlog) task under the lock: after the task `after`, before the task `before`,
 * or last. The task must read as a pick reads it: a unique id, known keys, `after:` naming only
 * tasks of the queue (and no cycle), a one-word `workflow:`, a `repo:` that resolves, a
 * `difficulty:` of 1..10 (required on a pending line, see `difficultyRequired`).
 */
export async function addQueueLine(
  file: string,
  task: NewTask,
  pos: { readonly after?: string; readonly before?: string } = {},
  opts: { readonly create?: boolean } = {},
): Promise<AddResult> {
  const { id, status } = refuseNewTask(task);
  if (pos.after !== undefined && pos.before !== undefined)
    throw new QueueError("after_id and before_id exclude each other");
  let hygiene: ReturnType<typeof hygieneOf> = null;
  let fills: readonly HygieneFill[] = [];
  const place = (e: Editable): number => {
    refuseTakenId(e.queue, id);
    const at =
      pos.after !== undefined
        ? lineOf(e.queue, pos.after).index + 1
        : pos.before !== undefined
          ? lineOf(e.queue, pos.before).index
          : e.tasks.items.length;
    hygiene = hygieneOf(e.queue);
    const filled = filledTask(task, status, hygiene);
    fills = filled.fills;
    e.tasks.items.splice(at, 0, newTaskNode(e, filled.task, id, status));
    return at;
  };
  const check = (next: Queue): void => {
    lessonsEvery(next);
    const line = lineOf(next, id);
    checkFields(next, line);
    const why = difficultyRequired(line);
    if (why !== null) throw new QueueError(why);
    hygieneCheck(line, hygiene);
  };
  const abs = path.resolve(file);
  let created = false;
  if (opts.create === true && !fs.existsSync(abs)) {
    // the task is judged against the bare header BEFORE the file exists, so a refused first task
    // creates nothing and no rollback can delete a task another call wrote
    const doc = YAML.parseDocument(NEW_QUEUE);
    const tasks = doc.get("tasks", true) as YAMLSeq;
    tasks.flow = false;
    const e = {
      queue: parseQueue(NEW_QUEUE, abs, archivedStatuses(abs)),
      doc,
      tasks,
    };
    place(e);
    check(parseQueue(doc.toString(YAML_OUT), abs, e.queue.archived));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    try {
      fs.writeFileSync(abs, NEW_QUEUE, { flag: "wx" });
      created = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  await writing(file, place, check);
  const lineNo = lineNoOf(fs.readFileSync(abs, "utf8"), id);
  const written = readQueue(abs);
  const line = lineOf(written, id);
  const warnings = [
    ...touchesWarnings(written, line),
    ...kindWorkflowWarnings(written, line),
    ...gateWarnings(line),
  ];
  const runs = runsNote(written, line)[0];
  return {
    id,
    lineNo,
    ...(created ? { created: true as const } : {}),
    ...(runs !== undefined ? { runs } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(fills.length > 0 ? { filled: describeFills(fills) } : {}),
  };
}

export interface AddBatchResult {
  /** The new ids, in the order written. */
  readonly ids: readonly string[];
  /** 1-based line number of the first new task in the file. */
  readonly lineNo: number;
  /** The line the split mark closed (`failed`, with `split_into:` the new ids). */
  readonly split?: string;
  /** The workflow each new line runs, as AddResult.runs. */
  readonly runs: readonly { readonly id: string; readonly runs: string }[];
  /** Notes on the written lines, as AddResult.warnings. */
  readonly warnings: readonly { readonly id: string; readonly warning: string }[];
  /** The keys the project's hygiene rules filled in, per line, as AddResult.filled. */
  readonly filled: readonly { readonly id: string; readonly filled: readonly string[] }[];
}

/**
 * Many new tasks in ONE write under the lock, or none. Every line is judged as `addQueueLine` judges one, and
 * as one list: ids new and unique, `after:` naming a task of the queue or of the list, no cycle across both,
 * `difficulty:` on every pending line. A refusal names every failing line with its reason and writes nothing.
 * The list goes after `pos.after`, before `pos.before`, else last, in order. `split: <ID>` is the split mark: that
 * running line ends `failed` with `split_into:` the new ids and a note, and every new line gets `split_from: <ID>`,
 * all in the same write.
 */
export async function addQueueLines(
  file: string,
  tasks: readonly NewTask[],
  opts: { readonly after?: string; readonly before?: string; readonly split?: string } = {},
): Promise<AddBatchResult> {
  if (tasks.length === 0) throw new QueueError("queue_add_batch: the list of tasks is empty");
  if (opts.after !== undefined && opts.before !== undefined)
    throw new QueueError("after_id and before_id exclude each other");
  const split = opts.split?.trim();
  if (split !== undefined && !ID_RE.test(split)) throw new QueueError(`refused task id "${split}"`);
  const fail = (errs: { n: number; text: string }[], n: number, id: string, err: unknown): void => {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/ \(keys: [^)]*\)$/, "");
    const own = `${id}: `;
    errs.push({
      n,
      text: `line ${n + 1}${id === "" ? "" : ` (${id})`}: ${id !== "" && msg.startsWith(own) ? msg.slice(own.length) : msg}`,
    });
  };
  const refuseAll = (errs: readonly { n: number; text: string }[]): never => {
    const lines = [...errs].sort((a, b) => a.n - b.n).map(x => `  ${x.text}`);
    throw new QueueError(
      `queue_add_batch refused, nothing written (${lines.length} problem${lines.length === 1 ? "" : "s"} in ${tasks.length} line${tasks.length === 1 ? "" : "s"}):\n${lines.join("\n")}`,
    );
  };
  const early: { n: number; text: string }[] = [];
  const heads: ({ id: string; status: string; task: NewTask } | null)[] = [];
  const seen = new Map<string, number>();
  tasks.forEach((t, n) => {
    const id =
      typeof t === "object" && t !== null && typeof t.id === "string" && ID_RE.test(t.id.trim())
        ? t.id.trim()
        : "";
    try {
      if (typeof t !== "object" || t === null || Array.isArray(t))
        throw new QueueError("is not a mapping");
      const head = refuseNewTask(t);
      if (split !== undefined && t.split_from !== undefined && str(t.split_from).trim() !== split)
        throw new QueueError(`${id}: split_from: is ${split} under split: ${split}`);
      const first = seen.get(id);
      if (first !== undefined) throw new QueueError(`${id}: the id repeats line ${first + 1}`);
      seen.set(id, n);
      heads.push({ ...head, task: split === undefined ? t : { ...t, split_from: split } });
    } catch (err) {
      fail(early, n, id, err);
      heads.push(null);
    }
  });
  let errs: { n: number; text: string }[] = [];
  const placed: { id: string; n: number }[] = [];
  let hygiene: ReturnType<typeof hygieneOf> = null;
  const filledBy = new Map<string, readonly HygieneFill[]>();
  const change = (e: Editable): number => {
    errs = [...early];
    placed.length = 0;
    filledBy.clear();
    hygiene = hygieneOf(e.queue);
    const at =
      opts.after !== undefined
        ? lineOf(e.queue, opts.after).index + 1
        : opts.before !== undefined
          ? lineOf(e.queue, opts.before).index
          : e.tasks.items.length;
    const nodes: YAMLMap[] = [];
    heads.forEach((h, n) => {
      if (h === null) return;
      try {
        refuseTakenId(e.queue, h.id);
        const filled = filledTask(h.task, h.status, hygiene);
        filledBy.set(h.id, filled.fills);
        nodes.push(newTaskNode(e, filled.task, h.id, h.status));
        placed.push({ id: h.id, n });
      } catch (err) {
        fail(errs, n, h.id, err);
      }
    });
    let parent: QueueLine | undefined;
    if (split !== undefined) {
      try {
        parent = lineOf(e.queue, split);
        if (parent.status !== "running")
          throw new QueueError(`${split} is ${parent.status}: only a running line is marked split`);
      } catch (err) {
        errs.push({ n: -1, text: `split: ${err instanceof Error ? err.message : String(err)}` });
        parent = undefined;
      }
    }
    e.tasks.items.splice(at, 0, ...nodes);
    if (parent !== undefined && errs.length === 0) {
      const node = e.tasks.items.find(
        (n): n is YAMLMap => isMap(n) && String(n.get("id")) === split,
      ) as YAMLMap;
      node.set("status", "failed");
      setOrdered(e, node, "ended", today());
      const into = e.doc.createNode(placed.map(p => p.id)) as YAMLSeq;
      into.flow = true;
      setOrdered(e, node, "split_into", into);
      addNote(e, node, `split into ${placed.map(p => p.id).join(", ")}`, "split");
      endWindow(e, parent.id);
    }
    return at;
  };
  const check = (next: Queue): void => {
    lessonsEvery(next);
    for (const p of placed)
      try {
        const line = lineOf(next, p.id);
        checkFields(next, line);
        const why = difficultyRequired(line);
        if (why !== null) throw new QueueError(why);
        hygieneCheck(line, hygiene);
      } catch (err) {
        fail(errs, p.n, p.id, err);
      }
    if (errs.length > 0) refuseAll(errs);
  };
  await writing(file, change, check);
  const abs = path.resolve(file);
  const written = readQueue(abs);
  const ids = placed.map(p => p.id);
  const runs: { id: string; runs: string }[] = [];
  const warnings: { id: string; warning: string }[] = [];
  for (const id of ids) {
    const line = lineOf(written, id);
    const r = runsNote(written, line)[0];
    if (r !== undefined) runs.push({ id, runs: r });
    for (const w of [
      ...touchesWarnings(written, line),
      ...kindWorkflowWarnings(written, line),
      ...gateWarnings(line),
    ])
      warnings.push({ id, warning: w });
  }
  return {
    ids,
    lineNo: lineNoOf(fs.readFileSync(abs, "utf8"), ids[0]),
    ...(split !== undefined ? { split } : {}),
    runs,
    warnings,
    filled: ids
      .filter(id => (filledBy.get(id) ?? []).length > 0)
      .map(id => ({ id, filled: describeFills(filledBy.get(id) ?? []) })),
  };
}

/** The answer of a batch add: one line on what was written, then a `warning:` per note. */
export function formatAddBatch(r: AddBatchResult): string {
  const head = `${r.ids.length} task${r.ids.length === 1 ? "" : "s"} added from line ${r.lineNo}: ${r.ids.join(", ")}`;
  const split =
    r.split !== undefined
      ? `; ${r.split} marked split (failed, split_into: ${r.ids.join(", ")})`
      : "";
  const runs = r.runs.map(x => `; ${x.id}: ${x.runs}`).join("");
  const filled = r.filled.map(x => `${filledNote(x.filled).replace(/^; /, `; ${x.id} `)}`).join("");
  return `${head}${split}${runs}${filled}${r.warnings.map(w => `\nwarning: ${w.id}: ${w.warning}`).join("")}`;
}

export interface EditResult {
  readonly id: string;
  /** The task as written (YAML). */
  readonly task: string;
  /** The workflow the line will run, as AddResult.runs (set when kind, workflow or repo was edited). */
  readonly runs?: string;
  /** Notes on the written line, as AddResult.warnings. */
  readonly warnings?: readonly string[];
  /** The keys the project's hygiene rules filled in, as AddResult.filled. */
  readonly filled?: readonly string[];
  /** The keys of `set` whose value this write changed (a key set to the value it already held is not one). */
  readonly changed?: readonly string[];
  /** `<key>: was <value>` for each value this write replaced or removed (`replacedValues`). */
  readonly replaced?: readonly string[];
}

/** A value on one line, as YAML that `queue_edit` reads back. */
function oneLine(v: unknown): string {
  if (typeof v === "string" && /[\n\r]/.test(v)) return JSON.stringify(v);
  return YAML.stringify(v, { lineWidth: 0, collectionStyle: "flow" }).trim();
}

/**
 * Each key of `before` whose value `after` replaced or lost, with the old value, so that a wrong edit is undone
 * from the reply. A `text` is too long to repeat: its old hash names it (`notes` are only appended).
 */
function replacedValues(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
  oldTextHash: string,
): string[] {
  const textChanged =
    before.text !== undefined && str(before.text).trim() !== str(after.text ?? "").trim();
  return Object.entries(before).flatMap(([k, was]) => {
    if (k === "notes" || was === null) return [];
    if (k === "text")
      return textChanged
        ? [
            `text: ${after.text === undefined ? "removed" : "changed"} (old text_hash ${oldTextHash})`,
          ]
        : [];
    if (k === "text_hash" && textChanged) return [];
    return isDeepStrictEqual(was, after[k]) ? [] : [`${k}: was ${oneLine(was)}`];
  });
}

/** The lines of a `queue_edit` answer for `EditResult.replaced`; empty when nothing was. */
export const replacedNote = (replaced: readonly string[] = []): string =>
  replaced.length === 0 ? "" : `replaced or removed:\n${replaced.map(r => `  ${r}`).join("\n")}`;

/** The line `id` as the queue file (else its archive) holds it, as YAML. Reads only. */
export function queueLineText(file: string, id: string): string {
  const queue = readQueue(file);
  const archived = !queue.lines.some(l => l.id === id) && queue.archived.has(id);
  const source = archived ? fs.readFileSync(archivePath(file), "utf8") : queue.source;
  const tasks = YAML.parseDocument(source).get("tasks", true);
  const node = isSeq(tasks)
    ? tasks.items.find(n => isMap(n) && String(n.get("id")) === id)
    : undefined;
  if (!isMap(node)) throw new QueueError(`no task ${id} in ${queue.file}`);
  const head = archived ? `# archived, in ${archivePath(file)}\n` : "";
  return head + new YAML.Document(node).toString(YAML_OUT).trimEnd();
}

/**
 * Sets fields of one task under the lock (`""`/null removes the field) and/or appends a note to
 * its `notes:`; the status is `queue_mark`'s. A set field keeps its place; a new one goes where
 * TASK_KEYS orders it among the present ones. The fields set must read as a pick reads them
 * (see addQueueLine).
 */
export async function editQueueLine(
  file: string,
  id: string,
  set: Readonly<Record<string, unknown>>,
  appendNote?: string,
  noteFrom = "parent",
): Promise<EditResult> {
  if (!ID_RE.test(id)) throw new QueueError(`refused task id "${id}"`);
  for (const k of Object.keys(set))
    if (k === "ended") throw new QueueError(`${id}: ended is written by queue_mark, not set`);
    else if (k === "restored")
      throw new QueueError(`${id}: restored is written by the archive restore, not set`);
    else if (
      k === "added" ||
      k === "base" ||
      k === "text_hash" ||
      k === "owed_handed" ||
      k === "dead_after_handed"
    )
      throw new QueueError(`${id}: ${k} is written by queue_add / queue_edit, not set`);
    else if (k === "human_wait" || k === "human_passed" || k === "resumed")
      throw new QueueError(`${id}: ${k} is written by the engine's human wait, not set`);
    else if (
      k === "claim_session" ||
      k === "overlap_since" ||
      k === "outside_touches" ||
      (CLOUD_STATE_KEYS as readonly string[]).includes(k)
    )
      throw new QueueError(`${id}: ${k} is written by the engine, not set`);
    else if (!EDIT_KEYS.has(k))
      throw new QueueError(`unknown field "${k}" (keys: ${listedKeys(EDIT_KEYS)})`);
  const note = appendNote?.trim() || undefined;
  if (Object.keys(set).length === 0 && note === undefined)
    throw new QueueError("nothing to edit: give fields to set or a note");
  let wasMissing = false;
  let waitedBefore: ReturnType<typeof blockedBy> = null;
  let hygiene: ReturnType<typeof hygieneOf> = null;
  let fills: readonly HygieneFill[] = [];
  let hadViolations = new Set<string>();
  let heldTouches: ReadonlySet<string> = new Set();
  const done = await writing(
    file,
    e => {
      const line = lineOf(e.queue, id);
      wasMissing = difficultyRequired(line) !== null;
      waitedBefore = blockedBy(line, new Map(e.queue.lines.map(l => [l.id, l])), e.queue.archived);
      const node = taskNode(e, line);
      const before = node.toJSON() as Record<string, unknown>;
      heldTouches = new Set(touchEntries(line));
      for (const [k, raw] of Object.entries(set)) {
        const v = fieldValue(e, k, raw);
        if (v === null) node.delete(k);
        else setOrdered(e, node, k, v);
      }
      // the project's single-value rules fill what the line still lacks; a violation the line already had is no new one
      hygiene = isCuratorLineId(id) ? null : hygieneOf(e.queue);
      fills = [];
      if (hygiene !== null) {
        const was = subjectOfLine(line);
        hadViolations = new Set(
          [
            ...requireViolations(was, hygiene.job.options),
            ...ruleViolations(was, hygiene.job.options),
          ].map(v => v.detail),
        );
        const now = subjectOfRecord(node.toJSON() as Record<string, unknown>, line.status);
        fills = fillSingleValues(now, hygiene.job.options, EDIT_KEYS);
        for (const f of fills) setOrdered(e, node, f.key, fieldValue(e, f.key, f.value));
      }
      // the brief or the repo changed: it was written now, at this HEAD of its repo (an edit that leaves both equal keeps both)
      if (
        nodeTextHash(node) !== lineTextHash(line) ||
        repoChanged(e.queue, line.meta.repo, node.get("repo"))
      )
        stampBase(e, node);
      if (note !== undefined) addNote(e, node, note, noteFrom);
      const after = subjectOfRecord(node.toJSON() as Record<string, unknown>, line.status);
      const changed = Object.keys(set).filter(k =>
        k === "text"
          ? after.text !== line.text
          : BOOL_KEYS.has(k)
            ? (after.fields[k] !== undefined) !== (line.meta[k] !== undefined)
            : after.fields[k] !== line.meta[k],
      );
      const replaced = replacedValues(
        before,
        node.toJSON() as Record<string, unknown>,
        line.meta.text_hash ?? lineTextHash(line),
      );
      return {
        id,
        task: new YAML.Document(node).toString(YAML_OUT).trimEnd(),
        changed,
        ...(replaced.length > 0 ? { replaced } : {}),
      };
    },
    next => {
      lessonsEvery(next);
      const line = lineOf(next, id);
      checkFields(next, line, new Set(Object.keys(set)), heldTouches);
      // an edit is refused only when it MAKES the line lack a difficulty: a line written before the rule stays editable
      const why = wasMissing ? null : difficultyRequired(line);
      if (why !== null) throw new QueueError(why);
      if (hygiene !== null) {
        const s = subjectOfLine(line);
        const written = [...Object.values(set).map(String), ...(note === undefined ? [] : [note])];
        const err = hygieneRefusal(
          id,
          hygiene.file,
          [...requireViolations(s, hygiene.job.options), ...ruleViolations(s, hygiene.job.options)]
            .filter(v => !hadViolations.has(v.detail))
            .concat(wordViolations(s, hygiene.job.options, written.join("\n"))),
        );
        if (err !== null) throw err;
      }
    },
  );
  const fillKeys = new Set(fills.map(f => f.key));
  const touched = (k: string): boolean => k in set || fillKeys.has(k);
  const filled = fills.length > 0 ? { filled: describeFills(fills) } : {};
  const reads = ["touches", "repo", "kind", "workflow", "text", "human_gate"].some(touched);
  const afterEdited = "after" in set;
  if (!reads && !afterEdited) return { ...done, ...filled };
  const q = readQueue(file);
  const line = lineOf(q, id);
  const warnings = [
    ...(reads
      ? [...touchesWarnings(q, line), ...kindWorkflowWarnings(q, line), ...gateWarnings(line)]
      : []),
    ...(afterEdited ? afterRunningWarnings(q, line, waitedBefore) : []),
  ];
  const runs =
    touched("kind") || touched("workflow") || touched("repo") ? runsNote(q, line)[0] : undefined;
  return {
    ...done,
    ...filled,
    ...(runs !== undefined ? { runs } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export interface HeaderResult {
  readonly from: number;
  readonly to: number;
  readonly reason: string;
  /** A temporary window: the task whose end-mark puts `from` (and the reason before) back. */
  readonly until?: string;
  /** A temporary window still pending that this plain window replaced: its task. */
  readonly droppedUntil?: string;
}

/** A header number that grew and may let a pick admit more: `batch_size`, or `reserve_slots` with `knob`. */
export interface Raise {
  readonly knob?: "reserve";
  readonly from: number;
  readonly to: number;
}

interface WindowWake extends Raise {
  readonly id: string;
  readonly conversation?: string;
  readonly claim?: WakeClaim;
}

/** The CLI's unfinished wake of a window or reserve raise, written atomically with the new number. */
export function pendingWindowWake(queue: Queue): WindowWake | undefined {
  try {
    const wake = JSON.parse(queue.header[WINDOW_WAKE] ?? "null") as WindowWake | null;
    if (
      wake &&
      typeof wake.id === "string" &&
      Number.isInteger(wake.from) &&
      wake.from < wake.to &&
      wake.to === (wake.knob === "reserve" ? queue.reserveSlots : queue.batchSize)
    )
      return wake;
  } catch {
    // A hand-edited or older queue can have no usable wake record.
  }
}

/** Finish a processed wake unless the queue still needs a dispatcher-start request. */
export async function finishWindowWake(
  file: string,
  id: string,
  canStart: (queue: Queue) => boolean,
): Promise<boolean> {
  const result = await withQueueLock(file, () =>
    replanning(file, () => {
      const e = editable(file);
      const wake = pendingWindowWake(e.queue);
      if (wake?.id !== id) return "finished";
      if (canStart(e.queue)) return "pending";
      e.doc.delete(WINDOW_WAKE);
      return writeText(e.queue, e.doc.toString(YAML_OUT)) ? "finished" : false;
    }),
  );
  return result === "finished";
}

export function updateWindowWakeClaim(
  file: string,
  action: WakeAction | "recover" | "authorize",
  id: string,
  credential: string,
  canStart: (queue: Queue) => boolean,
  conversation?: string,
): Promise<string> {
  return withQueueLock(file, () =>
    replanning(file, () => {
      const e = editable(file);
      const wake = pendingWindowWake(e.queue);
      if (wake?.id !== id) return "";
      if (action === "authorize") {
        if (
          !conversation ||
          wake.conversation !== conversation ||
          wake.claim?.token !== credential ||
          wake.claim.state !== "sent-unconfirmed"
        )
          return "";
        if (canStart(e.queue)) return "ok";
        e.doc.delete(WINDOW_WAKE);
        return writeText(e.queue, e.doc.toString(YAML_OUT)) ? "" : false;
      }
      // Recovery assigns an unowned wake under the same lock as its first claim.
      if (action === "recover") {
        if (wake.conversation !== undefined || !credential.trim() || !canStart(e.queue)) return "";
      } else if (action === "claim" && wake.conversation !== credential) return "";
      const change = changeWakeClaim(
        wake.claim,
        action === "recover" ? "claim" : action,
        id,
        credential,
      );
      if (!change) return "";
      if (action === "prepare" && !canStart(e.queue)) {
        e.doc.delete(WINDOW_WAKE);
        return writeText(e.queue, e.doc.toString(YAML_OUT)) ? "" : false;
      }
      if (action === "confirm") e.doc.delete(WINDOW_WAKE);
      else
        e.doc.set(WINDOW_WAKE, {
          ...wake,
          ...(action === "recover" ? { conversation: credential } : {}),
          claim: change.claim,
        });
      return writeText(e.queue, e.doc.toString(YAML_OUT)) ? change.reply : false;
    }),
  );
}

/** `until` of a temporary window: `<TASK-ID> done`. */
const UNTIL_RE = /^(\S+) done$/;

/**
 * The header's `batch_size: N` and `reason:` under the lock: the window, `0` pauses ordinary lines. With
 * `until: "<TASK-ID> done"` the window is temporary: the header keeps what it replaced as
 * `window_until:`, and the mark of that line that leaves `running` (done, failed, dropped or released) puts it
 * back. A plain window replaces a pending temporary one (its revert is dropped, the answer says so);
 * a second temporary window while one is pending is refused.
 */
export async function setQueueWindow(
  file: string,
  batchSize: number,
  reason: string,
  until?: string,
  recordWake?: Pick<WindowWake, "id" | "conversation">,
): Promise<HeaderResult & { wakePending?: boolean }> {
  if (!Number.isInteger(batchSize) || batchSize < 0)
    throw new QueueError(`batch_size is a whole number ≥ 0, not ${batchSize}`);
  const why = reason.trim();
  if (why === "" || /[\n\r]/.test(why)) throw new QueueError("the reason is one non-empty line");
  const task = until === undefined ? undefined : UNTIL_RE.exec(until.trim())?.[1];
  if (until !== undefined && (task === undefined || !ID_RE.test(task)))
    throw new QueueError(`until is "<TASK-ID> done", not "${until}"`);
  return writing(
    file,
    e => {
      const wake = recordWake === undefined ? undefined : pendingWindowWake(e.queue);
      if (
        wake?.knob === undefined &&
        wake?.to === batchSize &&
        task !== undefined &&
        task === windowUntilOf(e.queue.header)?.task &&
        why === e.queue.batchComment
      )
        return { from: batchSize, to: batchSize, reason: why, until: task, wakePending: true };
      const result = applyQueueWindow(e, batchSize, why, task);
      const pending =
        result.from === result.to
          ? wake
          : recordWake !== undefined && result.from < result.to
            ? { ...recordWake, from: result.from, to: result.to }
            : undefined;
      if (!pending) return result;
      e.doc.set(WINDOW_WAKE, pending);
      return { ...result, wakePending: true };
    },
    lessonsEvery,
  );
}

function applyQueueWindow(
  e: Editable,
  batchSize: number,
  why: string,
  task?: string,
): HeaderResult {
  const pending = windowUntilOf(e.queue.header);
  const was = { size: e.queue.batchSize, reason: e.queue.batchComment ?? "" };
  if (task !== undefined) {
    const line = lineOf(e.queue, task);
    if (isClosedStatus(line.status))
      throw new QueueError(`${task} is ${line.status}: a window until its mark would never end`);
    if (pending !== undefined)
      throw new QueueError(
        `a window until ${pending.task} done is pending (it restores batch_size ${pending.batch_size}): set a plain window first, or wait for its mark`,
      );
  }
  if (task === undefined) e.doc.delete(WINDOW_UNTIL);
  if (was.size !== batchSize) e.doc.delete(WINDOW_WAKE);
  e.doc.set("batch_size", batchSize);
  if (e.doc.has("reason")) e.doc.set("reason", why);
  else {
    const top = e.doc.contents as YAMLMap;
    const at = top.items.findIndex(p => String((p.key as Scalar).value) === "batch_size");
    top.items.splice(at + 1, 0, e.doc.createPair("reason", why));
  }
  if (task !== undefined) {
    const top = e.doc.contents as YAMLMap;
    const at = top.items.findIndex(p => String((p.key as Scalar).value) === "tasks");
    top.items.splice(
      at < 0 ? top.items.length : at,
      0,
      e.doc.createPair(WINDOW_UNTIL, { task, batch_size: was.size, reason: was.reason }),
    );
  }
  return {
    from: was.size,
    to: batchSize,
    reason: why,
    ...(task !== undefined ? { until: task } : {}),
    ...(task === undefined && pending !== undefined ? { droppedUntil: pending.task } : {}),
  };
}

/** `batch_size 3 → 4  # why`, plus the temporary window's end or the one a plain window replaced. */
export function formatWindow(r: HeaderResult): string {
  const base = `batch_size ${r.from} → ${r.to}  # ${r.reason}`;
  if (r.until !== undefined)
    return `${base}\nuntil ${r.until} done: the mark of ${r.until} that leaves running (done, failed, dropped or released) puts batch_size ${r.from} back`;
  if (r.droppedUntil !== undefined)
    return `${base}\nthe pending window until ${r.droppedUntil} done is dropped: ${r.droppedUntil}'s mark will not put the old window back`;
  return base;
}

/**
 * The header keys that hold a limit in whole minutes ≥ 1, read by `staleTaskAfter`, `starvedAfter` and
 * `agentWatchAfter`.
 */
export const MINUTE_HEADER_KEYS = [
  "stale_task_after",
  "starved_after",
  "agent_ping_after",
  "agent_parent_after",
] as const;

/**
 * The header keys a tool may set besides the window (`batch_size` / `reason`): `archive_after_days`
 * a whole number ≥ 1, `reserve_slots` and `cloud_slots` a whole number ≥ 0, `cloud_account` the word `here` (the mark of the
 * account signed in is what is stored), `cloud_hold` only removed, `exclusive_hold` `yes` or `no`, `overlap` a mode, `base` and `review_base` a list of
 * `<abs repo>=<sha>`, `land_mode` `linear` or `merge`, `executor` `claude` or `codex` (the default of a line without one),
 * `merge_driver` `<name>=<command>`, `record_merge` driver names (the `merge` attribute values that merge JSON record
 * by record), `layout_check` `<driver>[,<driver>]=<command>` (`queue-layout.ts`), `land_test` / `record_file` / `land_branch` / `sync_build` one non-empty line, the limits of
 * {@link MINUTE_HEADER_KEYS} a whole number of minutes ≥ 1; each removed with `null`.
 */
export const SETTABLE_HEADER_KEYS: readonly string[] = [
  "archive_after_days",
  "lessons_every",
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
  "reserve_slots",
  "cloud_slots",
  "cloud_account",
  "cloud_hold",
  "executor",
  ...MINUTE_HEADER_KEYS,
];

/** How bundled `batch-task` lands a branch (header `land_mode:`, absent = `linear`): one fast-forwarded commit, or `git merge --no-ff`. */
export const LAND_MODES = ["linear", "merge"] as const;

export type HeaderValue = number | string | readonly string[];

export interface HeaderKeyResult {
  readonly key: string;
  /** The value before (`undefined` = the key was absent). */
  readonly from: string | undefined;
  /** The value after (`undefined` = the key is now absent). */
  readonly to: HeaderValue | undefined;
}

function checkHeaderValue(key: string, value: HeaderValue): void {
  if (key === "exclusive_hold") {
    if (value !== "yes" && value !== "no")
      throw new QueueError(`${key} is yes or no (null removes it), not ${String(value)}`);
  } else if (key === "overlap") {
    if (typeof value !== "string" || !(OVERLAP_MODES as readonly string[]).includes(value))
      throw new QueueError(
        `${key} is one of ${OVERLAP_MODES.join(", ")} (null removes it), not ${String(value)}`,
      );
  } else if (key === "base" || key === "review_base") {
    const list = typeof value === "string" ? [value] : value;
    if (
      typeof list === "number" ||
      list.length === 0 ||
      !list.every(b => /^(?:\/|[A-Za-z]:[\\/])\S*=\S+$/.test(b))
    )
      throw new QueueError(
        `${key} is a list of <absolute repo path>=<sha> entries (null removes it), not ${String(value)}`,
      );
  } else if (key === "land_mode") {
    if (typeof value !== "string" || !(LAND_MODES as readonly string[]).includes(value))
      throw new QueueError(
        `${key} is one of ${LAND_MODES.join(", ")} (null removes it = linear), not ${String(value)}`,
      );
  } else if (key === "merge_driver") {
    if (typeof value !== "string" || !/^[A-Za-z0-9_.-]+=[^\r\n]*\S[^\r\n]*$/.test(value))
      throw new QueueError(
        `${key} is <name>=<command> on one line, the git merge driver the rebase runs (null removes it), not ${String(value)}`,
      );
  } else if (key === "record_merge") {
    const names = typeof value === "string" ? splitList(value) : value;
    if (
      typeof names === "number" ||
      names.length === 0 ||
      !names.every(n => /^[A-Za-z0-9_.-]+$/.test(n))
    )
      throw new QueueError(
        `${key} is a list of merge driver names, as \`.gitattributes\` writes them in merge=<name> (null removes it), not ${String(value)}`,
      );
  } else if (key === "layout_check") {
    if (typeof value !== "string" || !LAYOUT_CHECK_SHAPE.test(value))
      throw new QueueError(
        `${key} is <driver>[,<driver>]=<command> on one line: the merge= names that merge by structure, then the command that says which changed files are layout only (null removes it), not ${String(value)}`,
      );
  } else if (key === "executor") {
    if (typeof value !== "string" || executorValue(value) === null)
      throw new QueueError(
        `${key} is one of ${EXECUTORS.join(", ")} (null removes it = claude), not ${String(value)}`,
      );
  } else if (key === "reserve_slots" || key === "cloud_slots") {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
      throw new QueueError(`${key} is a whole number ≥ 0 (null removes it), not ${String(value)}`);
  } else if (key === "cloud_account") {
    if (value !== "here")
      throw new QueueError(
        `${key} takes \`here\`: the account signed in now (null removes it), not ${String(value)}`,
      );
  } else if (key === "cloud_hold") {
    throw new QueueError(`${key} is written by the engine; null removes it`);
  } else if (key === "archive_after_days") {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
      throw new QueueError(`${key} is a whole number ≥ 1 (null removes it), not ${String(value)}`);
  } else if ((MINUTE_HEADER_KEYS as readonly string[]).includes(key)) {
    // safe integers only: a larger number is written in exponent form, which the key's reader refuses
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
      throw new QueueError(
        `${key} is a whole number of minutes ≥ 1 (null removes it), not ${String(value)}`,
      );
  } else if (typeof value !== "string" || value.trim() === "" || /[\r\n]/.test(value))
    throw new QueueError(`${key} is one non-empty line (null removes it)`);
}

/** Validate an explicit interval before a multi-key header call writes anything. */
export function validateLessonsEveryValue(file: string, value: HeaderValue): void {
  const raw = String(value);
  parseLessonsEvery(file, raw);
  if (typeof value !== "number")
    throw new QueueError(
      `${file}: lessons_every: "${raw}" is not a whole number of lands (1 or more)`,
    );
}

/**
 * One header key of {@link SETTABLE_HEADER_KEYS} under the lock: `value` set or changed, `null`
 * removes it. The window (`batch_size` / `reason`) and every other key stay as they are; an unknown
 * key and a value the key does not take are refused, nothing written.
 */
export async function setQueueHeaderKey(
  file: string,
  key: string,
  value: HeaderValue | null,
): Promise<HeaderKeyResult> {
  return (await setQueueHeader(file, undefined, [[key, value]])).keys[0];
}

/** What a pick would admit; nothing from a queue the pick refuses. */
function admissibleIds(queue: Queue): string[] {
  try {
    return planPick(queue).admitted.map(a => a.id);
  } catch {
    return [];
  }
}

/**
 * The reserve raise of a header write that makes a line admissible: the pick admits one after it that it
 * did not before (only an answered wait, an `urgent` line or a returned cloud result can take a reserve slot). Undefined otherwise,
 * so such a raise wakes nobody.
 */
function reserveRaise(before: Queue, after: Queue): Raise | undefined {
  if (after.reserveSlots <= before.reserveSlots) return undefined;
  const had = new Set(admissibleIds(before));
  return admissibleIds(after).some(id => !had.has(id))
    ? { knob: "reserve", from: before.reserveSlots, to: after.reserveSlots }
    : undefined;
}

/** Sets a top-level key; a new one goes above `tasks:`. */
function setHeaderKey(e: Editable, key: string, value: unknown): void {
  const node = e.doc.createNode(value);
  if (e.doc.has(key)) {
    e.doc.set(key, node);
    return;
  }
  const top = e.doc.contents as YAMLMap;
  const at = top.items.findIndex(p => String((p.key as Scalar).value) === "tasks");
  top.items.splice(at < 0 ? top.items.length : at, 0, e.doc.createPair(key, node));
}

/** The mark of the account signed in now, for `cloud_account: here`. */
function cloudAccountMark(): string {
  const mark = accountMark();
  if (mark === undefined)
    throw new QueueError(
      "cloud_account: Claude Code's config here names no claude.ai account to record (`claude auth login`)",
    );
  return mark;
}

/**
 * The cloud window belongs to the account it was opened under: a write that opens it records that account's mark when the
 * header has none, and one that removes `cloud_slots` takes the window's own keys with it. A later change of the number
 * never moves the mark: another account needs the person's word, `cloud_account: here`.
 */
function settleCloudAccount(
  e: Editable,
  keys: readonly (readonly [string, HeaderValue | null])[],
): void {
  const slots = keys.find(([key]) => key === "cloud_slots")?.[1];
  if (slots === null) for (const key of ["cloud_account", "cloud_hold"]) e.doc.delete(key);
  if (typeof slots !== "number" || slots === 0 || e.doc.has("cloud_account")) return;
  const mark = accountMark();
  if (mark !== undefined) setHeaderKey(e, "cloud_account", mark);
}

/**
 * Apply a window and header keys atomically, validating their combined state before writing. A grown window
 * covers a reserve raised in the same call; else `reserveRaise` is set, and `recordWake` records its wake.
 */
export async function setQueueHeader(
  file: string,
  window: { batchSize: number; reason: string; until?: string } | undefined,
  keys: readonly (readonly [string, HeaderValue | null])[],
  recordWake?: Pick<WindowWake, "id" | "conversation">,
): Promise<{
  window?: HeaderResult;
  keys: HeaderKeyResult[];
  reserveRaise?: Raise;
  wakePending?: true;
}> {
  let task: string | undefined;
  let why = "";
  if (window !== undefined) {
    if (!Number.isInteger(window.batchSize) || window.batchSize < 0)
      throw new QueueError(`batch_size is a whole number ≥ 0, not ${window.batchSize}`);
    why = window.reason.trim();
    if (why === "" || /[\n\r]/.test(why)) throw new QueueError("the reason is one non-empty line");
    task = window.until === undefined ? undefined : UNTIL_RE.exec(window.until.trim())?.[1];
    if (window.until !== undefined && (task === undefined || !ID_RE.test(task)))
      throw new QueueError(`until is "<TASK-ID> done", not "${window.until}"`);
  }
  for (const [key, value] of keys) {
    if (!SETTABLE_HEADER_KEYS.includes(key))
      throw new QueueError(
        `${key} is not a header key a tool sets (${listedKeys(SETTABLE_HEADER_KEYS)}; the window is batch_size + reason)`,
      );
    if (value !== null && key === "lessons_every") validateLessonsEveryValue(file, value);
    else if (value !== null) checkHeaderValue(key, value);
  }
  return writing(
    file,
    e => {
      const result =
        window === undefined ? undefined : applyQueueWindow(e, window.batchSize, why, task);
      const results = keys.map(([key, value]) => {
        const given = value === null ? null : typeof value === "object" ? [...value] : value;
        const stored = key === "cloud_account" && given !== null ? cloudAccountMark() : given;
        const from = e.queue.header[key]?.trim() || undefined;
        if (stored === null) e.doc.delete(key);
        else setHeaderKey(e, key, stored);
        return { key, from, to: stored ?? undefined };
      });
      settleCloudAccount(e, keys);
      const done = { window: result, keys: results };
      if (!keys.some(([key]) => key === "reserve_slots")) return done;
      const next = parseQueue(e.doc.toString(YAML_OUT), e.queue.file, e.queue.archived);
      // a pending wake of another reserve value no longer matches the header: drop its record
      if (next.reserveSlots !== e.queue.reserveSlots && pendingWindowWake(e.queue)?.knob)
        e.doc.delete(WINDOW_WAKE);
      const raise =
        result !== undefined && result.to > result.from ? undefined : reserveRaise(e.queue, next);
      if (raise === undefined) return done;
      if (recordWake === undefined) return { ...done, reserveRaise: raise };
      e.doc.set(WINDOW_WAKE, { ...recordWake, ...raise });
      return { ...done, reserveRaise: raise, wakePending: true as const };
    },
    lessonsEvery,
  );
}

/** `archive_after_days 30 → 7`, `exclusive_hold (none) → no`: what a header key set did. */
export function formatHeaderKey(r: HeaderKeyResult): string {
  return `${r.key} ${r.from ?? "(none)"} → ${r.to === undefined ? "(none)" : typeof r.to === "object" ? r.to.join(", ") : r.to}`;
}

// Reasons that say nothing about a line itself: with `explain` they fold into one summary line each.
const BLANK_WHY: ReadonlySet<string> = new Set([
  "window full",
  "paused (batch_size 0)",
  RESERVE_WHY,
  LANDS_WAIT,
]);
const BLANK_NAMES = 5;

/**
 * The `--explain` lines: a line with a substantive reason (`after:`, `overlaps`, `⏸`, …) by name in
 * file order, then one line per blank reason (`N lines: window full — first: A, B …`). `all` = one
 * line per pending line.
 */
export function explainLines(reasons: PickResult["reasons"], mode: boolean | "all"): string[] {
  if (mode === false) return [];
  if (mode === "all") return reasons.map(x => `  ${x.id}: ${x.why}`);
  const out = reasons.filter(x => !BLANK_WHY.has(x.why)).map(x => `  ${x.id}: ${x.why}`);
  for (const why of BLANK_WHY) {
    const ids = reasons.filter(x => x.why === why).map(x => x.id);
    if (ids.length === 0) continue;
    if (ids.length === 1) out.push(`  ${ids[0]}: ${why}`);
    else {
      const more = ids.length > BLANK_NAMES ? " …" : "";
      out.push(
        `  ${ids.length} lines: ${why} — first: ${ids.slice(0, BLANK_NAMES).join(", ")}${more}`,
      );
    }
  }
  return out;
}

/** The pick's reasons; with `all`, each returned result says that it is one, and an admitted one has a row for it. */
function withReturned(r: PickResult, mode: boolean | "all"): PickResult["reasons"] {
  if (mode !== "all" || r.returned === undefined) return r.reasons;
  const back = new Set(r.returned);
  const refused = new Set(r.reasons.map(x => x.id));
  return [
    ...r.returned.filter(id => !refused.has(id)).map(id => ({ id, why: LANDS_HERE })),
    ...r.reasons.map(x =>
      back.has(x.id) && !x.why.startsWith(LANDS_HERE)
        ? { id: x.id, why: `${x.why} (${LANDS_HERE})` }
        : x,
    ),
  ];
}

/**
 * Why each pending line is not in the cloud window. Lines with one reason share a row, and a refusal the ordinary part of
 * `--explain` already spelled is not repeated; a dry run names every line of a row, a real pick the first few. `all` = one
 * row per line.
 */
function cloudExplainLines(r: PickResult, mode: boolean | "all"): string[] {
  const reasons = r.cloud?.reasons ?? [];
  if (mode === false || reasons.length === 0) return [];
  const head = "  not in the cloud window:";
  if (mode === "all") return [head, ...reasons.map(x => `    ${x.id}: ${x.why}`)];
  const above = new Map(r.reasons.map(x => [x.id, x.why]));
  const rows = new Map<string, string[]>();
  for (const x of reasons) {
    const why = above.get(x.id) === x.why ? "the reason above" : x.why;
    rows.set(why, [...(rows.get(why) ?? []), x.id]);
  }
  return [
    head,
    ...[...rows].map(([why, ids]) => {
      if (ids.length === 1) return `    ${ids[0]}: ${why}`;
      const named = r.dryRun ? ids : ids.slice(0, BLANK_NAMES);
      return `    ${ids.length} lines: ${why} — ${named.join(", ")}${named.length < ids.length ? " …" : ""}`;
    }),
  ];
}

/** The window as the pick summary's first line spells it: `batch_size N`, above 0 ` (+R reserve)`, and with the header's key `, cloud_slots C`. */
export function pickWindowText(
  batchSize: number,
  reserveSlots: number | undefined,
  cloudSlots?: number,
): string {
  const reserve =
    reserveSlots === undefined || reserveSlots === 0 ? "" : ` (+${reserveSlots} reserve)`;
  return `batch_size ${batchSize}${reserve}${cloudSlots === undefined ? "" : `, cloud_slots ${cloudSlots}`}`;
}

/** The window the first line of a pick summary was computed under; undefined when the text is no pick summary. */
export function pickSummaryWindow(
  summary: string,
): Pick<Queue, "batchSize" | "reserveSlots" | "cloudSlots"> | undefined {
  const m =
    /^queue [^\n]*?: batch_size (\d+)(?: \(\+(\d+) reserve\))?(?:, cloud_slots (\d+))?, running /u.exec(
      summary,
    );
  if (m === null) return undefined;
  const cloud: string | undefined = m[3];
  return {
    batchSize: Number(m[1]),
    reserveSlots: Number(m[2] ?? 0),
    ...(cloud !== undefined ? { cloudSlots: Number(cloud) } : {}),
  };
}

/** The summary's rows on the cloud window: what this pick put into it, and settings that do not read. */
function cloudSummaryLines(cloud: CloudPick): string[] {
  const out: string[] = [];
  if (cloud.admitted.length > 0)
    out.push(
      `into the cloud window: ${cloud.admitted.map(a => a.id).join(", ")} (each needs a cloud session; start no session for it here)`,
    );
  if (cloud.settingsError !== undefined)
    out.push(
      `warning: no line goes to the cloud window by default, the project's settings do not read: ${cloud.settingsError}`,
    );
  return out;
}

/** The pick's summary: counts, a pause, why nothing was admitted, and (with `explain`) why pending lines wait. */
export function formatPickSummary(r: PickResult, explain: boolean | "all"): string {
  const out: string[] = [];
  const count = (ids: readonly string[]): string =>
    `${ids.length}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}`;
  const cloudHeld = (r.cloud?.running.length ?? 0) + (r.cloud?.admitted.length ?? 0);
  out.push(
    `queue ${r.file}: ${pickWindowText(r.batchSize, r.reserveSlots, r.cloud?.slots)}, running ${count(r.running)}, ` +
      (r.cloud !== undefined ? `in the cloud ${count(r.cloud.running)}, ` : "") +
      `pending ${r.pending}, admitted ${r.admitted.length}${r.dryRun ? " (dry run)" : ""}`,
  );
  // without a returned result the text is what it was: nothing names the cloud to a queue that never used it
  const reserveTakers =
    r.returned === undefined
      ? "answered waits and urgent lines"
      : "answered waits, urgent lines and returned cloud results";
  if (r.batchSize === 0)
    out.push(
      `window 0 — ${r.reserveSlots ? `ordinary lines paused; ${reserveTakers} use the reserve` : "paused"}${r.cloud?.slots ? "; the cloud window takes its lines" : ""}${r.batchComment ? `: ${r.batchComment}` : ""}`,
    );
  if (r.cloud !== undefined) out.push(...cloudSummaryLines(r.cloud));
  if (r.awaiting !== undefined && r.awaiting.length > 0)
    out.push(`awaiting a human (no slot held): ${r.awaiting.join(", ")}`);
  if (r.admitted.length === 0)
    out.push(
      r.code === QUEUE_EXIT.WAIT
        ? r.running.length > 0
          ? "nothing admitted: wait for a running line to end"
          : cloudHeld > 0
            ? "nothing admitted here and nothing runs here: wait for a line of the cloud window to come back"
            : "nothing admitted and nothing runs: wait for a human answer (`answer`), then refill"
        : r.code === QUEUE_EXIT.PAUSED
          ? `nothing admitted and nothing runs: paused (${r.reserveSlots ? `ordinary lines wait for the window; ${reserveTakers} still use the reserve` : "the pending lines wait for the window"})`
          : "nothing admitted and nothing runs: the queue is done (what stays pending is blocked)",
    );
  if (r.deadAfter !== undefined && r.deadAfter.length > 0)
    out.push(
      `${r.deadAfter.length} line(s) blocked by a dead after: (the line it names failed or was dropped, with no split_into): ${r.deadAfter.map(d => `${d.id} → ${d.dead.join(", ")}`).join("; ")} — ${DEAD_AFTER_FIX}`,
    );
  out.push(...(r.starved ?? []));
  if (r.archived !== undefined && r.archived.length > 0)
    out.push(`archived ${r.archived.length} old line(s) (archive_after_days)`);
  for (const o of r.overtakes ?? []) out.push(o);
  for (const g of r.gateHints ?? []) out.push(`warning: ${g}`);
  for (const repo of r.probeStalls ?? []) out.push(`warning: ${probeStallWarning(repo)}`);
  for (const o of r.outsideTouches ?? [])
    out.push(`warning: ${o.id} ${OUTSIDE_NOTE}${o.files.join(", ")}`);
  for (const s of r.outsideStalls ?? []) {
    const after =
      s.cut === true
        ? `with the pick's ${Math.round(probeLimits.budgetMs / 1000)} s of probes spent`
        : `after ${Math.round(probeLimits.timeoutMs / 1000)} s`;
    out.push(
      `warning: git probe of ${s.id}'s branch changes timed out in ${s.tree} (${after}): its recorded outside_touches stand`,
    );
  }
  if (r.slowPick !== undefined) out.push(r.slowPick);
  for (const b of r.outsideBusy ?? [])
    out.push(
      `warning: ${b.id}'s branch changes are not measured, git is at work in ${b.tree} (${b.why}): its recorded outside_touches stand`,
    );
  for (const f of r.layoutFailures ?? [])
    out.push(
      f.id === undefined
        ? `warning: ${f.why}: no file is released`
        : `warning: layout_check of ${f.id} ${f.why}: still claimed: ${f.files.join(", ")}`,
    );
  if (r.curator !== undefined) out.push(r.curator);
  out.push(...explainLines(withReturned(r, explain), explain));
  if (explain !== false)
    for (const o of r.layoutOnly ?? [])
      out.push(`  ${o.id}: layout only, not claimed: ${o.files.join(", ")}`);
  if (explain !== false && r.unionIgnored !== undefined && r.unionIgnored.length > 0)
    out.push(`  ignored (merge=union): ${r.unionIgnored.join(", ")}`);
  out.push(...cloudExplainLines(r, explain));
  for (const u of r.unknownKeys) out.push(unknownKeyNotice(u.id, u.keys));
  return out.join("\n");
}

/**
 * `ID\tmodel\teffort\trepo\tworkflow\tdifficulty\tkind` — one admitted line as the exec form prints it
 * (`-` = no resolved workflow / `difficulty:`; `kind` is `feature` when the line has none); a resumed wait adds a
 * column `resume=<session>` and, when linked, `driver=<id>`: its session goes on; a reserve slot adds `reserve`.
 */
/** One admitted line as `formatTask` printed it, read back; `-` columns stay `-`. */
export interface AdmittedRow {
  readonly id: string;
  readonly model: string;
  readonly effort: string;
  readonly repo: string;
  readonly workflow: string;
  readonly difficulty: string;
  readonly kind: string;
  readonly resume?: string;
  readonly driver?: string;
  readonly reserve?: true;
  readonly executor?: string;
}

/** The admitted lines of a pick's stdout (`formatTask`'s rows); any other line is skipped. */
export function parseAdmittedRows(stdout: string): AdmittedRow[] {
  const rows: AdmittedRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const cols = line.split("\t");
    if (cols.length < 7 || cols.slice(0, 7).some(c => c === "")) continue;
    const [id, model, effort, repo, workflow, difficulty, kind, ...rest] = cols;
    const tail = (key: string) =>
      rest.find(c => c.startsWith(`${key}=`))?.slice(key.length + 1) || undefined;
    const resume = tail("resume");
    const driver = tail("driver");
    const executor = tail("executor");
    rows.push({
      id,
      model,
      effort,
      repo,
      workflow,
      difficulty,
      kind,
      ...(resume !== undefined ? { resume } : {}),
      ...(driver !== undefined ? { driver } : {}),
      ...(rest.includes("reserve") ? { reserve: true as const } : {}),
      ...(executor !== undefined ? { executor } : {}),
    });
  }
  return rows;
}

export function formatTask(a: AdmittedTask, driver?: string): string {
  const row = [a.id, a.model, a.effort, a.repo, a.workflow ?? "-", a.difficulty ?? "-", a.kind];
  if (a.resume !== undefined) {
    row.push(`resume=${a.resume}`);
    if (driver !== undefined) row.push(`driver=${driver}`);
  }
  if (a.reserve === true) row.push("reserve");
  if (a.executor !== undefined) row.push(`executor=${a.executor}`);
  return row.join("\t");
}
