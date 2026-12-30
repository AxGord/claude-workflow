// The cloud side of a line's step: the engine of a session that a cloud window started keeps one small file on a status branch
// of `origin`, and the engine that started it reads it there (`cloud-status.ts`). Everywhere else this does nothing: without
// the record of such a run (`recordCloudRun`) no pass goes further than looking for it.
//
// One pass a minute, as the reader makes, pushes only when the step changed: a state that came and went in between costs no
// push. The branch holds one commit that each push replaces; where origin takes no replacement the commits follow each other.
import {
  askedHere,
  type CloudMark,
  type CloudStatus,
  type CloudStep,
  cloudRunHere,
  GateSchema,
  keepAsked,
  STATUS_FILE,
  tellableStep,
  tookHere,
} from "./cloud-status.js";
import { openQuestionOf } from "./cloud-question.js";
import { commitOfFile, haveTip, holdsOnly, originHeads, pushRef, refOf } from "./cloud-git.js";
import type { Loader } from "./loader.js";
import type { Pool } from "./pool.js";
import { STALE_AFTER_DEFAULTS, staleAfter } from "./stale.js";
import type { Storage } from "./storage.js";
import type { SessionState } from "./types.js";

export const PUBLISH_PASS_MS = 60_000;
/** The longest pause after pushes that origin refused. */
const REFUSED_PAUSE_MAX_MS = 60 * 60_000;

export interface CloudPublisherDeps {
  readonly storage: Pick<Storage, "readWhere">;
  readonly loader: Pick<Loader, "get">;
  readonly pool: Pick<Pool, "heldBy">;
  readonly stateDir: string;
  readonly now?: () => number;
}

const newest = (sessions: readonly SessionState[]): SessionState | undefined =>
  [...sessions].sort((a, b) => b.started_at.localeCompare(a.started_at)).at(0);

const frameOf = (s: SessionState) => s.stack[s.active_frame];

const isAbout = (s: SessionState, task: string): boolean =>
  s.context.slice === task || s.context.task === task;

/** The row a gate of `sessions` runs now: the newest lease whose label names the line, without the line's id. */
function gateRow(
  pool: CloudPublisherDeps["pool"],
  sessions: ReadonlySet<string>,
  task: string,
): string | undefined {
  try {
    const rows = pool
      .heldBy({ sessions, dirs: [] })
      .filter(e => e.started !== undefined && e.label.split(/\s+/).includes(task))
      .sort((a, b) => (b.started ?? 0) - (a.started ?? 0));
    const words = rows.at(0)?.label.split(/\s+/);
    const row = GateSchema.safeParse(words?.filter(w => w !== task && w !== "").join(" "));
    return row.success ? row.data : undefined;
  } catch {
    return undefined; // an unreadable pool names no row
  }
}

/**
 * Where the line's task stands on this machine; undefined while no session of it lives, or when a name in it is not a plain one.
 * With `questions` also what it waits on, asked by the deepest session that asks.
 */
export function stepOf(
  task: string,
  deps: Pick<CloudPublisherDeps, "storage" | "loader" | "pool">,
  questions = false,
): CloudStep | undefined {
  const live = deps.storage.readWhere(h => h.live);
  const ids = new Set(live.map(s => s.session_id));
  const tops = (of: readonly SessionState[], within: ReadonlySet<string>) =>
    newest(of.filter(s => !within.has(s.parent_session_id ?? "")));
  const about = live.filter(s => isAbout(s, task));
  // before its claim the task's session does not name the line; the machine runs nothing else
  const top = tops(about, new Set(about.map(s => s.session_id))) ?? tops(live, ids);
  if (top === undefined) return undefined;
  const tree = new Set([top.session_id]);
  let leaf = top;
  let ask = questions ? openQuestionOf(top, deps.loader) : undefined;
  for (;;) {
    const child = newest(live.filter(s => s.parent_session_id === leaf.session_id));
    if (child === undefined || tree.has(child.session_id)) break;
    tree.add(child.session_id);
    leaf = child;
    if (questions) ask = openQuestionOf(leaf, deps.loader) ?? ask;
  }
  const own = frameOf(top);
  const at = frameOf(leaf);
  const state = deps.loader.get(at.workflow)?.states[at.current_state];
  const waitsForPerson = state?.human !== undefined || leaf.human_wait?.state === at.current_state;
  const visits = own.state_visits[own.current_state] ?? 0;
  const gate = gateRow(deps.pool, tree, task);
  return tellableStep({
    workflow: own.workflow,
    state: own.current_state,
    ...(leaf === top ? {} : { child: { workflow: at.workflow, state: at.current_state } }),
    since: leaf.history.filter(h => h.to !== undefined).at(-1)?.at ?? leaf.started_at,
    limit_s: waitsForPerson || ask !== undefined ? 0 : staleAfter(state),
    ...(visits > 1 ? { round: visits } : {}),
    ...(gate !== undefined ? { gate } : {}),
    ...(ask !== undefined ? { ask } : {}),
  });
}

export class CloudPublisher {
  private readonly _deps: CloudPublisherDeps;
  private readonly _now: () => number;
  private _timer: NodeJS.Timeout | undefined;
  private _passing = false;
  /** The step last pushed. */
  private _told: string | undefined;
  /** The commit the branch stands at: null = it is not there, undefined = origin was not asked yet. */
  private _tip: string | null | undefined;
  /** The commit of the last push, taken or not. */
  private _sent: string | undefined;
  /** Origin refused to replace a commit: each one follows the last. */
  private _following = false;
  /** The branch is not this run's any more, or never was: nothing is pushed again. */
  private _over = false;
  private _refused = 0;
  private _pausedUntil = 0;

  constructor(deps: CloudPublisherDeps) {
    this._deps = deps;
    this._now = deps.now ?? Date.now;
  }

  public arm(): void {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this.pass().catch((err: unknown) => console.error("Cloud status:", err));
    }, PUBLISH_PASS_MS);
    this._timer.unref();
  }

  public async pass(): Promise<void> {
    if (this._over || this._passing) return;
    const mark = cloudRunHere(this._deps.stateDir);
    if (mark === undefined) return;
    this._passing = true;
    try {
      const asked = mark.questions ? askedHere(this._deps.stateDir) : undefined;
      const at = stepOf(mark.task, this._deps, mark.questions) ?? this._closed(asked);
      // a machine that waits is stopped within minutes, so a question, and its end, goes out at every pass until origin has it
      if (!at?.ask && !asked && this._now() < this._pausedUntil) return;
      const took = mark.questions ? tookHere(this._deps.stateDir) : undefined;
      const step = at && took ? { ...at, took } : at;
      const told = JSON.stringify(step);
      if (step === undefined || told === this._told) return;
      const status: CloudStatus = {
        v: 1,
        task: mark.task,
        run: mark.run,
        ...step,
        changed: new Date(this._now()).toISOString(),
      };
      if (await this._push(mark.cwd, mark, JSON.stringify(status))) {
        this._told = told;
        this._refused = 0;
        if (mark.questions) keepAsked(this._deps.stateDir, step);
      } else {
        this._refused++;
        const pause = Math.min(REFUSED_PAUSE_MAX_MS, PUBLISH_PASS_MS * 2 ** this._refused);
        this._pausedUntil = this._now() + pause;
      }
    } finally {
      this._passing = false;
    }
  }

  /**
   * The step `asked` without its question, once the session that asked has ended: no live session tells of it any more. It
   * waits for nobody, so it may not say that it stands for ever: the launching machine would take the run for a live one.
   */
  private _closed(asked: CloudStep | undefined): CloudStep | undefined {
    if (asked?.ask === undefined) return undefined;
    const { ask, ...rest } = asked;
    const lives = this._deps.storage.readWhere(h => h.live).some(s => s.session_id === ask.session);
    return lives ? undefined : { ...rest, limit_s: STALE_AFTER_DEFAULTS.prompt };
  }

  private async _push(repo: string, mark: CloudMark, text: string): Promise<boolean> {
    const ref = refOf(mark.branch);
    if (this._tip === undefined) {
      const heads = await originHeads(repo, [ref]);
      if (typeof heads === "string") return false;
      const tip = heads.get(ref) ?? null;
      // the name comes from a text: a branch that holds anything but a status is never overwritten
      if (tip !== null) {
        if (!(await haveTip(repo, ref, tip))) return false;
        if (!(await holdsOnly(repo, tip, STATUS_FILE))) {
          this._end(`${mark.branch} of origin holds something else than a status`);
          return false;
        }
      }
      this._tip = tip;
    }
    if (await this._put(repo, ref, text, this._following)) return true;
    const heads = await originHeads(repo, [ref]);
    if (typeof heads === "string") return false;
    const tip = heads.get(ref) ?? null;
    // the push arrived and only its answer was lost
    if (tip !== null && tip === this._sent) {
      this._tip = tip;
      return true;
    }
    if (tip !== this._tip) {
      // the machine that started the run removed the branch with the line's land
      this._end(`${mark.branch} was removed or replaced on origin`);
      return false;
    }
    if (this._tip === null || this._following) return false;
    this._following = await this._put(repo, ref, text, true);
    return this._following;
  }

  private async _put(repo: string, ref: string, text: string, follow: boolean): Promise<boolean> {
    const tip = this._tip ?? null;
    const commit = await commitOfFile(
      repo,
      STATUS_FILE,
      text,
      follow && tip !== null ? tip : undefined,
    );
    this._sent = commit;
    if (commit === undefined || !(await pushRef(repo, ref, commit, tip))) return false;
    this._tip = commit;
    return true;
  }

  private _end(why: string): void {
    this._over = true;
    console.error(`Cloud status: ${why}; no step is told any more`);
  }
}
