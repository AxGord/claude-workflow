#!/usr/bin/env node
// wf-routing-census: where the reports and wakes of a project's nested agents were delivered, read from its Claude
// Code transcripts (read-only). For each message about a worker, reviewer, recon or investigator (an agent below a
// driver: spawn depth >= 2, not itself a driver) it tells whether it reached the agent that owns the worker or the
// main conversation, and what woke the worker's run (its own background shell, a SendMessage, the spawn prompt) and
// whether the owner had stopped with nothing live. Method: docs/queue.md, "Routing census".
//   wf-routing-census [--project PATH|DIR] [--from TS] [--to TS] [--cut TS]... [--json]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { ANSWER_ACK_KEY, PARENT_ANSWER_KEY } from "./stale.js";
/**
 * A user line the harness wrote into the run (a reminder, a hand-back re-prompt) rather than a start of one. It is
 * recognised by its `isMeta` flag among the first 2,500 characters of the line, as the investigators' scan did, and the
 * verified table depends on it: a longer meta line (a skill body, a relayed coordinator message) counts as a run
 * start, which moves 45 runs between "SendMessage" and "spawn prompt" and keeps 7 drivers out of "finished".
 */
function isHarnessLine(line) {
    const i = line.indexOf('"isMeta":true');
    return i >= 0 && i + '"isMeta":true'.length <= 2500;
}
const emptyLog = () => ({ marks: [], sends: [], recv: [], inputs: [], answers: [] });
const MAIN = "main";
/** Records a transcript holds besides the conversation (api request blobs, queue operations, snapshots). */
const RECORD_PREFIX = /^\{"type":"([a-z-]+)"/;
const CONVERSATION = new Set(["user", "assistant", "attachment"]);
const FINISHED_NOTICE = "waiting on its own";
const TWIN_SECONDS = 5;
function parseNotice(ts, ver, text) {
    const from = /<agent-message from=\\?"([^"\\]+)/.exec(text)?.[1];
    const tid = /<task-id>([^<]+)<\/task-id>/.exec(text)?.[1];
    return {
        ts,
        ver,
        ...(from === undefined ? { hb: false } : { from, hb: text.includes("[Subagent hand-back]") }),
        ...(tid === undefined
            ? {}
            : {
                tid,
                status: /<status>([^<]*)<\/status>/.exec(text)?.[1],
                summary: /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.slice(0, 140),
                result: /<result>([\s\S]*?)<\/result>/.exec(text)?.[1]?.slice(0, 90),
            }),
    };
}
/** Folds the lines of one transcript, in file order, into what the census reads from it. */
export class TranscriptScanner {
    log = emptyLog();
    last;
    push(line) {
        const rec = RECORD_PREFIX.exec(line.slice(0, 40));
        if (rec !== null && !CONVERSATION.has(rec[1]))
            return;
        let o;
        try {
            o = JSON.parse(line);
        }
        catch {
            return;
        }
        if (typeof o.timestamp !== "string")
            return;
        if (o.type === "assistant")
            this.assistant(o.timestamp, o);
        else if (o.type === "user")
            this.user(o.timestamp, o, isHarnessLine(line));
        else if (o.type === "attachment")
            this.attachment(o.timestamp, o);
    }
    mark(ts, code) {
        this.log.marks.push({ ts, code });
        this.last = code;
    }
    assistant(ts, o) {
        const content = o.message?.content;
        const tools = Array.isArray(content)
            ? content.filter(b => b.type === "tool_use")
            : [];
        for (const b of tools) {
            if (b.name === "SendMessage" && typeof b.input?.to === "string")
                this.log.sends.push({ ts, to: b.input.to });
            const key = b.input?.key;
            // a clear (an empty value) is the relay's bookkeeping, not an answer or an ack: the engine reads both the same way
            const written = typeof b.input?.value === "string" && b.input.value.trim() !== "";
            if (b.name?.endsWith("context_set") &&
                written &&
                (key === PARENT_ANSWER_KEY || key === ANSWER_ACK_KEY))
                this.log.answers.push({ ts, key });
        }
        const code = tools.some(b => b.name === "SubagentHandback")
            ? "H"
            : o.message?.stop_reason === "end_turn"
                ? "E"
                : "S";
        if (code === "S" && this.last === "S")
            return;
        this.mark(ts, code);
    }
    user(ts, o, harness) {
        const content = o.message?.content;
        const toolResult = Array.isArray(content) && content.some(b => b.type === "tool_result");
        const kind = o.origin?.kind;
        const text = typeof content === "string" ? content : JSON.stringify(content ?? null);
        if (kind === "peer" ||
            kind === "task-notification" ||
            (!toolResult && text.slice(0, 5000).includes("agent-message from"))) {
            const ev = parseNotice(ts, o.version ?? "", text);
            this.log.recv.push(ev);
            this.log.inputs.push({ ts, kind: kind ?? "", src: ev.tid ?? ev.from ?? "" });
            if (this.last !== "S")
                this.mark(ts, "S");
            return;
        }
        if (toolResult || harness) {
            if (!harness && this.last !== "S")
                this.mark(ts, "S");
            return;
        }
        this.log.inputs.push({ ts, kind: "user", src: "" });
        if (this.last !== "S")
            this.mark(ts, "S");
    }
    /** A notice that reached the agent mid-turn is recorded as a `queued_command` attachment, not a user line. */
    attachment(ts, o) {
        const a = o.attachment;
        if (a?.type !== "queued_command")
            return;
        const text = typeof a.prompt === "string" ? a.prompt : JSON.stringify(a.prompt ?? null);
        const head = text.slice(0, 60000);
        if (!head.includes("<task-notification>") && !head.includes("agent-message from"))
            return;
        this.log.recv.push(parseNotice(ts, o.version ?? "", text));
    }
}
async function scanFile(file) {
    const sc = new TranscriptScanner();
    const rl = readline.createInterface({
        input: fs.createReadStream(file, { encoding: "utf8" }),
        crlfDelay: Infinity,
    });
    for await (const line of rl)
        sc.push(line);
    return sc.log;
}
function readMeta(file) {
    try {
        const m = JSON.parse(fs.readFileSync(file, "utf8"));
        return {
            agentType: m.agentType ?? "",
            description: m.description ?? "",
            parentAgentId: m.parentAgentId,
            spawnDepth: m.spawnDepth ?? 0,
        };
    }
    catch {
        return undefined;
    }
}
/**
 * The transcripts of one Claude Code project directory: each top-level `<session>.jsonl` is the main conversation
 * (all of them are merged into one agent, `main`), each `<session>/subagents/agent-<id>.jsonl` with its
 * `.meta.json` one nested agent.
 */
export async function readProject(dir) {
    const meta = new Map();
    const logs = new Map();
    const main = emptyLog();
    for (const f of fs.readdirSync(dir).sort()) {
        if (!f.endsWith(".jsonl"))
            continue;
        const log = await scanFile(path.join(dir, f));
        main.sends.push(...log.sends);
        main.recv.push(...log.recv);
        main.answers.push(...log.answers);
        const sub = path.join(dir, f.slice(0, -".jsonl".length), "subagents");
        if (!fs.existsSync(sub))
            continue;
        for (const a of fs.readdirSync(sub).sort()) {
            const m = /^agent-(.+)\.jsonl$/.exec(a);
            if (m === null)
                continue;
            logs.set(m[1], await scanFile(path.join(sub, a)));
            const mm = readMeta(path.join(sub, `agent-${m[1]}.meta.json`));
            if (mm !== undefined)
                meta.set(m[1], mm);
        }
    }
    logs.set(MAIN, main);
    return { meta, logs };
}
export const WAKE_SOURCES = [
    "own bg shell, driver finished",
    "own bg shell, driver parked",
    "own bg shell, driver running",
    "SendMessage",
    "spawn prompt",
    "own sub-agent notice",
    "other",
];
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Index of the first element whose key is not below `key` (a bisect over a sorted array). */
function lowerBound(arr, key, get) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (get(arr[mid]) < key)
            lo = mid + 1;
        else
            hi = mid;
    }
    return lo;
}
function secondsApart(a, b) {
    return Math.abs(Date.parse(a) - Date.parse(b)) / 1000;
}
function newest(a, b) {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0)
            return d > 0 ? a : b;
    }
    return a;
}
/** Every message about a nested agent, with the transcript that holds it. */
function events(data) {
    const out = [];
    for (const [to, log] of data.logs)
        for (const e of log.recv) {
            let x;
            let kind;
            if (e.from !== undefined && e.hb) {
                x = e.from;
                kind = "report";
            }
            else if (e.tid !== undefined) {
                x = e.tid;
                kind = "notif";
            }
            else
                continue;
            const m = data.meta.get(x);
            if (m === undefined || m.spawnDepth < 2 || !data.logs.has(x))
                continue;
            const inline = kind === "notif" &&
                e.status === "completed" &&
                (e.result ?? "").startsWith("&lt;artifact") &&
                (e.summary ?? "").endsWith("finished");
            out.push({
                ts: e.ts,
                ver: e.ver,
                kind,
                k2: kind === "report" || inline ? "report" : "wake",
                x,
                to,
                e,
            });
        }
    return out.sort((a, b) => cmp(a.ts, b.ts));
}
/** A cut outside (from, to) would make an empty window and let the next one reach past `--from` or `--to`. */
function checkCuts(from, to, cuts) {
    for (const c of cuts)
        if ((from !== null && c <= from) || (to !== null && c >= to))
            throw new Error(`cut ${c} outside (${from ?? "start"}, ${to ?? "end"})`);
}
/**
 * Each message about a nested non-driver agent, classed by what woke the agent's run and by whether it reached the
 * agent that owned it (the last agent that sent it a SendMessage while it was stopped, else its spawner) or main.
 * Messages to agents main itself resumed are left out: reaching main is right for those.
 */
export function classify(data) {
    const { meta, logs } = data;
    for (const log of logs.values()) {
        log.marks.sort((a, b) => cmp(a.ts, b.ts) || cmp(a.code, b.code));
        log.inputs.sort((a, b) => cmp(a.ts, b.ts) || cmp(a.kind, b.kind) || cmp(a.src, b.src));
    }
    const state = (id, ts) => {
        const log = logs.get(id);
        if (id === MAIN || log === undefined)
            return "main";
        const i = lowerBound(log.marks, ts, m => m.ts);
        if (i === 0)
            return "none";
        const code = log.marks[i - 1].code;
        return code === "E" ? "ended" : code === "H" ? "handed-back" : "running";
    };
    const sendsTo = new Map();
    for (const [id, log] of logs)
        for (const s of log.sends) {
            const l = sendsTo.get(s.to) ?? [];
            l.push({ ts: s.ts, from: id });
            sendsTo.set(s.to, l);
        }
    for (const l of sendsTo.values())
        l.sort((a, b) => cmp(a.ts, b.ts) || cmp(a.from, b.from));
    const ownerOf = (x, ts) => {
        let best;
        for (const s of sendsTo.get(x) ?? []) {
            if (s.ts >= ts)
                break;
            const st = state(x, s.ts);
            if (st === "ended" || st === "handed-back" || s.from === MAIN)
                best = s.from;
        }
        return best ?? meta.get(x)?.parentAgentId ?? MAIN;
    };
    // A driver's own `finished` notice: it stopped with no live background child.
    const finished = new Map();
    for (const log of logs.values())
        for (const e of log.recv)
            if (e.tid !== undefined &&
                e.status === "completed" &&
                (e.summary ?? "").endsWith("finished")) {
                const l = finished.get(e.tid) ?? [];
                l.push(e.ts);
                finished.set(e.tid, l);
            }
    const driverFinished = (owner, ts) => {
        const log = logs.get(owner);
        if (log === undefined)
            return false;
        let tf;
        for (const t of finished.get(owner) ?? [])
            if (t < ts && (tf === undefined || t > tf))
                tf = t;
        if (tf === undefined)
            return false;
        const after = tf;
        const i = lowerBound(log.inputs, after, x => x.ts);
        // The first input strictly after `tf`.
        let j = i;
        while (j < log.inputs.length && log.inputs[j].ts <= after)
            j++;
        return j >= log.inputs.length || log.inputs[j].ts >= ts;
    };
    const wakeOf = (x, ts) => {
        const log = logs.get(x);
        if (log === undefined)
            return undefined;
        const i = lowerBound(log.inputs, ts, m => m.ts);
        return i === 0 ? undefined : log.inputs[i - 1];
    };
    const evs = events(data);
    const handBacks = new Map();
    for (const ev of evs)
        if (ev.kind === "report") {
            const k = `${ev.x}\n${ev.to}`;
            const l = handBacks.get(k) ?? [];
            l.push(ev.ts);
            handBacks.set(k, l);
        }
    const rows = [];
    for (const ev of evs) {
        const m = meta.get(ev.x);
        if (m === undefined || m.agentType.includes("driver"))
            continue;
        const owner = ownerOf(ev.x, ev.ts);
        if (owner === MAIN)
            continue;
        const toMain = ev.to === MAIN;
        const dest = ev.to === owner ? "owner" : toMain ? "main" : "other";
        const w = wakeOf(ev.x, ev.ts);
        let source;
        if (w?.kind === "task-notification" && !meta.has(w.src))
            source = driverFinished(owner, ev.ts)
                ? "own bg shell, driver finished"
                : ((s) => s === "ended" || s === "handed-back"
                    ? "own bg shell, driver parked"
                    : "own bg shell, driver running")(state(owner, ev.ts));
        else if (w?.kind === "peer")
            source = "SendMessage";
        else if (w?.kind === "user")
            source = "spawn prompt";
        else if (w?.kind === "task-notification")
            source = "own sub-agent notice";
        else
            source = "other";
        let kind = "report";
        if (ev.k2 === "wake" && (ev.e.summary ?? "").includes(FINISHED_NOTICE))
            kind = "waiting";
        else if (ev.kind === "notif") {
            kind = ev.k2 === "wake" ? "other" : "report";
            const twin = (handBacks.get(`${ev.x}\n${ev.to}`) ?? []).some(t => secondsApart(t, ev.ts) <= TWIN_SECONDS);
            if (twin)
                kind = "twin";
        }
        rows.push({
            ts: ev.ts,
            ver: ev.ver,
            kind,
            worker: ev.x,
            owner,
            to: ev.to,
            toMain,
            dest,
            source,
        });
    }
    return rows;
}
/** The census of a project's transcripts: the classified messages counted per window and per wake source. */
export function census(data, project, opts = {}) {
    const { meta, logs } = data;
    const rows = classify(data);
    const from = opts.from ?? null;
    const to = opts.to ?? null;
    const cuts = [...(opts.cuts ?? [])].sort(cmp);
    checkCuts(from, to, cuts);
    const bounds = [from, ...cuts, to];
    const inRange = (ts, lo, hi) => (lo === null || ts >= lo) && (hi === null || ts < hi);
    const firstSeen = (id) => {
        const marks = logs.get(id)?.marks;
        return marks === undefined || marks.length === 0 ? undefined : marks[0].ts;
    };
    const newDest = () => ({ events: 0, owner: 0, main: 0, other: 0 });
    const newSources = () => Object.fromEntries(WAKE_SOURCES.map(s => [s, newDest()]));
    const count = (d, r) => {
        d.events++;
        d[r.dest]++;
    };
    const total = newSources();
    const windows = [];
    for (let i = 0; i + 1 < bounds.length; i++) {
        const lo = bounds[i];
        const hi = bounds[i + 1];
        const descriptions = new Set();
        for (const [id, m] of meta) {
            const t = firstSeen(id);
            if (m.agentType.includes("driver") && t !== undefined && inRange(t, lo, hi))
                descriptions.add(m.description);
        }
        const w = {
            from: lo,
            to: hi,
            tasks: descriptions.size,
            versions: "",
            reports: { events: 0, main: 0 },
            waiting: { events: 0, main: 0 },
            other: { events: 0, main: 0 },
            twin: { events: 0, main: 0 },
            distinctMain: 0,
            per20: null,
            bgWakes: { events: 0, main: 0 },
            answers: { recorded: 0, acked: 0 },
            sources: newSources(),
        };
        for (const log of logs.values())
            for (const a of log.answers)
                if (inRange(a.ts, lo, hi))
                    w.answers[a.key === PARENT_ANSWER_KEY ? "recorded" : "acked"]++;
        let oldest = "";
        let latest = "";
        for (const r of rows) {
            if (!inRange(r.ts, lo, hi))
                continue;
            const p = w[r.kind === "report" ? "reports" : r.kind === "waiting" ? "waiting" : r.kind];
            p.events++;
            if (r.toMain) {
                p.main++;
                if (r.kind !== "twin")
                    w.distinctMain++;
            }
            if (r.source.startsWith("own bg shell")) {
                w.bgWakes.events++;
                if (r.toMain)
                    w.bgWakes.main++;
            }
            count(w.sources[r.source], r);
            count(total[r.source], r);
            if (r.ver !== "") {
                oldest = oldest === "" || newest(r.ver, oldest) === oldest ? r.ver : oldest;
                latest = latest === "" ? r.ver : newest(r.ver, latest);
            }
        }
        w.versions = oldest === latest ? oldest : `${oldest}-${latest}`;
        w.per20 = w.tasks === 0 ? null : (20 * w.distinctMain) / w.tasks;
        windows.push(w);
    }
    return {
        project,
        from,
        to,
        agents: meta.size,
        events: Object.values(total).reduce((n, d) => n + d.events, 0),
        windows,
        sources: total,
    };
}
const rate = (n) => (n === null ? "-" : n.toFixed(2));
const pair = (p) => `${p.events} (${p.main})`;
export function formatCensus(c) {
    const out = [];
    out.push(`routing census of ${c.project}: ${c.agents} agents, ${c.events} messages about nested workers` +
        ` (${c.from ?? "start"} .. ${c.to ?? "end"})`);
    out.push("messages: events (to main); a twin is a finished notice that repeats a hand-back sent within 5 s");
    const head = [
        "window",
        "versions",
        "tasks",
        "reports",
        "waiting",
        "other",
        "twin",
        "distinct main",
        "per 20 tasks",
        "bg wakes",
        "answers (acked)",
    ];
    const lines = [head];
    c.windows.forEach((w, i) => lines.push([
        `W${i + 1} ${w.from?.slice(0, 16) ?? "start"}..${w.to?.slice(0, 16) ?? "end"}`,
        w.versions || "-",
        String(w.tasks),
        pair(w.reports),
        pair(w.waiting),
        pair(w.other),
        pair(w.twin),
        String(w.distinctMain),
        rate(w.per20),
        pair(w.bgWakes),
        `${w.answers.recorded} (${w.answers.acked})`,
    ]));
    out.push(...table(lines));
    out.push("");
    out.push("wake source of the worker's run (the message went to its owner / to main / to a third agent):");
    const src = [["wake source", "events", "owner", "main", "other"]];
    for (const s of WAKE_SOURCES) {
        const d = c.sources[s];
        src.push([s, String(d.events), String(d.owner), String(d.main), String(d.other)]);
    }
    const rest = WAKE_SOURCES.filter(s => !s.startsWith("own bg shell")).reduce((n, s) => n + c.sources[s].events, 0);
    const restMain = WAKE_SOURCES.filter(s => !s.startsWith("own bg shell")).reduce((n, s) => n + c.sources[s].main, 0);
    out.push(...table(src));
    out.push(`not woken by its own background shell: ${restMain} of ${rest} to main`);
    return out.join("\n");
}
function table(rows) {
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)));
    return rows.map(r => r
        .map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i])))
        .join("  ")
        .trimEnd());
}
const USAGE = "usage: wf-routing-census [--project PATH|DIR] [--from TS] [--to TS] [--cut TS]... [--json]\n" +
    "  --project  a project path (default: the working directory) or a Claude Code transcript directory\n" +
    "  --from/--to  messages in [from, to); --cut TS  split the range into windows at TS (repeatable)\n" +
    "  reads the transcripts only; it reads every transcript of the project: under a minute for several GB";
function projectDir(arg) {
    if (fs.existsSync(arg) && fs.readdirSync(arg).some(f => f.endsWith(".jsonl")))
        return arg;
    const root = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");
    return path.join(root, path.resolve(arg).replace(/[^A-Za-z0-9-]/g, "-"));
}
function iso(flag, v) {
    const t = Date.parse(v);
    if (Number.isNaN(t))
        throw new Error(`bad ${flag} ${v}`);
    return new Date(t).toISOString();
}
export async function runRoutingCensus(argv) {
    if (argv.includes("--help") || argv.includes("-h"))
        return USAGE;
    let project = process.cwd();
    let json = false;
    let from;
    let to;
    const cuts = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--json") {
            json = true;
            continue;
        }
        if (!["--project", "--from", "--to", "--cut"].includes(a))
            throw new Error(`unknown argument ${a}`);
        const v = argv[++i];
        if (v === undefined)
            throw new Error(`${a} needs a value`);
        if (a === "--project")
            project = v;
        else if (a === "--from")
            from = iso(a, v);
        else if (a === "--to")
            to = iso(a, v);
        else
            cuts.push(iso(a, v));
    }
    checkCuts(from ?? null, to ?? null, cuts);
    const dir = projectDir(project);
    if (!fs.existsSync(dir))
        throw new Error(`no transcripts at ${dir}`);
    const c = census(await readProject(dir), project, { from, to, cuts });
    return json ? JSON.stringify(c, null, 2) : formatCensus(c);
}
if (process.argv[1] !== undefined &&
    fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runRoutingCensus(process.argv.slice(2)).then(out => {
        console.log(out);
    }, (err) => {
        console.error(`wf-routing-census: ${err.message}`);
        process.exit(2);
    });
}
