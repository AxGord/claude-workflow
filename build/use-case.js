// The numbers and the workflow facts of the site's use-case page (docs/use-case-anyparse.md): how the open-source
// anyparse project is run on this engine. `foldUseCase` reads the ledger's lines of ONE project's task pipeline into
// counts and sums (lands, $ per land, the cost by stage and by review rounds, what the recon did, how many pipelines
// were open at once); `workflowFacts` reads the thresholds and the model table out of the project's own workflow
// files, so the page's diagrams take them from the files and not from memory. Pure: scripts/export-use-case.mjs
// reads the files and writes the snapshot (docs/use-case-anyparse.json), a dated cut that names no task, no
// session and no path. The path a line takes over those facts is `slicePath` (src/use-case-path.ts).
import path from "node:path";
import { bandOf } from "./calibration.js";
import { wholeUsd } from "./ledger.js";
import { DIFFICULTY_MIN, ModelRangesSchema } from "./types.js";
const cents = (n) => Math.round(n * 100) / 100;
function median(values) {
    if (values.length === 0)
        return null;
    const s = [...values].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return cents(s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
}
function costGroup(entries) {
    const usd = entries.flatMap(e => wholeUsd(e.spend) ?? []);
    return {
        lands: entries.length,
        measured: usd.length,
        median: median(usd),
        mean: usd.length === 0 ? null : cents(usd.reduce((a, b) => a + b, 0) / usd.length),
    };
}
const visited = (e, state) => e.visits?.[state] ?? 0;
/** A run that went through the land and its bookkeeping: the workflow's own land state when it names one. */
const landedBy = (landVisit) => (e) => e.outcome === "completed" &&
    (landVisit === undefined
        ? visited(e, "mark_landed") > 0 || visited(e, "bookkeeping") > 0
        : visited(e, landVisit) > 0);
/** The stages a landed line's $ is shown by; an agent no stage names is the driver (linked by the dispatcher) or `other`. */
const STAGE_ORDER = ["recon", "plan", "execute", "fix", "review", "driver", "other"];
function stageOf(row) {
    if (row.stage === "review_verify")
        return "review";
    if (row.stage !== undefined)
        return STAGE_ORDER.includes(row.stage) ? row.stage : "other";
    return row.state === "dispatch" || row.state === "collect" ? "driver" : "other";
}
const FAMILIES = ["opus", "sonnet", "haiku", "fable"];
/** A model id's family (`claude-opus-5-5` is `opus`); an id of no known family stays as it is. */
const family = (model) => FAMILIES.find(name => model.includes(name)) ?? model;
const meanRounds = (entries) => entries.length === 0
    ? 0
    : cents(entries.reduce((sum, e) => sum + visited(e, "review"), 0) / entries.length);
/** Per stage over `entries`' per-agent rows: $ per entry, and the model families by what they cost. */
function stageRows(entries) {
    const usd = new Map();
    const models = new Map();
    for (const e of entries)
        for (const row of e.spend?.by_agent ?? []) {
            const stage = stageOf(row);
            usd.set(stage, (usd.get(stage) ?? 0) + (row.usd ?? 0));
            if (row.model === undefined)
                continue;
            const of = models.get(stage) ?? new Map();
            of.set(family(row.model), (of.get(family(row.model)) ?? 0) + (row.usd ?? 0));
            models.set(stage, of);
        }
    return STAGE_ORDER.filter(stage => (usd.get(stage) ?? 0) > 0).map(stage => ({
        stage,
        usd: cents((usd.get(stage) ?? 0) / entries.length),
        models: [...(models.get(stage) ?? [])]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([name]) => name),
    }));
}
function groupBy(entries, key) {
    const out = new Map();
    for (const e of entries) {
        const k = key(e);
        if (k === undefined)
            continue;
        out.set(k, [...(out.get(k) ?? []), e]);
    }
    return new Map([...out].sort((a, b) => a[0] - b[0]));
}
/** The ledger's finished runs of one project's task pipeline, counted. Throws when there is none. */
export function foldUseCase(entries, o) {
    const runs = entries.filter(e => e.workflow === o.workflow &&
        e.project !== undefined &&
        path.basename(e.project) === o.project &&
        !Number.isNaN(Date.parse(e.started_at)) &&
        !Number.isNaN(Date.parse(e.ended_at)));
    if (runs.length === 0)
        throw new Error(`the ledger holds no finished ${o.workflow} run of ${o.project}`);
    const landed = landedBy(o.landVisit);
    const lands = runs.filter(landed);
    const split = runs.filter(e => !landed(e) && visited(e, "mark_split") > 0);
    const closed = runs.filter(e => !landed(e) &&
        visited(e, "mark_split") === 0 &&
        (visited(e, "mark_closed") > 0 || visited(e, "closed") > 0));
    const start = Math.min(...runs.map(e => Date.parse(e.started_at)));
    const end = Math.max(...runs.map(e => Date.parse(e.ended_at)));
    const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
    const perDay = new Map();
    for (let t = Date.parse(`${dayOf(start)}T00:00:00Z`); t <= end; t += 86_400_000)
        perDay.set(dayOf(t), 0);
    for (const e of lands) {
        const day = dayOf(Date.parse(e.ended_at));
        perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    const withAgents = lands.filter(e => wholeUsd(e.spend) !== undefined && (e.spend?.by_agent?.length ?? 0) > 0);
    const byStage = new Map(STAGE_ORDER.map(s => [s, 0]));
    for (const e of withAgents)
        for (const row of e.spend?.by_agent ?? []) {
            const stage = stageOf(row);
            byStage.set(stage, (byStage.get(stage) ?? 0) + (row.usd ?? 0));
        }
    const read = runs.filter(e => visited(e, "recon_end") > 0);
    const scored = read.filter(e => visited(e, "recon_scored") > 0);
    const moved = (e) => e.difficulty === undefined || e.claim_difficulty === undefined
        ? 0
        : Math.sign(e.difficulty - e.claim_difficulty);
    const stops = read.filter(e => visited(e, "recon_blocked") > 0);
    const stoppedCold = stops.filter(e => visited(e, "work") === 0);
    // every start opens a slot and every end frees one: the time between two changes is spent at one count
    const changes = runs
        .flatMap(e => [
        [Date.parse(e.started_at), 1],
        [Date.parse(e.ended_at), -1],
    ])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const open = new Map();
    let count = 0;
    let last = start;
    for (const [at, step] of changes) {
        open.set(count, (open.get(count) ?? 0) + (at - last));
        last = at;
        count += step;
    }
    const BANDS = ["1-3", "4-6", "7-10"];
    const every = o.every ?? 20;
    const inOrder = [...lands].sort((a, b) => Date.parse(a.ended_at) - Date.parse(b.ended_at) || a.session_id.localeCompare(b.session_id));
    const full = Math.floor(inOrder.length / every);
    return {
        from: new Date(start).toISOString(),
        to: new Date(end).toISOString(),
        runs: {
            total: runs.length,
            landed: lands.length,
            split: split.length,
            closed: closed.length,
            other: runs.length - lands.length - split.length - closed.length,
        },
        days: [...perDay].map(([day, n]) => ({ day, lands: n })),
        cost: {
            ...costGroup(lands),
            usd: cents(lands.reduce((sum, e) => sum + (wholeUsd(e.spend) ?? 0), 0)),
        },
        rounds: [...groupBy(lands, e => visited(e, "review"))].map(([rounds, es]) => ({
            rounds,
            ...costGroup(es),
        })),
        difficulty: [...groupBy(lands, e => e.difficulty)].map(([difficulty, es]) => ({
            difficulty,
            ...costGroup(es),
        })),
        stages: {
            lands: withAgents.length,
            usd: cents([...byStage.values()].reduce((a, b) => a + b, 0)),
            rows: [...byStage].map(([stage, usd]) => ({ stage, usd: cents(usd) })),
        },
        recon: {
            ran: read.length,
            kept: scored.filter(e => moved(e) === 0).length,
            up: scored.filter(e => moved(e) > 0).length,
            down: scored.filter(e => moved(e) < 0).length,
            split: stops.filter(e => visited(e, "work") === 0 && visited(e, "mark_split") > 0).length,
            closed: stops.filter(e => visited(e, "work") === 0 && visited(e, "mark_closed") > 0).length,
            overridden: stops.filter(e => visited(e, "work") > 0).length,
            stopped: {
                measured: stoppedCold.filter(e => wholeUsd(e.spend) !== undefined).length,
                median: median(stoppedCold.flatMap(e => wholeUsd(e.spend) ?? [])),
            },
        },
        plan: {
            handoffs: runs.filter(e => visited(e, "rescored") > 0).length,
            splits: runs.filter(e => visited(e, "mark_split") > 0 && visited(e, "recon_blocked") === 0)
                .length,
        },
        slots: [...open]
            .sort((a, b) => a[0] - b[0])
            .map(([n, ms]) => ({ open: n, hours: Math.round(ms / 360_000) / 10 }))
            .filter(s => s.hours > 0),
        bands: BANDS.map(band => {
            const of = lands.filter(e => bandOf(e.difficulty) === band);
            return {
                band,
                ...costGroup(of),
                rounds: meanRounds(of),
                moved: of.filter(e => moved(e) !== 0).length,
                stages: stageRows(of.filter(e => withAgents.includes(e))),
            };
        }),
        windows: {
            every,
            rows: Array.from({ length: full }, (_, i) => {
                const of = inOrder.slice(i * every, (i + 1) * every);
                const group = costGroup(of);
                return { measured: group.measured, median: group.median, rounds: meanRounds(of) };
            }),
            rest: inOrder.length - full * every,
        },
    };
}
const isDoc = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
function stateOf(workflow, name, file) {
    const states = workflow.states;
    const state = isDoc(states) ? states[name] : undefined;
    if (!isDoc(state))
        throw new Error(`${file}: no state ${name}`);
    return state;
}
/** The first capture of `pattern` in a state's text field, or a refusal naming what the file no longer says. */
function captured(state, field, pattern, what) {
    const text = state[field];
    const found = typeof text === "string" ? pattern.exec(text) : null;
    if (!found)
        throw new Error(`${what}: ${field} no longer matches ${pattern}`);
    return found[1];
}
/**
 * The thresholds and rows of anyparse's slice pipeline, read from its parsed workflow files: `pipeline` is
 * slice-pipeline.yaml (its `model_table`, `driver`, the recon threshold in `recon_route`, the split threshold in
 * `recon_end`, the scores `plan_route` sends straight to an executor, `fixes.max_visits`, the land's lock), `worker` is
 * slice-worker.yaml, whose plan stage must name the same scores and whose gate bounds its own fix rounds. A file that
 * no longer says one of them refuses. `tableFrom` is the pipeline file whose `model_table` is shown when that is
 * not today's (a dated copy: the table in force while the ledger's runs were made).
 */
export function workflowFacts(pipeline, worker, tableFrom = pipeline) {
    if (!isDoc(pipeline) || !isDoc(worker) || !isDoc(tableFrom))
        throw new Error("a workflow file is not a mapping");
    const table = tableFrom.model_table;
    if (!isDoc(table) || !isDoc(table.stages))
        throw new Error("slice-pipeline: no model_table.stages");
    const driver = pipeline.driver;
    if (!isDoc(driver) || typeof driver.model !== "string" || typeof driver.effort !== "string")
        throw new Error("slice-pipeline: no driver block with a model and an effort");
    const state = (name) => stateOf(pipeline, name, "slice-pipeline");
    const recon_from = Number(captured(state("recon_route"), "command", /\[ "\$D" -ge (\d+) \]/, "the recon threshold"));
    const split_from = Number(captured(state("recon_end"), "command", /\[ "\$s" -ge (\d+) \]/, "the split threshold"));
    const executor_scores = captured(state("plan_route"), "command", /case "\$SCORE" in ([\d|]+)\)/, "the executor's scores")
        .split("|")
        .map(Number);
    const orient = stateOf(worker, "orient", "slice-worker");
    const planned = captured(orient, "prompt", /Score (\d+(?: or \d+)*) → the execution/, "the plan stage's hand-off scores")
        .split(" or ")
        .map(Number);
    if (planned.join() !== executor_scores.join())
        throw new Error(`the plan stage hands off at ${planned.join()} but plan_route skips the plan at ${executor_scores.join()}`);
    const fix_rounds = state("fixes").max_visits;
    if (typeof fix_rounds !== "number")
        throw new Error("slice-pipeline: fixes has no max_visits");
    const gate_fix_rounds = Number(captured(stateOf(worker, "gate", "slice-worker"), "command", /"\$\{FIX_ROUNDS:-0\}" -ge (\d+)/, "the gate's fix rounds"));
    const resource = state("land").resource;
    const locks = isDoc(resource) ? resource.locks : undefined;
    const land_lock = Array.isArray(locks) ? locks[0] : undefined;
    if (typeof land_lock !== "string")
        throw new Error("slice-pipeline: land holds no lock");
    return {
        table: Object.fromEntries(Object.entries(table.stages).map(([name, ranges]) => {
            // The exporter also accepts a dated copy from before the model table migration.
            const rows = Array.isArray(ranges)
                ? ranges
                : ModelRangesSchema.parse(ranges);
            return [
                name,
                rows.map(({ from, upto, model, effort }, i) => ({
                    ...(from !== undefined && from !== (rows[i - 1]?.upto ?? DIFFICULTY_MIN - 1) + 1
                        ? { from }
                        : {}),
                    upto,
                    model,
                    effort,
                })),
            ];
        })),
        driver: { model: driver.model, effort: driver.effort },
        recon_from,
        executor_scores,
        split_from,
        gate_fix_rounds,
        land_lock,
        fix_rounds,
    };
}
/**
 * Refuses a snapshot that says more than the page shows: an absolute path, a home directory, a session or agent id.
 * The fold writes none of them; this is the check on its output before anything is written.
 */
export function assertUseCaseClean(text) {
    const found = [
        [/\/Users\/|\/home\/|\/private\/|\/tmp\//, "an absolute path"],
        [/~\//, "a home path"],
        [/"(session_id|agent|conversation|task|cwd)"/, "a session, agent or task key"],
        [/\b[0-9a-f]{16,}\b/, "an id"],
    ].find(([pattern]) => pattern.test(text));
    if (found)
        throw new Error(`the snapshot holds ${found[1]}: nothing written`);
}
