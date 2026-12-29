#!/usr/bin/env node
// wf-queue: the exec form of queue_next / queue_mark (src/queue.ts), for a workflow's exec states.
// The queue: `<queue.yaml>` (a full path), or `--queue NAME` (.claude/batch/NAME.yaml of the cwd's project),
// or nothing (.claude/batch/queue.yaml); `wf-queue [<queue.yaml>|--queue NAME] --path` prints the resolved file.
//   wf-queue <q> [--dry-run] [--explain|--explain-all]   pick: stdout one `ID\tmodel\teffort\trepo\tworkflow\tdifficulty\tkind` per admitted task (then `resume=<session>`, `driver=<id>`, `reserve`, `executor=<claude|codex>` when they apply)
//                                                 (set running), the summary on stderr; --explain folds
//                                                 "window full" tasks into one, --explain-all lists all
//   wf-queue <q> --done|--failed|--release|--running|--promote|--shelve <ID> [--note TEXT] [--from WHO]
//   wf-queue <q> --drop <ID> --note REASON       close a line by decision from any open status, no force: status dropped, the reason (required) in its notes
//   wf-queue <q> --running <ID> --retry [--note TEXT]   a failed task again: failed → running, its difficulty +1 (≤10)
//   wf-queue <q> --running <ID> --force REASON    mark a line the picker would not admit; the reason goes to its notes
//   wf-queue <q> --header <key>                   the header's value of <key> (empty when absent)
//   wf-queue <q> --gate <ID>                      exit 10 (prints the kind) while the line's human_gate: is not passed; 0 otherwise
//   wf-queue <q> --add <YAML-MAPPING> [--after <ID>|--before <ID>]       queue_add (`{id: X, difficulty: 3, touches: [a], text: …}`)
//   wf-queue <q> --add-batch <file|-> [--after <ID>|--before <ID>] [--split <ID>]   queue_add_batch: a YAML list of tasks (or `{tasks: [...]}`), all in one write or none; --split marks that running line split
//   wf-queue <q> --edit <ID> [--set key=value]… [--append-note TEXT] [--from WHO]   queue_edit (`key=` removes)
//   wf-queue <q> --lessons <ID> --records <file>… [--triage <file>] [--repo <dir>: the filed repo only when the origin line is gone] [--workflow <name>]   (triage: the flag, else the header's `lessons_triage:`, else ../backups/slice-logs/lessons-triage.txt)  the lesson records of a landed task as queue lines / triage rows (src/lessons-file.ts); prints `lessons=filed N, triage M[, already K]`, exit 0 for any record, 2 for usage / an unreadable queue
//   wf-queue <q> --lessons-take [--triage <file>]   prints the triage file, then empties it (only once the rows are out), under the lock a land's append takes
//   wf-queue <q> --done|--failed|--release <ID> ... --if-running (with --failed / --release: a line not running is left as it is, exit 0)
//   wf-queue <q> --batch-size <N> --reason TEXT [--until "<ID> done"]   queue_header (the window; --until: temporary, the mark of <ID> that leaves running puts the old window back)
//     --defer-wake [--conversation ID] commits the window only; --window-wake processes its recorded dispatcher wake.
//     --window-wake recover ID CONVERSATION assigns and claims an unowned dispatcher-start wake.
//     --window-wake authorize ID TOKEN CONVERSATION prints start instructions at turn entry if still valid.
//   wf-queue <q> --header-set archive_after_days=N | lessons_every=N | reserve_slots=N | exclusive_hold=yes|no | overlap=paths|files | base=/repo=sha[,/repo2=sha2] | review_base=/repo=sha[,/repo2=sha2] | land_test=CMD | record_file=FILE | land_branch=BRANCH | land_mode=linear|merge | merge_driver=NAME=CMD | record_merge=NAME[,NAME2] | sync_build=CMD | stale_task_after=N | starved_after=N | agent_ping_after=N | agent_parent_after=N [--reason TEXT]   queue_header (a header key: N ≥ 1 / yes|no / a mode / a list / one line, `key=` removes; any other key refused; --reason is echoed, not written)
//     cloud_slots=N too (opt-in, so the printed usage leaves it out): the lines it lets into the cloud window are picked at once
//     when a linked dispatcher holds the queue; the pick's stdout rows never name them, no session is started for them here.
//     With it, cloud_account=here (the account signed in now may start cloud sessions) and `cloud_hold=` (go on after a client's question).
//     A reserve_slots raise that makes an answered wait or an urgent line admissible wakes as a grown window does; it takes --defer-wake [--conversation ID] too.
//   wf-queue <q> --cloud-result <ID>              prints where the line's cloud result is (exit 0); exit 10, nothing printed, when none came back (opt-in: not in the printed usage)
//   wf-queue <q> --archive --older-than <days> [--include-unended] [--dry-run]   the manual archive (done/failed/dropped lines → <q>.archive.yaml); a pick does it by the header's archive_after_days
//   wf-queue <q> --restore <ID>   one archived line back into the queue (CLI only, no MCP tool)
//   wf-queue --convert <old.md|config.json> [--into <file.yaml>] [--status S] [--dry-run]
//       an old Markdown queue (or a JSON config) as YAML: printed without --into; --into a new file
//       writes it; --into an existing queue appends the old queue's open tasks with --status (default backlog;
//       --status pending refuses, exit 2 and no file written or changed, a task with no difficulty:)
// Exit: 0 admitted ≥1 · 10 nothing admitted, running tasks still run · 11 nothing admitted and nothing
// runs (done; what stays pending is blocked) · 12 nothing admitted, nothing runs and only batch_size 0 keeps a line out
// (paused, whatever reserve_slots is) · 2 error.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import lockfile from "proper-lockfile";
import YAML from "yaml";
import { MODULE_DISPATCHER_ID } from "./driver.js";
import { fileLessons, formatLessons, takeTriage } from "./lessons-file.js";
import { appendMarkdown, jsonToYaml, markdownToYaml } from "./queue-convert.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Storage } from "./storage.js";
import { stateDir, workflowLoader } from "./workflow-dirs.js";
import { dispatcherSessionsOf, startDispatcherMessage, windowNudge } from "./window-nudge.js";
import { QUEUE_EXIT, QueueError, admitsCloudOnly, addQueueLine, addQueueLines, cloudResultOf, filledNote, finishWindowWake, formatAddBatch, gateDue, archiveQueue, editQueueLine, formatArchive, formatMark, formatPickSummary, formatTask, markQueue, pickQueue, pendingWindowWake, planPick, readQueue, refuseArchivedIds, restoreQueue, rewriteQueue, resolveQueueFile, formatHeaderKey, formatWindow, setQueueHeader, setQueueWindow, updateWindowWakeClaim, MINUTE_HEADER_KEYS, STATUSES, } from "./queue.js";
const USAGE = "usage: wf-queue [<queue.yaml>|--queue NAME] [--dry-run] [--explain|--explain-all] | --done|--failed|--release|--running|--promote|--shelve|--drop <ID> [--retry] [--force REASON] [--if-running] [--note TEXT] [--from WHO] | --header <key> | --gate <ID> | --path" +
    ' | --add <YAML-MAPPING> [--after ID|--before ID] | --add-batch <FILE|-> [--after ID|--before ID] [--split ID] | --edit <ID> [--set key=value]… [--append-note TEXT] [--from WHO] | --lessons <ID> --records FILE… [--triage FILE] [--repo DIR] [--workflow NAME] | --lessons-take [--triage FILE] | --batch-size <N> --reason TEXT [--until "<ID> done"] [--defer-wake [--conversation ID]] | --window-wake [claim|recover ID CONVERSATION | prepare|release|confirm ID TOKEN | authorize ID TOKEN CONVERSATION] | --header-set archive_after_days=N|lessons_every=N|reserve_slots=N|exclusive_hold=yes|no|overlap=paths|files|base=/repo=sha[,…]|review_base=/repo=sha[,…]|land_test=CMD|record_file=FILE|land_branch=B|land_mode=linear|merge|merge_driver=NAME=CMD|record_merge=NAME[,…]|sync_build=CMD|stale_task_after=N|starved_after=N|agent_ping_after=N|agent_parent_after=N [--reason TEXT] [reserve_slots: --defer-wake [--conversation ID]] | --archive --older-than <days> [--include-unended] [--dry-run] | --restore <ID>' +
    " | --convert <old.md|config.json> [--into FILE.yaml] [--status S] [--dry-run]";
/** `--flag value` pairs after an op; a flag outside `allowed`, a missing value, or a repeat of a non-list flag is a usage error. */
function options(rest, allowed, lists = [], bare = []) {
    const out = new Map();
    for (let i = 0; i < rest.length; i++) {
        const flag = rest[i];
        if (!allowed.includes(flag) && !bare.includes(flag))
            throw new QueueError(USAGE);
        const value = bare.includes(flag) ? "" : rest[++i];
        if (value === undefined)
            throw new QueueError(`${flag} needs a value`);
        const prev = out.get(flag);
        if (prev && !lists.includes(flag))
            throw new QueueError(`${flag} given twice`);
        out.set(flag, [...(prev ?? []), value]);
    }
    return out;
}
const MARKS = {
    "--done": "done",
    "--failed": "failed",
    "--release": "released",
    "--running": "running",
    "--promote": "promoted",
    "--shelve": "shelved",
    "--drop": "dropped",
};
/** `--convert`: prints, writes or appends (under the queue's lock); returns what it printed. */
async function convert(args) {
    const src = args[0];
    if (!src || src.startsWith("--"))
        throw new QueueError("--convert needs a file");
    const o = options(args.slice(1), ["--into", "--status"], [], ["--dry-run"]);
    const text = fs.readFileSync(src, "utf8");
    const status = o.get("--status")?.[0];
    if (status !== undefined && !STATUSES.includes(status))
        throw new QueueError(`--status is one of ${STATUSES.join(", ")}`);
    const into = o.get("--into")?.[0];
    const isJson = /\.json$/i.test(src);
    if (isJson && status !== undefined)
        throw new QueueError("--status is for a queue");
    const appending = into !== undefined && fs.existsSync(into);
    if (isJson && appending)
        throw new QueueError(`${into} exists: a config is converted once`);
    // the append may run more than once (a changed queue is re-read): each warning prints once
    const warned = new Set();
    const warnOnce = (line) => {
        if (!warned.has(line))
            process.stderr.write(`wf-queue: ${line}\n`);
        warned.add(line);
    };
    if (appending) {
        const append = (cur) => appendMarkdown(cur, text, status ?? "backlog", src, warnOnce);
        if (o.has("--dry-run")) {
            const q = readQueue(into);
            const r = append(q.source);
            refuseArchivedIds(q, r.text);
            return r.text;
        }
        const added = await rewriteQueue(into, cur => {
            const r = append(cur);
            return { text: r.text, answer: r.added };
        });
        return `appended ${added} task(s) to ${path.resolve(into)}\n`;
    }
    const out = isJson ? jsonToYaml(text) : markdownToYaml(text, src, status, warnOnce);
    if (into === undefined || o.has("--dry-run"))
        return out;
    fs.mkdirSync(path.dirname(path.resolve(into)), { recursive: true });
    fs.writeFileSync(into, out, { flag: "wx" });
    return `wrote ${path.resolve(into)}\n`;
}
/** Writes to stdout and resolves when the stream took it; rejects when it fails (a closed pipe). */
async function out(text) {
    const write = process.stdout.write.bind(process.stdout);
    await promisify(write)(text);
}
function windowStorage(dir) {
    return fs.existsSync(dir) ? new Storage(dir, { eventLog: false }) : undefined;
}
function cliEngine(storage, dir) {
    return new Engine(storage, workflowLoader(), new Executor(undefined, path.join(dir, "exec")), {
        stateDir: dir,
    });
}
/** Lines the cloud window can take now: a linked dispatcher's pick takes them at once. It starts nothing here, so nobody is woken. */
async function fillCloudWindow(file) {
    const dir = stateDir();
    const storage = windowStorage(dir);
    if (!storage || !admitsCloudOnly(planPick(readQueue(file))))
        return;
    await cliEngine(storage, dir).pickOnQueueWrite(file, true, false);
}
function canStartDispatcher(queue) {
    const sessions = windowStorage(stateDir())?.readAll() ?? [];
    return (!dispatcherSessionsOf(sessions, queue.file, true).length && planPick(queue).admitted.length > 0);
}
/**
 * Use the server's state directory for a window write. A report refill or a lifted pause can run here, an
 * agentless session owes its owner a wake, and a queue with no dispatcher gets a start instruction. The nudge
 * lines are read after the engine's picks, so they name only what those left to the caller.
 */
async function windowNudgeLines(file, r, pane) {
    const dir = stateDir();
    const admitted = planPick(readQueue(file)).admitted.length;
    const storage = windowStorage(dir);
    const nudges = () => windowNudge(storage?.readAll() ?? [], file, r, planPick(readQueue(file)).admitted.length).filter(line => !pane || !line.includes('message: "lines added"'));
    if (admitted > 0 && !dispatcherSessionsOf(storage?.readAll() ?? [], file, true).length)
        return { lines: nudges(), start: startDispatcherMessage(file) };
    if (!storage)
        return { lines: nudges() };
    const engine = cliEngine(storage, dir);
    const notes = [];
    for (const outcome of await engine.pickOnQueueWrite(file, true, true, r.id, pane)) {
        if (outcome.kind === "main")
            notes.push(`note: ${outcome.message}`);
        if (outcome.kind === "owed" && outcome.message !== undefined)
            notes.push(`note: dispatcher session ${outcome.session} is at ${outcome.state}; ${outcome.message}`);
        else if (outcome.kind === "picked" ||
            (outcome.kind === "owed" && (pane || outcome.state === "dispatch")))
            notes.push(`note: dispatcher session ${outcome.session} is at ${outcome.state}; the plan pane sends its owed wake.` +
                (pane || outcome.agent === MODULE_DISPATCHER_ID
                    ? ""
                    : ` Without the pane, send SendMessage({ to: "${outcome.agent}", message: "dispatch" }).`));
        if (outcome.kind === "failed")
            notes.push(`note: the automatic pick failed for dispatcher session ${outcome.session}; inspect its status${outcome.retry ? " and ask its owner to take `retry`" : ""}.`);
    }
    return { lines: [...nudges(), ...notes] };
}
async function finishWindowNudges(file, includeStartId = false) {
    // The pick takes the queue's write lock itself. Serialize wake processors with a separate lock.
    const release = await lockfile.lock(`${file}.window-wake`, { realpath: false });
    try {
        const queue = readQueue(file);
        const wake = pendingWindowWake(queue);
        if (!wake)
            return [];
        const { lines, start } = wake.claim
            ? { lines: [] }
            : await windowNudgeLines(file, wake, includeStartId);
        // A start instruction lives in the queue until the pane confirms delivery.
        // Admission may return before the queue lock is acquired, so recheck before discarding it.
        if (start || !(await finishWindowWake(file, wake.id, canStartDispatcher))) {
            lines.push(`note: ${start ?? startDispatcherMessage(file)}`);
            if (includeStartId)
                lines.push(`${wake.conversation === undefined ? "window_wake_start_unowned" : "window_wake_start"} ${wake.id}`);
        }
        return lines;
    }
    finally {
        await release();
    }
}
/** A recorded wake of this write: said to be pending for the pane to process, or processed now. */
async function announceWake(file, deferred) {
    if (deferred) {
        process.stdout.write("note: dispatcher wake pending.\n");
        return;
    }
    const lines = await finishWindowNudges(file).catch((e) => [
        `note: dispatcher wake could not be recorded: ${e.message}`,
    ]);
    if (lines.length > 0)
        process.stdout.write(`${lines.join("\n")}\n`);
}
/** The triage file: `--triage`, else the header's `lessons_triage:` (relative = beside the queue), else `../backups/slice-logs/lessons-triage.txt` of the queue's directory. */
function triageFile(queue, flag) {
    const dir = path.dirname(queue);
    if (flag !== undefined)
        return path.resolve(flag);
    const head = readQueue(queue).header.lessons_triage?.trim();
    if (head)
        return path.resolve(dir, head);
    return path.resolve(dir, "..", "backups", "slice-logs", "lessons-triage.txt");
}
async function main(args) {
    if (args[0] === "--convert") {
        process.stdout.write(await convert(args.slice(1)));
        return 0;
    }
    let sel;
    if (args[0] === "--queue") {
        const name = args[1];
        if (!name || name.startsWith("--"))
            throw new QueueError(USAGE);
        sel = { queue: name };
        args.splice(0, 2);
    }
    else if (args[0] === undefined || args[0].startsWith("--")) {
        sel = {};
    }
    else {
        sel = { file: args.shift() };
    }
    const file = resolveQueueFile(sel);
    const op = args[0];
    if (op !== undefined && op in MARKS) {
        const id = args[1];
        if (!id)
            throw new QueueError(`${op} needs a task id`);
        const o = options(args.slice(2), ["--note", "--from", ...(op === "--running" ? ["--force"] : [])], [], op === "--running"
            ? ["--retry"]
            : op === "--failed" || op === "--release"
                ? ["--if-running"]
                : []);
        const from = o.get("--from")?.[0];
        const r = await markQueue(file, id, MARKS[op], o.get("--note")?.[0], {
            retry: o.has("--retry"),
            ...(o.has("--if-running") ? { ifRunning: true } : {}),
            ...(o.get("--force")?.[0] !== undefined ? { force: o.get("--force")?.[0] } : {}),
            ...(from !== undefined ? { from } : {}),
        });
        process.stdout.write(`${formatMark(r)}\n`);
        return 0;
    }
    if (op === "--path") {
        if (args.length !== 1)
            throw new QueueError(USAGE);
        process.stdout.write(file);
        return 0;
    }
    if (op === "--gate") {
        if (!args[1] || args.length !== 2)
            throw new QueueError(USAGE);
        const due = gateDue(file, args[1]);
        process.stdout.write(due === null ? "no gate due\n" : `human_gate: ${due} due\n`);
        return due === null ? 0 : QUEUE_EXIT.WAIT;
    }
    if (op === "--cloud-result") {
        if (!args[1] || args.length !== 2)
            throw new QueueError("--cloud-result needs a task id");
        const at = cloudResultOf(file, args[1]);
        if (at !== null)
            process.stdout.write(`${at}\n`);
        return at === null ? QUEUE_EXIT.WAIT : 0;
    }
    if (op === "--header") {
        if (!args[1] || args.length !== 2)
            throw new QueueError(USAGE);
        process.stdout.write(readQueue(file).header[args[1]] ?? "");
        return 0;
    }
    if (op === "--add") {
        if (!args[1])
            throw new QueueError("--add needs a task (a YAML mapping)");
        const o = options(args.slice(2), ["--after", "--before"]);
        let task;
        try {
            task = YAML.parse(args[1]);
        }
        catch (err) {
            throw new QueueError(`--add: not YAML: ${err.message}`);
        }
        if (typeof task !== "object" || task === null || Array.isArray(task))
            throw new QueueError("--add takes a YAML mapping: {id: X, difficulty: 3, touches: [a], text: …}");
        const r = await addQueueLine(file, task, {
            after: o.get("--after")?.[0],
            before: o.get("--before")?.[0],
        }, { create: sel.file === undefined });
        process.stdout.write(`${r.id}: added at line ${r.lineNo}${r.created ? `; the queue did not exist — created ${file}` : ""}${r.runs !== undefined ? `; ${r.runs}` : ""}${filledNote(r.filled ?? [])}\n`);
        for (const w of r.warnings ?? [])
            process.stderr.write(`warning: ${w}\n`);
        return 0;
    }
    if (op === "--add-batch") {
        if (!args[1])
            throw new QueueError("--add-batch needs a file of tasks (a YAML list), or - for stdin");
        const o = options(args.slice(2), ["--after", "--before", "--split"]);
        let doc;
        try {
            doc = YAML.parse(fs.readFileSync(args[1] === "-" ? 0 : args[1], "utf8"));
        }
        catch (err) {
            throw new QueueError(`--add-batch: ${err.message}`);
        }
        const list = typeof doc === "object" && doc !== null && !Array.isArray(doc)
            ? doc.tasks
            : doc;
        if (!Array.isArray(list))
            throw new QueueError("--add-batch takes a YAML list of tasks (or a mapping with `tasks:`)");
        const r = await addQueueLines(file, list, {
            after: o.get("--after")?.[0],
            before: o.get("--before")?.[0],
            split: o.get("--split")?.[0],
        });
        process.stdout.write(`${formatAddBatch(r)}\n`);
        return 0;
    }
    if (op === "--edit") {
        if (!args[1])
            throw new QueueError("--edit needs a task id");
        const o = options(args.slice(2), ["--set", "--append-note", "--from"], ["--set"]);
        const set = {};
        for (const kv of o.get("--set") ?? []) {
            const eq = kv.indexOf("=");
            if (eq <= 0)
                throw new QueueError(`--set takes key=value, not "${kv}"`);
            set[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        const r = await editQueueLine(file, args[1], set, o.get("--append-note")?.[0], o.get("--from")?.[0]);
        process.stdout.write(`${r.task}\n`);
        if (r.runs !== undefined)
            process.stderr.write(`${r.runs}\n`);
        if (r.filled !== undefined)
            process.stderr.write(`${filledNote(r.filled).slice(2)}\n`);
        for (const w of r.warnings ?? [])
            process.stderr.write(`warning: ${w}\n`);
        return 0;
    }
    if (op === "--archive") {
        const o = options(args.slice(1), ["--older-than"], [], ["--include-unended", "--dry-run"]);
        const days = o.get("--older-than")?.[0];
        if (days === undefined || !/^\d+$/.test(days))
            throw new QueueError("--archive needs --older-than <days> (a whole number)");
        const r = await archiveQueue(file, {
            olderThanDays: Number(days),
            includeUnended: o.has("--include-unended"),
            dryRun: o.has("--dry-run"),
        });
        process.stdout.write(`${formatArchive(r)}\n`);
        return 0;
    }
    if (op === "--restore") {
        if (!args[1] || args.length !== 2)
            throw new QueueError("--restore needs one task id");
        const r = await restoreQueue(file, args[1]);
        process.stdout.write(r.inQueue
            ? `${r.id}: already in ${file}; removed the copy in ${r.archive}\n`
            : `restored ${r.id} (${r.status}) ← ${r.archive}\n`);
        return 0;
    }
    if (op === "--lessons-take") {
        const o = options(args.slice(1), ["--triage"]);
        await takeTriage(triageFile(file, o.get("--triage")?.[0]), text => out(text));
        return 0;
    }
    if (op === "--lessons") {
        if (!args[1] || args[1].startsWith("--"))
            throw new QueueError("--lessons needs the task id");
        const o = options(args.slice(2), ["--records", "--triage", "--repo", "--workflow"], ["--records"]);
        const records = o.get("--records") ?? [];
        if (records.length === 0)
            throw new QueueError("--lessons needs --records FILE");
        const repo = o.get("--repo")?.[0];
        const workflow = o.get("--workflow")?.[0];
        const r = await fileLessons({
            queue: file,
            task: args[1],
            records,
            triage: triageFile(file, o.get("--triage")?.[0]),
            ...(repo !== undefined ? { repo } : {}),
            ...(workflow !== undefined ? { workflow } : {}),
        });
        process.stdout.write(`${formatLessons(r)}\n`);
        return 0;
    }
    if (op === "--batch-size") {
        const o = options(args.slice(2), ["--reason", "--until", "--conversation"], [], ["--defer-wake"]);
        const n = args[1] !== undefined && /^\d+$/.test(args[1]) ? Number(args[1]) : Number.NaN;
        if (Number.isNaN(n))
            throw new QueueError("--batch-size needs a whole number");
        const reason = o.get("--reason")?.[0];
        if (reason === undefined)
            throw new QueueError("--batch-size needs --reason TEXT");
        const conversation = o.get("--conversation")?.[0];
        if (conversation !== undefined && (!conversation.trim() || !o.has("--defer-wake")))
            throw new QueueError("--conversation needs a conversation ID and --defer-wake");
        const r = await setQueueWindow(file, n, reason, o.get("--until")?.[0], {
            id: randomUUID(),
            ...(conversation !== undefined ? { conversation } : {}),
        });
        process.stdout.write(`${formatWindow(r)}\n`);
        if (r.wakePending)
            await announceWake(file, o.has("--defer-wake"));
        return 0;
    }
    if (op === "--window-wake") {
        const [, action, id, credential, conversation] = args;
        if (action !== undefined) {
            if (!id || !credential || args.length !== (action === "authorize" ? 5 : 4))
                throw new QueueError(USAGE);
            if (action === "authorize") {
                if (!conversation)
                    throw new QueueError(USAGE);
                const authorized = await updateWindowWakeClaim(file, action, id, credential, canStartDispatcher, conversation);
                if (authorized)
                    process.stdout.write(`${startDispatcherMessage(file)}\n`);
                return 0;
            }
            if (action !== "claim" &&
                action !== "recover" &&
                action !== "prepare" &&
                action !== "release" &&
                action !== "confirm")
                throw new QueueError(USAGE);
            const reply = await updateWindowWakeClaim(file, action, id, credential, canStartDispatcher);
            if (reply)
                process.stdout.write(`${reply}\n`);
            return 0;
        }
        const lines = await finishWindowNudges(file, true);
        if (lines.length > 0)
            process.stdout.write(`${lines.join("\n")}\n`);
        return 0;
    }
    if (op === "--header-set") {
        const o = options(args.slice(2), ["--reason", "--conversation"], [], ["--defer-wake"]);
        const kv = args[1] ?? "";
        const eq = kv.indexOf("=");
        if (eq < 1)
            throw new QueueError("--header-set needs key=value (`key=` removes the key)");
        const key = kv.slice(0, eq);
        const raw = kv.slice(eq + 1);
        const conversation = o.get("--conversation")?.[0];
        if (o.has("--defer-wake") && key !== "reserve_slots")
            throw new QueueError("--defer-wake goes with --header-set reserve_slots or --batch-size");
        if (conversation !== undefined && (!conversation.trim() || !o.has("--defer-wake")))
            throw new QueueError("--conversation needs a conversation ID and --defer-wake");
        const numeric = key === "archive_after_days" ||
            key === "reserve_slots" ||
            key === "cloud_slots" ||
            key === "lessons_every" ||
            MINUTE_HEADER_KEYS.includes(key);
        if (raw !== "" && numeric && key !== "lessons_every" && !/^\d+$/.test(raw))
            throw new QueueError(`--header-set ${key}: a whole number ${key === "reserve_slots" || key === "cloud_slots" ? "≥ 0" : "≥ 1"}, or empty to remove`);
        // `base`, `review_base` and `record_merge` are lists: their entries are comma separated.
        const value = key === "base" || key === "review_base" || key === "record_merge"
            ? raw.split(",")
            : numeric && (key === "lessons_every" ? /^[1-9]\d*$/.test(raw) : /^\d+$/.test(raw))
                ? Number(raw)
                : raw;
        const r = await setQueueHeader(file, undefined, [[key, raw === "" ? null : value]], {
            id: randomUUID(),
            ...(conversation !== undefined ? { conversation } : {}),
        });
        const why = o.get("--reason")?.[0];
        process.stdout.write(`${formatHeaderKey(r.keys[0])}${why === undefined ? "" : `  # ${why}`}\n`);
        if (r.wakePending)
            await announceWake(file, o.has("--defer-wake"));
        if (key === "cloud_slots" || key === "cloud_hold")
            await fillCloudWindow(file).catch((e) => process.stdout.write(`note: the cloud window was not filled: ${e.message}; the next pick fills it\n`));
        return 0;
    }
    const unknown = args.find(a => a !== "--dry-run" && a !== "--explain" && a !== "--explain-all");
    if (unknown !== undefined)
        throw new QueueError(`unknown argument ${unknown}\n${USAGE}`);
    const r = await pickQueue(file, { dryRun: args.includes("--dry-run") });
    const sessions = windowStorage(stateDir());
    for (const a of r.admitted)
        process.stdout.write(`${formatTask(a, a.resume ? sessions?.read(a.resume)?.agent_id : undefined)}\n`);
    process.stderr.write(`${formatPickSummary(r, args.includes("--explain-all") ? "all" : args.includes("--explain"))}\n`);
    return r.code;
}
main(process.argv.slice(2)).then(code => {
    process.exitCode = code;
}, (err) => {
    process.stderr.write(`wf-queue: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = QUEUE_EXIT.ERROR;
});
