// The calibration evidence of a model-table change, like for like: which rows a commit changed, and for each changed
// (stage, band) the lands of that band split into process-shape cells, each judged on THAT STAGE's own spend. Pure;
// curator-counts.ts reads git and the ledger and calls it.
import { bandOf, reviewRounds, stageSpend } from "./calibration.js";
import type { LedgerEntry } from "./ledger.js";
import { DIFFICULTY_MAX, DIFFICULTY_MIN, ModelRangesSchema } from "./types.js";

/** A cell with fewer lands than this on either side is thin: its figures are noise, not evidence. */
export const THIN_BELOW = 5;

/** A stage's pick by difficulty (1..10): `model/effort`. */
export type StagePicks = ReadonlyMap<number, string>;

/** This many lands in a row on another row make a lasting switch; fewer are strays. */
export const LASTING = 5;

/** A session started before an edit of a row may still run the old one this long after it. */
const STRADDLE_MS = 2 * 86_400_000;

/** Cells that switch within this of one another come from one edit. */
const SAME_EDIT_MS = 3 * 86_400_000;

/** A lasting switch of the row the lands of one (stage, difficulty) recorded. */
export interface RowSwitch {
  readonly stage: string;
  readonly difficulty: number;
  readonly from: string;
  readonly to: string;
  /** When the last land seen on `from` before the switch started. */
  readonly lastOld: number;
  /** When the first land of the run on `to` ended. */
  readonly firstNew: number;
}

/** The rows a workflow's `model_table.review` names (`light` and the like), as `model/effort`. */
export function reviewVariants(doc: unknown): Set<string> {
  const review = (doc as { model_table?: { review?: unknown } } | null | undefined)?.model_table
    ?.review;
  const out = new Set<string>();
  for (const v of Object.values(review ?? {})) {
    const row = v as { model?: unknown; effort?: unknown } | null;
    if (typeof v === "string") out.add(v.trim().replace(/\s+/, "/"));
    else if (typeof row?.model === "string") out.add(`${row.model}/${String(row.effort)}`);
  }
  return out;
}

interface RanRow {
  readonly stage: string;
  readonly difficulty: number;
  readonly lands: { readonly started: number; readonly ended: number; readonly row: string }[];
}

/**
 * The lasting switches of the rows one workflow's lands recorded (`stages.<stage>`), per stage and difficulty. A
 * row is settled by `LASTING` lands in a row; fewer on another row (a Codex fallback, a session older than the
 * edit) change nothing. An escalated land ran above its difficulty's row and is not read, nor is a review that ran
 * on one of the table's review variants (`variants`, `reviewVariants`): that is a pick by the change, not an edit.
 */
export function rowSwitches(
  lands: readonly LedgerEntry[],
  variants: ReadonlySet<string> = new Set(),
): RowSwitch[] {
  const cells = new Map<string, RanRow>();
  for (const e of [...lands].sort((x, y) => Date.parse(x.ended_at) - Date.parse(y.ended_at))) {
    const { difficulty } = e;
    if (difficulty === undefined || (e.escalations ?? 0) > 0) continue;
    for (const [stage, ran] of Object.entries(e.stages ?? {})) {
      if (stage.startsWith("review") && variants.has(`${ran.model}/${ran.effort}`)) continue;
      const key = `${stage} ${difficulty}`;
      const cell = cells.get(key) ?? { stage, difficulty, lands: [] };
      cells.set(key, cell);
      cell.lands.push({
        started: Date.parse(e.started_at),
        ended: Date.parse(e.ended_at),
        row: `${ran.model}/${ran.effort}`,
      });
    }
  }
  const out: RowSwitch[] = [];
  for (const { stage, difficulty, lands: ran } of cells.values()) {
    let settled: string | undefined;
    let lastOld = 0;
    let run: { row: string; n: number; first: number } | undefined;
    for (const l of ran) {
      if (l.row === settled) {
        lastOld = Math.max(lastOld, l.started);
        run = undefined;
        continue;
      }
      if (run?.row === l.row) run.n++;
      else run = { row: l.row, n: 1, first: l.ended };
      if (run.n < LASTING) continue;
      if (settled !== undefined)
        out.push({ stage, difficulty, from: settled, to: run.row, lastOld, firstNew: run.first });
      settled = run.row;
      lastOld = l.started;
      run = undefined;
    }
  }
  return out;
}

/** Whether a commit at `at`, with these picks on each side of it, is the edit behind the switch. */
export function commitExplains(
  s: RowSwitch,
  at: number,
  before: ReadonlyMap<string, StagePicks>,
  after: ReadonlyMap<string, StagePicks>,
): boolean {
  return (
    at <= s.firstNew &&
    at >= s.lastOld - STRADDLE_MS &&
    before.get(s.stage)?.get(s.difficulty) !== s.to &&
    after.get(s.stage)?.get(s.difficulty) === s.to
  );
}

/** The switches of one edit: its date (the first land on a new row) and the picks it changed. */
export interface SwitchedTable {
  readonly at: number;
  /** The last land seen on an old row: the edit came after it, so the older side is counted back from here. */
  readonly lastOld: number;
  readonly was: ReadonlyMap<string, StagePicks>;
  readonly now: ReadonlyMap<string, StagePicks>;
}

/**
 * Switches that one edit can account for, as one change: the cell ran its old row up to the edit, and switched
 * soon after it, or as the same stage's same rows did (a rare difficulty lands later).
 */
export function switchedTables(switches: readonly RowSwitch[]): SwitchedTable[] {
  const groups: { at: number; switches: RowSwitch[] }[] = [];
  for (const s of [...switches].sort((x, y) => x.firstNew - y.firstNew)) {
    const group = groups.find(
      g =>
        s.lastOld < g.at + STRADDLE_MS &&
        !g.switches.some(o => o.stage === s.stage && o.difficulty === s.difficulty) &&
        (s.firstNew - g.at <= SAME_EDIT_MS ||
          g.switches.some(o => o.stage === s.stage && o.from === s.from && o.to === s.to)),
    );
    if (group) group.switches.push(s);
    else groups.push({ at: s.firstNew, switches: [s] });
  }
  return groups.map(g => {
    const was = new Map<string, Map<number, string>>();
    const now = new Map<string, Map<number, string>>();
    for (const s of g.switches) {
      was.set(s.stage, (was.get(s.stage) ?? new Map<number, string>()).set(s.difficulty, s.from));
      now.set(s.stage, (now.get(s.stage) ?? new Map<number, string>()).set(s.difficulty, s.to));
    }
    return {
      at: g.at,
      lastOld: Math.min(g.at, Math.max(...g.switches.map(s => s.lastOld))),
      was,
      now,
    };
  });
}

/** The picks written in a workflow revision, including revisions before the range migration. */
export function stagePicks(doc: unknown): Map<string, StagePicks> {
  const out = new Map<string, StagePicks>();
  const table = (doc as { model_table?: unknown } | null | undefined)?.model_table;
  if (typeof table !== "object" || table === null) return out;
  const t = table as { rows?: unknown; stages?: unknown };
  const stages = new Map(Object.entries(t.stages ?? {}));
  if (!stages.has("execute") && t.rows !== undefined) stages.set("execute", t.rows);
  for (const [name, values] of stages) {
    if (Array.isArray(values)) {
      out.set(name, legacyStagePicks(values));
      continue;
    }
    const rows = ModelRangesSchema.safeParse(values);
    if (!rows.success) continue;
    const picks = new Map<number, string>();
    for (const { from, upto, model, effort } of rows.data)
      for (let d = from; d <= upto; d++) picks.set(d, `${model}/${effort}`);
    out.set(name, picks);
  }
  return out;
}

function legacyStagePicks(rows: readonly unknown[]): StagePicks {
  const picks = new Map<number, string>();
  let from = DIFFICULTY_MIN;
  for (const r of rows) {
    const row = r as { upto?: unknown; model?: unknown; effort?: unknown } | null;
    if (typeof row?.upto !== "number" || typeof row.model !== "string") break;
    const effort = typeof row.effort === "string" ? row.effort : "-";
    for (let d = from; d <= Math.min(row.upto, DIFFICULTY_MAX); d++)
      picks.set(d, `${row.model}/${effort}`);
    from = Math.max(from, row.upto + 1);
  }
  return picks;
}

export interface RowChange {
  /** The difficulties the change covers, `4-6`. */
  readonly difficulties: string;
  readonly from: string;
  readonly to: string;
}

export interface ChangedStageBand {
  readonly stage: string;
  readonly band: string;
  readonly rows: readonly RowChange[];
}

const BANDS = ["1-3", "4-6", "7-10"];

/** The (stage, band) pairs whose pick differs between two tables, with the changed rows. A stage new on one side counts. */
export function changedRows(
  before: ReadonlyMap<string, StagePicks>,
  after: ReadonlyMap<string, StagePicks>,
): ChangedStageBand[] {
  const out: ChangedStageBand[] = [];
  for (const stage of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    for (const band of BANDS) {
      const rows: RowChange[] = [];
      let run: { lo: number; hi: number; from: string; to: string } | undefined;
      const flush = (): void => {
        if (run)
          rows.push({
            difficulties: run.lo === run.hi ? String(run.lo) : `${run.lo}-${run.hi}`,
            from: run.from,
            to: run.to,
          });
        run = undefined;
      };
      for (let d = DIFFICULTY_MIN; d <= DIFFICULTY_MAX; d++) {
        if (bandOf(d) !== band) continue;
        const from = before.get(stage)?.get(d) ?? "-";
        const to = after.get(stage)?.get(d) ?? "-";
        if (from === to) flush();
        else if (run && run.from === from && run.to === to) run.hi = d;
        else {
          flush();
          run = { lo: d, hi: d, from, to };
        }
      }
      flush();
      if (rows.length > 0) out.push({ stage, band, rows });
    }
  }
  return out;
}

export interface SideFigures {
  readonly n: number;
  /** The changed stage's own spend per land, USD. */
  readonly stage_usd_median: number | null;
  readonly stage_usd_mean: number | null;
  readonly review_rounds_mean: number | null;
  readonly escalations: number;
  readonly verdicts: Readonly<Record<string, number>>;
  /** Summed `counts.<findings_key>` over the lands that record it, when the job names the key. */
  readonly findings: number | null;
}

export interface Cell {
  /** The process shape: the stages that spent, and the review rounds (none, one, or more). */
  readonly shape: string;
  readonly before: SideFigures;
  readonly after: SideFigures;
  /** n below `THIN_BELOW` on either side: not evidence. */
  readonly thin: boolean;
}

export interface StageEvidence extends ChangedStageBand {
  readonly cells: readonly Cell[];
  /** Lands left out because the changed stage's spend is only a lower bound (an agent unmeasured). */
  readonly unmeasured_lands: number;
  /** Lands that recorded a row for the stage that is neither side's row for their difficulty. */
  readonly off_row_lands: number;
  /** False when every cell is thin: the answer is "not enough lands yet", not a verdict. */
  readonly enough: boolean;
  readonly note?: string;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return round2(s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2);
}

const mean = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : round2(xs.reduce((a, b) => a + b, 0) / xs.length);

/** The process shape of a land: the stages that spent (a hand-on to execute shows as an `execute` agent), and its review rounds. */
export function processShape(e: LedgerEntry): string {
  const stages = new Set<string>();
  for (const a of e.spend?.by_agent ?? []) if (a.stage !== undefined) stages.add(a.stage);
  const rounds = reviewRounds(e.visits);
  const r = rounds === 0 ? "no review round" : rounds === 1 ? "one review round" : "fix rounds";
  return `${[...stages].sort().join("+") || "-"}; ${r}`;
}

function figures(
  lands: readonly LedgerEntry[],
  stage: string,
  findingsKey: string | undefined,
): SideFigures {
  const usd = lands.map(e => stageSpend(e, stage).usd);
  const verdicts: Record<string, number> = {};
  for (const e of lands)
    if (e.verdict !== undefined) verdicts[e.verdict] = (verdicts[e.verdict] ?? 0) + 1;
  const recorded =
    findingsKey === undefined
      ? []
      : lands.flatMap(e => (e.counts?.[findingsKey] === undefined ? [] : [e.counts[findingsKey]]));
  return {
    n: lands.length,
    stage_usd_median: median(usd),
    stage_usd_mean: mean(usd),
    review_rounds_mean: mean(lands.map(e => reviewRounds(e.visits))),
    escalations: lands.reduce((a, e) => a + (e.escalations ?? 0), 0),
    verdicts,
    findings:
      findingsKey === undefined || recorded.length === 0
        ? null
        : recorded.reduce((a, b) => a + b, 0),
  };
}

/** The picks of the changed stage on each side of the commit (`stagePicks`), by difficulty. */
export interface SidePicks {
  readonly before: StagePicks;
  readonly after: StagePicks;
}

/**
 * The evidence of one changed (stage, band): `before` and `after` are the workflow's lands on each side of the
 * change by time. Only lands of the band at a difficulty whose row changed, whose changed stage spent and was fully
 * measured, are compared, grouped by process shape; a cell is judged on the stage's own spend, never the task's.
 * A land that recorded the model and effort its stage ran on (`stages.<stage>`) goes to the side whose row for its
 * difficulty it ran on, whatever its end time (a land that ran across the commit), and to neither when it ran on
 * another row (`off_row_lands`); a land without the record keeps its time side.
 */
export function stageEvidence(
  change: ChangedStageBand,
  before: readonly LedgerEntry[],
  after: readonly LedgerEntry[],
  picks: SidePicks,
  findingsKey?: string,
): StageEvidence {
  let unmeasured = 0;
  let offRow = 0;
  const b: LedgerEntry[] = [];
  const a: LedgerEntry[] = [];
  const place = (e: LedgerEntry, timeSide: LedgerEntry[]): void => {
    if (bandOf(e.difficulty) !== change.band || e.difficulty === undefined) return;
    const was = picks.before.get(e.difficulty);
    const now = picks.after.get(e.difficulty);
    if (was === now) return; // this difficulty's row did not change: the land is in neither side
    const s = stageSpend(e, change.stage);
    if (s.unmeasured > 0) {
      unmeasured++;
      return;
    }
    if (!s.measured) return;
    const ran = e.stages?.[change.stage];
    if (ran === undefined) {
      timeSide.push(e);
      return;
    }
    const row = `${ran.model}/${ran.effort}`;
    if (row === was) b.push(e);
    else if (row === now) a.push(e);
    else offRow++;
  };
  for (const e of before) place(e, b);
  for (const e of after) place(e, a);
  const shapes = [...new Set([...b, ...a].map(processShape))].sort();
  const cells: Cell[] = shapes.map(shape => {
    const bs = b.filter(e => processShape(e) === shape);
    const as = a.filter(e => processShape(e) === shape);
    return {
      shape,
      before: figures(bs, change.stage, findingsKey),
      after: figures(as, change.stage, findingsKey),
      thin: bs.length < THIN_BELOW || as.length < THIN_BELOW,
    };
  });
  const enough = cells.some(c => !c.thin);
  return {
    ...change,
    cells,
    unmeasured_lands: unmeasured,
    off_row_lands: offRow,
    enough,
    ...(enough
      ? {}
      : { note: "not enough lands yet: every cell has fewer than 5 lands on a side" }),
  };
}
