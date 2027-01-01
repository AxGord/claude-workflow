// Runs the lines a queue's cloud window holds (`window: cloud`, docs/queue.md § Cloud window): starts a cloud session for each,
// waits for the branch it leaves its result on, and hands the line back for its land. Off unless the queue has `cloud_slots:`
// and the project's settings have `cloud.run`. A line failed for time is still asked after: its run may be alive.
//
// One pass a minute in the server of the conversation that owns the queue's dispatching session: that conversation's Claude
// account is the one a session is started under. The pass keeps nothing in memory that matters. The line itself says where
// its run stands (`cloud_started`, `cloud_session`, `cloud_wait`), so a restarted server goes on from the file, and one
// `git ls-remote` per repository asks after every line at once.
//
// What a session leaves is data from another machine: one named file is read out of the fetched branch, its first line decides,
// and nothing of it is checked out or run. The client's questions are never answered here (`cloud-launch.ts`).
//
// With `cloud.run.status_branch` the same pass reads the step each session tells of itself (`cloud-status.ts`) for the plan
// pane and the dashboard, and takes the branch off origin once the line has ended. With `cloud.run.questions` that status may
// hold a question: it is told to the main conversation, and its answer is sent until the session says that it took it.
import path from "node:path";
import { accountMark } from "./cloud-account.js";
import {
  fileAt,
  git,
  hasCommit,
  haveTip,
  holdsOnly,
  originHeads,
  pushRef,
  refOf,
  run,
} from "./cloud-git.js";
import {
  briefRefusal,
  type CloudLaunch,
  type CloudLaunchOutcome,
  launchCloudSession,
  plainLine,
} from "./cloud-launch.js";
import {
  cloudAnswerMessage,
  isPresentRun,
  removeCloudAnswer,
  sendToCloudSession,
  writeCloudAnswer,
} from "./cloud-question.js";
import {
  type CloudAnswer,
  type CloudAsk,
  type CloudStatus,
  type KeptRun,
  parseCloudStatus,
  readCloudAnswer,
  readKeptRuns,
  STATUS_FILE,
  STATUS_MAX_BYTES,
  stepName,
  stoodPastLimit,
  withCloudMark,
  writeKeptRuns,
} from "./cloud-status.js";
import type { Engine } from "./engine.js";
import { CLOUD_ASK_PREFIX, handbacksOf, retireHandbacks, textId } from "./handback.js";
import { ownerPid } from "./owner-pid.js";
import { projectRoot } from "./pool.js";
import { shellCommand } from "./posix-shell.js";
import { type CloudRun, projectCloudRun, withLineId } from "./project-settings.js";
import {
  afterLines,
  cloudHoldOf,
  inCloudWindow,
  isOverdueCloudLine,
  landedShaOf,
  markQueue,
  type Queue,
  type QueueLine,
  readQueue,
  releaseFromCloud,
  resolveRepo,
  returnFromCloud,
  setCloudOverdue,
  setCloudSession,
  setCloudWait,
  settleOverdueCloud,
  takeCloudStart,
} from "./queue.js";
import type { Storage } from "./storage.js";
import { type TrustStore, untrustedReason } from "./trust.js";
import { dispatcherSessionsOf } from "./window-nudge.js";

export const CLOUD_PASS_MS = 60_000;
const FIRST_PASS_MS = 5_000;
/** A start with no session link after this long was cut off with its server. */
const START_LOST_MS = 10 * 60_000;
const BRIEF_TIMEOUT_MS = 120_000;
const RESULT_MAX_BYTES = 1_000_000;
const HOUR_MS = 3_600_000;
/** A run that still tells its step ends at this many times the time limit: one that loops for ever still ends. */
const RUN_CAP = 3;
/** After this many refusals of origin to remove a status branch it is left there: the next run of the line takes it over. */
const REMOVALS_MAX = 5;
/** An answer is sent this often before main is told that the session did not take it. */
const SENDS_MAX = 3;
/** How long the first message may stand with no receipt; each next one twice as long as the one before. */
const RECEIPT_MS = 10 * 60_000;

/** The branch the lands of `repo` go to: the header's `land_branch:` when the repo has it, else origin's default, else `main` or `master`. */
async function landBranch(queue: Queue, repo: string): Promise<string> {
  const exists = async (b: string): Promise<boolean> =>
    (await git(repo, "show-ref", "--verify", "-q", `refs/heads/${b}`)).code === 0;
  const named = queue.header.land_branch?.trim();
  if (named && (await exists(named))) return named;
  const head = await git(repo, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD");
  if (head.code === 0) return head.stdout.trim().replace(/^origin\//, "");
  return (await exists("main")) ? "main" : "master";
}

export type CloudVerdict =
  | { readonly kind: "ready" }
  | { readonly kind: "stopped"; readonly why: string }
  | { readonly kind: "none"; readonly why: string };

/** What the first line of a result file says. */
export function verdictOf(text: string): CloudVerdict {
  const first = text.split(/\r?\n/, 1)[0].trim();
  if (first === "RESULT: READY") return { kind: "ready" };
  const m = /^RESULT: STOPPED\b[\s:]*(.*)$/u.exec(first);
  if (m !== null) return { kind: "stopped", why: plainLine(m[1], 400) || "no reason given" };
  return { kind: "none", why: `its first line is "${plainLine(first, 120)}"` };
}

/** The verdict of the result branch at `sha`; undefined when it could not be fetched now. */
async function readVerdict(
  repo: string,
  ref: string,
  sha: string,
  file: string,
): Promise<CloudVerdict | undefined> {
  if (!(await haveTip(repo, ref, sha))) return undefined;
  const at = await fileAt(repo, sha, file, RESULT_MAX_BYTES);
  return "text" in at ? verdictOf(at.text) : { kind: "none", why: at.why };
}

export interface CloudWatchDeps {
  readonly storage: Pick<Storage, "readWhere" | "read" | "update">;
  readonly engine: Pick<Engine, "recordHandback" | "pickOnQueueWrite">;
  /** Whether the project's own commands (`cloud.run.brief`) may run: the rule of its workflows' exec states. */
  readonly trust: TrustStore;
  /** The engine's state directory: what is known of each run's step is kept there. */
  readonly stateDir: string;
  readonly launch?: (launch: CloudLaunch) => Promise<CloudLaunchOutcome>;
  /** Posts a message into a cloud session; answers why it was not taken. */
  readonly send?: typeof sendToCloudSession;
  /** The Claude Code process whose dispatching sessions this watch serves. */
  readonly owner?: number;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

/** One queue at one pass. */
interface Pass {
  readonly file: string;
  readonly dispatcher: string;
  readonly run: CloudRun;
  /** The reasons that hold at this pass, each as the start of its hand-back's id. */
  readonly waits: Set<string>;
  /** The reasons the lines had when the pass began. */
  readonly stood: ReadonlySet<string>;
  /** The runs that have a status branch, by line: what was read of each. */
  readonly kept: Map<string, KeptRun>;
  /** A line left the window: its slot, or its land, is for the next pick. */
  moved: boolean;
  /** The client asked or refused: nothing more is started at this pass. */
  held: boolean;
}

const WAIT_PREFIX = "CLOUD:wait:";
const waitIdOf = (reason: string): string => `${WAIT_PREFIX}${textId(reason)}:`;

const agoOf = (ms: number): string => {
  const min = Math.max(0, Math.round(ms / 60_000));
  return min < 120 ? `${min} min` : `${Math.round(min / 60)} h`;
};

/** A line with this status, or none in the queue any more, needs no status branch. */
const isOver = (status: QueueLine["status"] | undefined): boolean =>
  status === undefined || status === "done" || status === "dropped";

export class CloudWatch {
  private readonly _deps: CloudWatchDeps;
  private readonly _launch: NonNullable<CloudWatchDeps["launch"]>;
  private readonly _now: () => number;
  private _timer: NodeJS.Timeout | undefined;
  private _passing = false;

  constructor(deps: CloudWatchDeps) {
    this._deps = deps;
    this._launch = deps.launch ?? (l => launchCloudSession(l));
    this._now = deps.now ?? Date.now;
  }

  /** Starts the watch: a pass soon after the server's start, then one a minute, never two at a time. */
  public arm(): void {
    if (this._timer) return;
    const tick = (): void => {
      this.pass().catch((err: unknown) => console.error("Cloud watch:", err));
    };
    setTimeout(tick, FIRST_PASS_MS).unref();
    this._timer = setInterval(tick, CLOUD_PASS_MS);
    this._timer.unref();
  }

  public async pass(): Promise<void> {
    if (this._passing) return;
    this._passing = true;
    try {
      for (const [file, dispatcher] of this._queues())
        await this._queue(file, dispatcher).catch((err: unknown) =>
          console.error(`Cloud watch of ${file}:`, err),
        );
    } finally {
      this._passing = false;
    }
  }

  /** The queues whose dispatching session belongs to this conversation, each with that session. */
  private _queues(): Map<string, string> {
    const owner = this._deps.owner ?? ownerPid();
    const out = new Map<string, string>();
    for (const s of this._deps.storage.readWhere(h => h.live && typeof h.queueFile === "string")) {
      const file = s.context.queue_file;
      if (typeof file !== "string" || s.context.claude_code_pid !== owner) continue;
      if (dispatcherSessionsOf([s], file).length > 0 && !out.has(file)) out.set(file, s.session_id);
    }
    return out;
  }

  private async _queue(file: string, dispatcher: string): Promise<void> {
    const queue = readQueue(file);
    const lines = queue.lines.filter(l => inCloudWindow(l) || isOverdueCloudLine(l));
    const settings = lines.length === 0 ? undefined : projectCloudRun(path.dirname(file));
    const waits = new Set<string>();
    const kept = readKeptRuns(this._deps.stateDir, file);
    const had = JSON.stringify([...kept]);
    try {
      // first: a start of the same line takes the place of what is kept of its last run
      await this._settleEnded(queue, dispatcher, kept);
      if (settings !== undefined) {
        const pass: Pass = {
          file,
          dispatcher,
          run: settings,
          waits,
          stood: new Set(lines.flatMap(l => l.meta.cloud_wait ?? [])),
          kept,
          moved: false,
          held: false,
        };
        await this._lines(pass, queue, lines);
        if (pass.moved) await this._deps.engine.pickOnQueueWrite(file);
      }
      if (kept.size > 0) await this._removeEnded(file, kept);
    } finally {
      if (JSON.stringify([...kept]) !== had) writeKeptRuns(this._deps.stateDir, file, kept);
    }
    // a reason that no longer holds is not told any more, nor a question that no longer stands
    const asks = this._standing(file, kept);
    const stale = (h: { readonly id: string; readonly session?: string }): boolean =>
      h.id.startsWith(WAIT_PREFIX)
        ? ![...waits].some(w => h.id.startsWith(w))
        : h.session?.startsWith(CLOUD_ASK_PREFIX) === true && !asks.has(h.session);
    const have = handbacksOf(this._deps.storage.read(dispatcher)?.context ?? {});
    if (have.some(h => h.acked === undefined && stale(h)))
      await retireHandbacks(this._deps.storage, dispatcher, stale);
  }

  /** The questions of `file`'s cloud lines that wait for an answer of this side. */
  private _standing(file: string, runs: ReadonlyMap<string, KeptRun>): ReadonlySet<string> {
    const lines = new Map(readQueue(file).lines.map(l => [l.id, l]));
    const out = new Set<string>();
    for (const [id, { asking, ...run }] of runs) {
      if (asking === undefined || !isPresentRun(lines.get(id), run)) continue;
      const answer = readCloudAnswer(this._deps.stateDir, asking.id);
      if (answer === undefined || answer.gave_up) out.add(CLOUD_ASK_PREFIX + asking.id);
    }
    return out;
  }

  /** The questions of runs that are over: an answer one of them did not take is told. */
  private async _settleEnded(
    queue: Queue,
    dispatcher: string,
    runs: Map<string, KeptRun>,
  ): Promise<void> {
    for (const [id, kept] of [...runs]) {
      const { asking, ...run } = kept;
      const line = queue.lines.find(l => l.id === id);
      if (asking === undefined || isPresentRun(line, run)) continue;
      const answer = readCloudAnswer(this._deps.stateDir, asking.id);
      // the run's result may come before the status that names the answer it took
      const last = (answer && (await this._lastTold(id, run))) ?? kept;
      if (
        answer?.due !== undefined &&
        answer.refused === undefined &&
        last.status?.took?.ask !== asking.id &&
        this._now() < Date.parse(answer.due) &&
        !isOver(line?.status) &&
        [undefined, run.run].includes(line?.meta.cloud_started)
      )
        continue;
      await this._settle({ dispatcher }, { id }, asking.id, last, "its run was over");
      runs.set(id, run);
    }
  }

  /** Question `ask` does not stand any more: its answer is dropped, and told when the session took none or another one. */
  private async _settle(
    pass: Pick<Pass, "dispatcher">,
    line: Pick<QueueLine, "id">,
    ask: string,
    kept: KeptRun,
    why: string,
  ): Promise<void> {
    const answer = readCloudAnswer(this._deps.stateDir, ask);
    if (answer === undefined) return;
    const took = kept.status?.took;
    const used = took?.ask === ask ? took.route : undefined;
    if (used !== answer.route)
      await this._tell(
        pass,
        line,
        `CLOUD:${line.id}:answer:${ask}:${answer.at}`,
        used === undefined
          ? `the answer \`${answer.route}\` to its question came late and was not used: ${why}`
          : `the cloud session had taken the earlier answer \`${used}\`, so \`${answer.route}\` was not used`,
      );
    removeCloudAnswer(this._deps.stateDir, ask);
  }

  /** The question the session of `line` waits on: told once, and its answer sent until the session says that it took it. */
  private async _question(pass: Pass, line: QueueLine): Promise<void> {
    const kept = pass.kept.get(line.id);
    if (pass.run.questions !== true || !kept?.status || !isPresentRun(line, kept)) return;
    const { ask } = kept.status;
    const { asking, ...run } = kept;
    let since = this._now();
    if (asking !== undefined) {
      since = Date.parse(asking.since);
      if (asking.id !== ask?.id) {
        await this._settle(pass, line, asking.id, kept, "the cloud session had moved on");
        run.waited_ms = (run.waited_ms ?? 0) + this._now() - since;
        since = this._now();
      }
    }
    pass.kept.set(line.id, {
      ...run,
      ...(ask ? { asking: { id: ask.id, since: new Date(since).toISOString() } } : {}),
    });
    if (ask === undefined) return;
    const answer = readCloudAnswer(this._deps.stateDir, ask.id);
    if (answer === undefined) await this._tellQuestion(pass, line, ask, kept.status.workflow);
    else if (!answer.gave_up) await this._sendAnswer(pass, line, ask, answer);
  }

  private async _tellQuestion(
    pass: Pass,
    line: QueueLine,
    ask: CloudAsk,
    workflow: string,
  ): Promise<void> {
    const session = CLOUD_ASK_PREFIX + ask.id;
    await this._deps.engine.recordHandback(pass.dispatcher, {
      id: `${ask.kind}:${session}`,
      kind: ask.kind,
      task: line.id,
      session,
      text: [
        `${ask.kind} task=${line.id} session=${session} question=${plainLine(ask.text, 120)}`,
        `  asked in the cloud at ${ask.state} (visit ${ask.visit}, task workflow ${workflow}): "${ask.text}"`,
        `  answers: ${ask.routes.join(" | ")}`,
        `  its session: ${line.meta.cloud_session ?? "not known"}`,
      ].join("\n"),
    });
  }

  private async _sendAnswer(
    pass: Pass,
    line: QueueLine,
    ask: CloudAsk,
    answer: CloudAnswer,
  ): Promise<void> {
    const now = this._now();
    if (answer.due !== undefined && now < Date.parse(answer.due)) return;
    const { cloud_session: link = "", cloud_started: at = "" } = line.meta;
    if (answer.tries >= SENDS_MAX) {
      writeCloudAnswer(this._deps.stateDir, ask.id, { ...answer, gave_up: true });
      const why =
        answer.refused === undefined
          ? "it was sent, and the session does not say that it took it"
          : `the client could not send it: "${answer.refused}"`;
      await this._tell(
        pass,
        line,
        `CLOUD:${line.id}:answer:${ask.id}:${answer.at}`,
        `the answer \`${answer.route}\` was not taken after ${SENDS_MAX} attempts: ${why}. Look at ${link}; the same \`answer\` call on ${CLOUD_ASK_PREFIX}${ask.id} sends it again`,
      );
      return;
    }
    const refused = await (this._deps.send ?? sendToCloudSession)(
      link,
      cloudAnswerMessage(line.id, at, ask, answer),
    );
    const pause = refused === undefined ? RECEIPT_MS * 2 ** answer.tries : CLOUD_PASS_MS;
    writeCloudAnswer(this._deps.stateDir, ask.id, {
      ...answer,
      tries: answer.tries + 1,
      due: new Date(now + pause).toISOString(),
      refused,
    });
  }

  private async _lines(pass: Pass, queue: Queue, lines: readonly QueueLine[]): Promise<void> {
    const byRepo = new Map<string, QueueLine[]>();
    for (const l of lines) {
      const repo = resolveRepo(queue, l);
      if (repo === null) {
        if (isOverdueCloudLine(l)) continue;
        const why = `its repo: ${l.meta.repo ?? ""} is not on this machine`;
        if (l.meta.cloud_started !== undefined) await this._unasked(pass, l, why);
        else await this._wait(pass, l, why);
      } else byRepo.set(repo, [...(byRepo.get(repo) ?? []), l]);
    }
    const ready: { line: QueueLine; repo: string }[] = [];
    const bar = this._windowBar(queue);
    // held, paused or taken out of the header: a line with no session yet goes back, a started one is waited for
    const closed = cloudHoldOf(queue) !== undefined || !queue.cloudSlots;
    for (const [repo, group] of byRepo) {
      const branch = await landBranch(queue, repo);
      const heads = await originHeads(repo, [
        refOf(branch),
        ...[pass.run.result_branch, pass.run.status_branch].flatMap(b =>
          b === undefined ? [] : group.map(l => refOf(withLineId(b, l.id))),
        ),
      ]);
      const unstarted: QueueLine[] = [];
      for (const line of group) {
        if (isOverdueCloudLine(line)) {
          if (typeof heads !== "string") await this._collectLate(pass, line, repo, heads);
        } else if (line.meta.cloud_started !== undefined) {
          if (typeof heads === "string")
            await this._unasked(
              pass,
              line,
              `origin of ${path.basename(repo)} did not answer: ${heads}`,
            );
          else {
            const unread = await this._readStep(pass, line, repo, heads);
            await this._question(pass, line);
            await this._collect(pass, line, repo, heads, unread);
          }
        } else if (closed) pass.moved = (await releaseFromCloud(pass.file, line.id)) || pass.moved;
        else unstarted.push(line);
      }
      if (unstarted.length === 0) continue;
      const base = typeof heads === "string" ? null : await this._baseBar(repo, branch, heads);
      for (const line of unstarted) {
        if (bar === null && typeof heads === "string") {
          await this._noAnswer(
            pass,
            line,
            `origin of ${path.basename(repo)} did not answer: ${heads}`,
          );
          continue;
        }
        const why =
          bar ??
          base ??
          (typeof heads === "string" ? null : this._leftoverBar(pass, line, heads)) ??
          (await this._afterBar(queue, line));
        if (why !== null) await this._wait(pass, line, why);
        else ready.push({ line, repo });
      }
    }
    // last: a start takes up to minutes, and the results that are back do not wait for it
    for (const { line, repo } of ready) {
      // the account may have changed while the line before was started
      if (pass.held || this._windowBar(queue) !== null) return;
      await this._start(pass, line, repo);
    }
  }

  /** Why no session is started for any line of the queue now: the project's trust, the account. */
  private _windowBar(queue: Queue): string | null {
    if ((this._deps.platform ?? process.platform) === "win32")
      return "a cloud session is started from macOS or Linux only";
    const root = projectRoot(path.dirname(queue.file));
    if (this._deps.trust.projectTrust(root) === undefined)
      return `the settings' cloud.run.brief is a command of the project, and ${untrustedReason(root, this._deps.trust)}`;
    const word = "`queue_header` with `cloud_account: here` allows the account signed in now";
    const mine = accountMark();
    if (mine === undefined)
      return "the Claude account of this conversation is not known, so no cloud session is started under it";
    const opened = queue.header.cloud_account?.trim();
    if (!opened)
      return `the header names no account the cloud window was opened under; on the user's word, ${word}`;
    if (opened !== mine)
      return `this conversation runs under another Claude account than the one the cloud window was opened under; it waits for that account, or, on the user's word, ${word}`;
    return null;
  }

  /** Why a clone of origin would not hold what this checkout holds of `branch`; null when it would. */
  private async _baseBar(
    repo: string,
    branch: string,
    heads: ReadonlyMap<string, string>,
  ): Promise<string | null> {
    const name = path.basename(repo);
    const tip = heads.get(refOf(branch));
    if (tip === undefined) return `origin of ${name} has no branch ${branch}`;
    const at = (await git(repo, "symbolic-ref", "-q", "--short", "HEAD")).stdout.trim();
    if (at !== branch)
      return `${name} has ${at === "" ? "no branch" : at} checked out, and a cloud session clones the branch checked out, not ${branch}`;
    if (!(await haveTip(repo, refOf(branch), tip)))
      return `${branch} of origin could not be fetched into ${name}`;
    return (await git(repo, "merge-base", "--is-ancestor", refOf(branch), tip)).code === 0
      ? null
      : `${branch} of ${name} has commits that origin has not: push it, or the session starts from an old base`;
  }

  /** The result branch of an earlier run: the new session could not push its own, and the old one would be read as its result. */
  private _leftoverBar(
    pass: Pass,
    line: QueueLine,
    heads: ReadonlyMap<string, string>,
  ): string | null {
    const branch = withLineId(pass.run.result_branch, line.id);
    return heads.has(refOf(branch))
      ? `origin still has ${branch} of an earlier run: read it, then \`git push origin --delete ${branch}\``
      : null;
  }

  /** A line of `after:` that landed on this machine only; null when origin has them all. */
  private async _afterBar(queue: Queue, line: QueueLine): Promise<string | null> {
    for (const dep of afterLines(queue, line)) {
      const sha = landedShaOf(dep);
      const repo = resolveRepo(queue, dep);
      if (sha === undefined || repo === null || !(await hasCommit(repo, sha))) continue;
      const branch = await landBranch(queue, repo);
      const heads = await originHeads(repo, [refOf(branch)]);
      if (typeof heads === "string")
        return `origin of ${path.basename(repo)}, where its after: ${dep.id} landed, did not answer`;
      const tip = heads.get(refOf(branch));
      const there =
        tip !== undefined &&
        (await haveTip(repo, refOf(branch), tip)) &&
        (await git(repo, "merge-base", "--is-ancestor", sha, tip)).code === 0;
      if (!there)
        return `its after: ${dep.id} landed as ${sha.slice(0, 8)} in ${path.basename(repo)}, and origin does not have it on ${branch}: push it`;
    }
    return null;
  }

  /** Keeps the line unstarted for `why`, told once for as long as the reason holds, whatever the number of its lines. */
  private async _wait(pass: Pass, line: QueueLine, why: string): Promise<void> {
    const reason = plainLine(why, 700);
    const wait = waitIdOf(reason);
    if (!pass.waits.has(wait)) {
      pass.waits.add(wait);
      const told = handbacksOf(this._deps.storage.read(pass.dispatcher)?.context ?? {}).some(h =>
        h.id.startsWith(wait),
      );
      if (!told || !pass.stood.has(reason))
        await this._tell(
          pass,
          line,
          `${wait}${this._now()}`,
          `no cloud session is started: ${reason}`,
        );
    }
    await setCloudWait(pass.file, line.id, reason);
  }

  /** Origin did not answer: likely over by the next pass, so the line's row says it and nobody is told; a reason it had stands. */
  private async _noAnswer(pass: Pass, line: QueueLine, why: string): Promise<void> {
    const had = line.meta.cloud_wait;
    if (had === undefined) await setCloudWait(pass.file, line.id, plainLine(why, 300));
    else pass.waits.add(waitIdOf(had));
  }

  private async _tell(
    pass: Pick<Pass, "dispatcher">,
    line: Pick<QueueLine, "id">,
    id: string,
    text: string,
  ): Promise<void> {
    await this._deps.engine.recordHandback(pass.dispatcher, {
      id,
      kind: "CLOUD",
      task: line.id,
      text: `CLOUD task=${line.id}: ${text}`,
    });
  }

  private async _fail(pass: Pass, line: QueueLine, why: string, link?: string): Promise<void> {
    const text = `the cloud run failed: ${why}${link === undefined ? "" : `; session ${link}`}`;
    const r = await markQueue(pass.file, line.id, "failed", text, {
      from: "cloud",
      ifRunning: true,
    });
    if (r.skipped === true) return;
    pass.moved = true;
    // one record per run: its start names it
    await this._tell(
      pass,
      line,
      `CLOUD:${line.id}:${line.meta.cloud_started ?? this._now()}`,
      text,
    );
  }

  private async _start(pass: Pass, line: QueueLine, repo: string): Promise<void> {
    const at = new Date(this._now()).toISOString();
    if (!(await takeCloudStart(pass.file, line.id, at))) return;
    const started: QueueLine = { ...line, meta: { ...line.meta, cloud_started: at } };
    const root = projectRoot(path.dirname(pass.file));
    const brief = await run(
      shellCommand(process.env, undefined, root),
      ["-c", withLineId(pass.run.brief, line.id)],
      root,
      BRIEF_TIMEOUT_MS,
    );
    const bad =
      brief.code === 0
        ? briefRefusal(brief.stdout)
        : `exit ${brief.code}: ${plainLine(brief.stderr, 400)}`;
    if (bad !== null) {
      await this._fail(pass, started, `the project's brief command gave no brief: ${bad}`);
      return;
    }
    const status = pass.run.status_branch && withLineId(pass.run.status_branch, line.id);
    if (status) pass.kept.set(line.id, { run: at, branch: status, repo });
    const outcome = await this._launch({
      cwd: repo,
      brief: status
        ? withCloudMark(brief.stdout, {
            task: line.id,
            run: at,
            branch: status,
            ...(pass.run.questions ? { questions: true } : {}),
          })
        : brief.stdout,
      name: line.id,
      model: pass.run.model,
      permissionMode: pass.run.permission_mode,
    });
    if (outcome.kind === "started") {
      await setCloudSession(pass.file, line.id, outcome.link);
      return;
    }
    pass.held = true;
    const said = `"${plainLine(outcome.text, 600)}"`;
    if (outcome.kind === "silent") {
      await this._fail(
        pass,
        started,
        `the client named no session in time, and one may run: look for ${line.id} at https://claude.ai/code before a retry. Its screen: ${said}`,
      );
      return;
    }
    const hold =
      outcome.kind === "asks"
        ? `the Claude client asks a question only the user may answer: ${said}`
        : `the Claude client started no session: ${said}`;
    pass.moved = (await releaseFromCloud(pass.file, line.id, hold)) || pass.moved;
    await this._tell(
      pass,
      line,
      `CLOUD:${line.id}:${at}`,
      `the line went back, and the cloud window is held: ${hold}. Once the user has settled it (\`claude --cloud\` by hand in ${path.basename(repo)} shows it again), \`queue_header\` with \`cloud_hold: null\` goes on`,
    );
  }

  /** How long the run has run; the time spent waiting for an answer is no part of it. */
  private _ran(pass: Pass, line: QueueLine): number {
    const kept = pass.kept.get(line.id);
    const { waited_ms = 0, asking } = kept && isPresentRun(line, kept) ? kept : {};
    const waits = asking === undefined ? 0 : this._now() - Date.parse(asking.since);
    return this._now() - Date.parse(line.meta.cloud_started ?? "") - waited_ms - waits;
  }

  /** The step the present run told last; undefined without `status_branch` or before the first one. */
  private _status(pass: Pass, line: QueueLine): CloudStatus | undefined {
    const kept = pass.kept.get(line.id);
    return pass.run.status_branch !== undefined && kept && isPresentRun(line, kept)
      ? kept.status
      : undefined;
  }

  /** Nothing says that the run lives: no step was told, or the one told stands for longer than its state's own limit. */
  private _silent(pass: Pass, line: QueueLine): boolean {
    const status = this._status(pass, line);
    return status === undefined || stoodPastLimit(status, this._now());
  }

  /**
   * Tells main of a step that stands past its own limit, once for each step told; an answer the session took is such a
   * step too. The record is retired once a later step is told. The run goes on: only its time limit ends it.
   */
  private async _tellSilent(pass: Pass, line: QueueLine): Promise<void> {
    const status = this._status(pass, line);
    if (status === undefined || !stoodPastLimit(status, this._now())) return;
    const { changed, limit_s, took } = status;
    const { cloud_session: link, cloud_started: at } = line.meta;
    const id = `${WAIT_PREFIX}silent:${line.id}:${at}:${changed}`;
    pass.waits.add(id);
    await this._tell(
      pass,
      line,
      id,
      [
        `the cloud session is silent since ${changed} at ${stepName(status)}`,
        `  no new step for ${agoOf(this._now() - Date.parse(changed))}, and the state's limit is ${agoOf(limit_s * 1000)}${took === undefined ? "" : `; the last answer it took: \`${took.route}\``}`,
        `  its session: ${link ?? "not known"}`,
        "  look at it and answer it there, or `queue_mark` the line `failed` and then `running` with `retry`. The run is not failed for this",
      ].join("\n"),
    );
  }

  /**
   * The run is past its limit: the time a start may take while it named no session, else the project's time limit for a run
   * that is silent, and `RUN_CAP` times that for one that still tells its step. `unread` = its status branch moved and could
   * not be read, so it is not silent.
   */
  private _late(pass: Pass, line: QueueLine, unread = false): boolean {
    const started = line.meta.cloud_session !== undefined;
    const limit = started ? pass.run.time_limit_hours * HOUR_MS : START_LOST_MS;
    const ran = this._ran(pass, line);
    if (ran < limit) return false;
    if (!started || !(ran < limit * RUN_CAP)) return true;
    return !unread && this._silent(pass, line);
  }

  /** Why a started run is failed for time, with what its session told of its step, so that a live one is not retried. */
  private _overTime(pass: Pass, line: QueueLine, branch: string): string {
    const { time_limit_hours: hours, status_branch } = pass.run;
    if (status_branch === undefined)
      return `no result on ${branch} after ${hours} h, the time limit`;
    const limit =
      this._ran(pass, line) < hours * RUN_CAP * HOUR_MS
        ? `${hours} h, the time limit`
        : `${hours * RUN_CAP} h, the limit of a whole run (${RUN_CAP} times time_limit_hours)`;
    const status = this._status(pass, line);
    let told = "its session never told its step";
    if (status !== undefined) {
      const { changed } = status;
      const last = `at ${changed}, ${agoOf(this._now() - Date.parse(changed))} ago (${stepName(status)})`;
      told = this._silent(pass, line)
        ? `its session is silent: it last told its step ${last}`
        : `its session still told its step ${last}: do not retry it while it runs`;
    }
    return `no result on ${branch} after ${limit}; ${told}`;
  }

  /**
   * A started run whose result cannot be asked for now. Inside its limit the next pass asks again and nothing is said. Past
   * it the row says why and main is told once a run; the line is not failed, because the result may well be there.
   */
  private async _unasked(pass: Pass, line: QueueLine, why: string): Promise<void> {
    if (!this._late(pass, line)) return;
    const { cloud_session: link, cloud_started: at } = line.meta;
    const id = `${WAIT_PREFIX}overdue:${line.id}:${at}`;
    pass.waits.add(id);
    const text = `past its limit, and its result cannot be read: ${plainLine(why, 400)}`;
    await this._tell(
      pass,
      line,
      id,
      `the cloud run is ${text}; ${link === undefined ? "it named no session" : `session ${link}`}. It is asked for again every minute`,
    );
    await setCloudWait(pass.file, line.id, text);
  }

  /**
   * What the session of `line` told of its step since the last pass. A status that does not read, or of an earlier run,
   * changes nothing. True when the branch moved and its commit could not be fetched.
   */
  private async _readStep(
    pass: Pass,
    line: QueueLine,
    repo: string,
    heads: ReadonlyMap<string, string>,
  ): Promise<boolean> {
    const started = line.meta.cloud_started;
    if (pass.run.status_branch === undefined || started === undefined) return false;
    const branch = withLineId(pass.run.status_branch, line.id);
    const had = pass.kept.get(line.id);
    const kept: KeptRun =
      had?.run === started && had.branch === branch ? had : { run: started, branch, repo };
    const asked = new Date(this._now()).toISOString();
    const sha = heads.get(refOf(branch));
    if (sha === undefined || sha === kept.sha) {
      pass.kept.set(line.id, { ...kept, asked });
      return false;
    }
    const read = await this._statusAt(line.id, kept, sha);
    if (read !== undefined) pass.kept.set(line.id, { ...read, asked });
    return read === undefined;
  }

  /** `kept` with the status its branch holds at `sha`; undefined when that commit could not be fetched. */
  private async _statusAt(id: string, kept: KeptRun, sha: string): Promise<KeptRun | undefined> {
    if (!(await haveTip(kept.repo, refOf(kept.branch), sha))) return undefined;
    const at = await fileAt(kept.repo, sha, STATUS_FILE, STATUS_MAX_BYTES);
    const status = "text" in at ? parseCloudStatus(at.text, id, kept.run) : undefined;
    return { ...kept, sha, ...(status ? { status } : {}) };
  }

  /** `kept` with what its status branch holds now; undefined when origin does not say. */
  private async _lastTold(id: string, kept: KeptRun): Promise<KeptRun | undefined> {
    const ref = refOf(kept.branch);
    const heads = await originHeads(kept.repo, [ref]);
    const sha = typeof heads === "string" ? undefined : heads.get(ref);
    return sha === undefined ? undefined : this._statusAt(id, kept, sha);
  }

  /** Takes the status branch of every line that ended (`done`, `dropped`, archived) off origin. A failed line keeps it: a retry goes on with it. */
  private async _removeEnded(file: string, runs: Map<string, KeptRun>): Promise<void> {
    const statuses = new Map(readQueue(file).lines.map(l => [l.id, l.status]));
    for (const [id, kept] of [...runs]) {
      const status = statuses.get(id);
      if (!isOver(status)) continue;
      const ref = refOf(kept.branch);
      const heads = await originHeads(kept.repo, [ref]);
      if (typeof heads === "string") continue;
      const sha = heads.get(ref);
      if (sha !== undefined) {
        if (!(await haveTip(kept.repo, ref, sha))) continue;
        const ours = await holdsOnly(kept.repo, sha, STATUS_FILE);
        if (ours && !(await pushRef(kept.repo, ref, null, sha))) {
          const refused = (kept.refused ?? 0) + 1;
          if (refused < REMOVALS_MAX) {
            runs.set(id, { ...kept, refused });
            continue;
          }
          console.error(`Cloud watch: ${kept.branch} of ${id} could not be removed from origin`);
        }
      }
      runs.delete(id);
    }
  }

  /** A line failed for time: the result its run pushed since is taken as one in time is, or said and asked for no more. */
  private async _collectLate(
    pass: Pass,
    line: QueueLine,
    repo: string,
    heads: ReadonlyMap<string, string>,
  ): Promise<void> {
    const branch = withLineId(pass.run.result_branch, line.id);
    const sha = heads.get(refOf(branch));
    if (sha === undefined) return;
    const verdict = await readVerdict(repo, refOf(branch), sha, pass.run.result_file);
    if (verdict === undefined) return;
    const { cloud_started: at = "", cloud_session: link } = line.meta;
    const ready = verdict.kind === "ready";
    if (!(await settleOverdueCloud(pass.file, line.id, at, ready ? branch : undefined))) return;
    if (ready) pass.moved = true;
    const said = ready
      ? `the line is pending again for its land, with cloud_result: ${branch}`
      : verdict.kind === "stopped"
        ? `it stopped and says "${verdict.why}" (${branch}); the line stays failed`
        : `${branch} has no result: ${verdict.why}; the line stays failed`;
    await this._tell(
      pass,
      line,
      `CLOUD:${line.id}:late:${at}`,
      `the cloud run that was failed for time has left its result: ${said}${link === undefined ? "" : `; session ${link}`}`,
    );
  }

  private async _collect(
    pass: Pass,
    line: QueueLine,
    repo: string,
    heads: ReadonlyMap<string, string>,
    unread: boolean,
  ): Promise<void> {
    const link = line.meta.cloud_session;
    const branch = withLineId(pass.run.result_branch, line.id);
    const sha = heads.get(refOf(branch));
    const verdict =
      sha === undefined
        ? undefined
        : await readVerdict(repo, refOf(branch), sha, pass.run.result_file);
    if (sha !== undefined && verdict === undefined) {
      await this._unasked(pass, line, `${branch} is on origin and could not be fetched`);
      return;
    }
    if (line.meta.cloud_wait !== undefined) await setCloudWait(pass.file, line.id, undefined);
    if (verdict !== undefined) {
      if (verdict.kind === "ready") {
        await returnFromCloud(pass.file, line.id, branch);
        pass.moved = true;
      } else if (verdict.kind === "stopped")
        await this._fail(pass, line, `it stopped and says "${verdict.why}" (${branch})`, link);
      else await this._fail(pass, line, `${branch} has no result: ${verdict.why}`, link);
      return;
    }
    if (!this._late(pass, line, unread)) {
      // a branch that moved and could not be read is no silence
      if (!unread) await this._tellSilent(pass, line);
      return;
    }
    const why =
      link === undefined
        ? `its start was cut off, and a session may run: look for ${line.id} at https://claude.ai/code before a retry`
        : this._overTime(pass, line, branch);
    // before the mark: a failed line without the key is asked after no more
    await setCloudOverdue(pass.file, line.id);
    await this._fail(pass, line, `${why}; a result it pushes later is still taken`, link);
  }
}
