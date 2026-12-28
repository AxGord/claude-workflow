// Runs the lines a queue's cloud window holds (`window: cloud`, docs/queue.md § Cloud window): starts a cloud session for each,
// waits for the branch it leaves its result on, and hands the line back for its land. Off unless the queue has `cloud_slots:`
// and the project's settings have `cloud.run`.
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
// pane and the dashboard, and takes the branch off origin once the line has ended.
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
  type KeptRun,
  parseCloudStatus,
  readKeptRuns,
  STATUS_FILE,
  STATUS_MAX_BYTES,
  withCloudMark,
  writeKeptRuns,
} from "./cloud-status.js";
import type { Engine } from "./engine.js";
import { handbacksOf, retireHandbacks, textId } from "./handback.js";
import { ownerPid } from "./owner-pid.js";
import { projectRoot } from "./pool.js";
import { shellCommand } from "./posix-shell.js";
import { type CloudRun, projectCloudRun, withLineId } from "./project-settings.js";
import {
  afterLines,
  cloudHoldOf,
  inCloudWindow,
  landedShaOf,
  markQueue,
  type Queue,
  type QueueLine,
  readQueue,
  releaseFromCloud,
  resolveRepo,
  returnFromCloud,
  setCloudSession,
  setCloudWait,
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
/** After this many refusals of origin to remove a status branch it is left there: the next run of the line takes it over. */
const REMOVALS_MAX = 5;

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
    const lines = queue.lines.filter(inCloudWindow);
    const settings = lines.length === 0 ? undefined : projectCloudRun(path.dirname(file));
    const waits = new Set<string>();
    const kept = readKeptRuns(this._deps.stateDir, file);
    const had = JSON.stringify([...kept]);
    try {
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
    // a reason that no longer holds is not told any more
    const stale = (id: string): boolean =>
      id.startsWith(WAIT_PREFIX) && ![...waits].some(w => id.startsWith(w));
    const have = handbacksOf(this._deps.storage.read(dispatcher)?.context ?? {});
    if (have.some(h => h.acked === undefined && stale(h.id)))
      await retireHandbacks(this._deps.storage, dispatcher, h => stale(h.id));
  }

  private async _lines(pass: Pass, queue: Queue, lines: readonly QueueLine[]): Promise<void> {
    const byRepo = new Map<string, QueueLine[]>();
    for (const l of lines) {
      const repo = resolveRepo(queue, l);
      if (repo === null) {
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
        if (line.meta.cloud_started !== undefined) {
          if (typeof heads === "string")
            await this._unasked(
              pass,
              line,
              `origin of ${path.basename(repo)} did not answer: ${heads}`,
            );
          else {
            await this._readStep(pass, line, repo, heads);
            await this._collect(pass, line, repo, heads);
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

  private async _tell(pass: Pass, line: QueueLine, id: string, text: string): Promise<void> {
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
        ? withCloudMark(brief.stdout, { task: line.id, run: at, branch: status })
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

  /** The run is past its limit: the time a start may take while it named no session, else the project's time limit. */
  private _late(pass: Pass, line: QueueLine): boolean {
    const limit =
      line.meta.cloud_session === undefined ? START_LOST_MS : pass.run.time_limit_hours * HOUR_MS;
    return !(this._now() - Date.parse(line.meta.cloud_started ?? "") < limit);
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

  /** What the session of `line` told of its step since the last pass. A status that does not read, or of an earlier run, changes nothing. */
  private async _readStep(
    pass: Pass,
    line: QueueLine,
    repo: string,
    heads: ReadonlyMap<string, string>,
  ): Promise<void> {
    const started = line.meta.cloud_started;
    if (pass.run.status_branch === undefined || started === undefined) return;
    const branch = withLineId(pass.run.status_branch, line.id);
    const had = pass.kept.get(line.id);
    const kept: KeptRun =
      had?.run === started && had.branch === branch ? had : { run: started, branch, repo };
    const asked = new Date(this._now()).toISOString();
    const sha = heads.get(refOf(branch));
    if (sha === undefined || sha === kept.sha) {
      pass.kept.set(line.id, { ...kept, asked });
      return;
    }
    if (!(await haveTip(repo, refOf(branch), sha))) return;
    const at = await fileAt(repo, sha, STATUS_FILE, STATUS_MAX_BYTES);
    const status = "text" in at ? parseCloudStatus(at.text, line.id, started) : undefined;
    pass.kept.set(line.id, { ...kept, sha, asked, ...(status ? { status } : {}) });
  }

  /** Takes the status branch of every line that ended (`done`, `dropped`, archived) off origin. A failed line keeps it: a retry goes on with it. */
  private async _removeEnded(file: string, runs: Map<string, KeptRun>): Promise<void> {
    const statuses = new Map(readQueue(file).lines.map(l => [l.id, l.status]));
    for (const [id, kept] of [...runs]) {
      const status = statuses.get(id);
      if (status !== undefined && status !== "done" && status !== "dropped") continue;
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

  private async _collect(
    pass: Pass,
    line: QueueLine,
    repo: string,
    heads: ReadonlyMap<string, string>,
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
    if (!this._late(pass, line)) return;
    await this._fail(
      pass,
      line,
      link === undefined
        ? `its start was cut off, and a session may run: look for ${line.id} at https://claude.ai/code before a retry`
        : `no result on ${branch} after ${pass.run.time_limit_hours} h, the time limit`,
      link,
    );
  }
}
