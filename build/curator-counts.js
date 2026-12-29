// The curator's COUNTS: what each job's judge reads, computed by script, no model. Memory: the files, their
// indexes, orphans, dangling links, the index budget. Hygiene: the queue lines that break a check. Calibration: the
// ledger's rows since the last run and each model-table row change's like-for-like evidence. Lessons: unfiled triage
// rows and owed steps. Skills: tool-error shapes repeated across transcripts, skill usage, earlier edits' effect.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { isProjectSettingsFile, parseWorkflowSource } from "./model-table-source.js";
import { calibrate } from "./calibration.js";
import { INDEX_BUDGET_DEFAULT, configPath, indexNameOf, indexPatterns, isCuratorLineId, landsSince, memoryDirs, projectDirName, stateDir, } from "./curator.js";
import { changedRows, stageEvidence, stagePicks, } from "./curator-tuning.js";
import { historyGitDir, historyLog } from "./curator-history.js";
import { shellCommand } from "./posix-shell.js";
import { EDIT_KEYS, inCloudWindow, owedDueLines } from "./queue.js";
import { researchWorkflows } from "./research-workflow.js";
import { fillSingleValues, requireViolations, ruleViolations, subjectOfLine, wordViolations, } from "./queue-hygiene.js";
// `](file.md)`, and `](file)` (a memory index may say «targets omit .md»); `#heading` is cut, a URL, a path and a non-memory file are none.
const LINK_RE = /\]\(([^)\s]+)\)/g;
// `[[target]]`, `[[target|label]]`, `[[target#heading]]`: the memory system's own link form (the name slug).
const WIKI_RE = /\[\[([^\]\n]+)\]\]/g;
/** The frontmatter `name:` of a memory file (what a `[[slug]]` link names when no `<slug>.md` exists). */
function frontName(text) {
    const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const v = /^name:\s*(.+?)\s*$/m.exec(front)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
    return v === undefined || v === "" ? undefined : v;
}
/** Every link of `text` into the memory dir, both forms; a path outside the dir (`a/b.md`) is not a link of it. */
function memoryRefs(text, names, bySlug) {
    const out = [];
    for (const m of text.matchAll(LINK_RE)) {
        const target = m[1].split("#")[0];
        if (target === "" || target.includes("/") || target.includes(":"))
            continue;
        const file = [target, `${target}.md`].find(n => n.endsWith(".md") && names.includes(n));
        // `](pic.png)` names a file of another kind: not a memory link; `](gone)` and `](gone.md)` are dangling
        if (file === undefined && /\.[A-Za-z0-9]{1,5}$/.test(target) && !target.endsWith(".md"))
            continue;
        out.push({ written: target, file });
    }
    for (const m of text.matchAll(WIKI_RE)) {
        const target = m[1].split("|")[0].split("#")[0].trim();
        if (target === "" || target.includes("/"))
            continue;
        const named = target.endsWith(".md") ? target : `${target}.md`;
        out.push({
            written: target,
            file: names.includes(named) ? named : bySlug.get(target),
        });
    }
    return out;
}
/** `*` in a file name pattern matches any run of characters; the rest is literal. */
function globRegExp(glob) {
    return new RegExp(`^${glob
        .split("*")
        .map(p => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`);
}
/** The index files of a memory dir: `indexes:` of the job, else the files its `index:` (a name, a `*` pattern or a list of them) names and every all-caps `*.md` (PARENT.md, ARCHIVE.md). */
function indexNames(job, names) {
    const listed = job.options.indexes;
    if (Array.isArray(listed))
        return listed.map(String);
    const patterns = indexPatterns(job).map(globRegExp);
    return names.filter(n => patterns.some(re => re.test(n)) || /^[A-Z][A-Z0-9_-]*\.md$/.test(n));
}
export function memoryCounts(job, project, since) {
    const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
    const budget = typeof job.options.index_budget_bytes === "number"
        ? job.options.index_budget_bytes
        : INDEX_BUDGET_DEFAULT;
    const out = [];
    for (const dir of memoryDirs(job, project)) {
        let names;
        try {
            names = fs.readdirSync(dir).filter(n => n.endsWith(".md"));
        }
        catch {
            continue;
        }
        names.sort();
        const idx = indexNames(job, names);
        const texts = new Map(names.map(n => [n, fs.readFileSync(path.join(dir, n), "utf8")]));
        const bySlug = new Map();
        for (const [n, t] of texts) {
            const slug = frontName(t);
            if (slug !== undefined && !bySlug.has(slug))
                bySlug.set(slug, n);
        }
        const refsOf = (name) => memoryRefs(texts.get(name) ?? "", names, bySlug);
        // A topic file belongs to the indexes that link it. One no index links belongs to the indexes whose chain of
        // links reaches it (the index links a hub, the hub links the notes); a link between two notes is no membership,
        // so the walk never continues through a file another index links. Every file the walk reads is checked for
        // links to nothing.
        const directBy = new Map();
        for (const name of idx)
            for (const ref of refsOf(name))
                if (ref.file !== undefined && !idx.includes(ref.file))
                    directBy.set(ref.file, (directBy.get(ref.file) ?? new Set()).add(name));
        const chainBy = new Map();
        const dangling = [];
        const seenDangling = new Set();
        const noteDangling = (from, ref) => {
            const key = `${from}\0${ref.written}`;
            if (ref.file !== undefined || seenDangling.has(key))
                return;
            seenDangling.add(key);
            dangling.push({ index: from, target: ref.written });
        };
        const indexes = idx.map(name => {
            const text = texts.get(name) ?? "";
            const direct = refsOf(name);
            const walked = new Set();
            const todo = [];
            for (const ref of direct) {
                if (ref.file === undefined)
                    dangling.push({ index: name, target: ref.written });
                else if (!idx.includes(ref.file) && !walked.has(ref.file)) {
                    walked.add(ref.file);
                    todo.push(ref.file);
                }
            }
            for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
                for (const ref of refsOf(next)) {
                    noteDangling(next, ref);
                    const f = ref.file;
                    if (f === undefined || idx.includes(f) || walked.has(f))
                        continue;
                    if (directBy.has(f))
                        continue;
                    walked.add(f);
                    chainBy.set(f, (chainBy.get(f) ?? new Set()).add(name));
                    todo.push(f);
                }
            }
            return { name, bytes: Buffer.byteLength(text), links: direct.length };
        });
        const files = [];
        const fresh = [];
        for (const name of names) {
            if (idx.includes(name))
                continue;
            const f = path.join(dir, name);
            const text = texts.get(name) ?? "";
            const st = fs.statSync(f);
            if ((st.birthtimeMs || st.mtimeMs) > from)
                fresh.push(name);
            const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
            files.push({
                name,
                bytes: Buffer.byteLength(text),
                description: /^description:\s*\S/m.test(front),
                indexes: [...(directBy.get(name) ?? chainBy.get(name) ?? [])],
            });
        }
        const main = indexes.find(i => i.name === indexNameOf(job));
        out.push({
            dir,
            indexes,
            indexBudget: { name: indexNameOf(job), bytes: main?.bytes ?? 0, budget },
            files,
            orphans: files.filter(f => f.indexes.length === 0).map(f => f.name),
            dangling,
            multiIndexed: files.filter(f => f.indexes.length > 1).map(f => f.name),
            newSinceLastRun: fresh,
        });
    }
    return out;
}
const norm = (t) => t.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 200);
/**
 * The queue's lines that break a check: a pending line without a required key (`require:`, default workflow and
 * touches), a research line whose workflow is no research workflow, a running line no live session runs, a
 * duplicate text, a project rule (`rules: [{match: {key: regex}, require: [key] | {key: regex}}]`), a forbidden word.
 * A rule whose missing key has one admissible value carries a `fill`.
 * The job's `research_workflow: <name>` names the task workflow a project runs its research lines through: a
 * research line with no workflow passes when `.claude/workflows/<name>.yaml|yml` exists, and so does a line naming it.
 * Without it, a line passes when the project has one research workflow (`researchWorkflows`), and so does a line naming one.
 */
export function hygieneFindings(queue, job, project, liveTasks, fillsApplied = false) {
    const out = [];
    const workflowExists = (name) => ["yaml", "yml"].some(x => fs.existsSync(path.join(project, ".claude", "workflows", `${name}.${x}`)));
    const researchNames = researchWorkflows(project);
    const research = researchNames.length === 1;
    // `research_workflow: <name>`: the project runs its research lines through that task workflow (its own hygiene
    // rules hold the deliverable). A line with no workflow of its own passes when the file exists; a line naming it
    // is no "not a research workflow". Unset: the checks below are the name test and research-task.
    const alt = typeof job.options.research_workflow === "string" &&
        /^[A-Za-z0-9][\w.-]*$/.test(job.options.research_workflow)
        ? job.options.research_workflow
        : undefined;
    const altExists = alt !== undefined && workflowExists(alt);
    const texts = new Map();
    // a finding carries `fill` only when the apply step will fill it (`edits: direct`, a pending or backlog line, a settable key)
    let fillable = [];
    const found = (id, v) => out.push({
        id,
        check: v.check,
        detail: v.detail,
        ...(v.fill !== undefined && fillable.some(f => f.key === v.fill?.key)
            ? { fill: v.fill }
            : {}),
    });
    for (const l of queue.lines) {
        if (isCuratorLineId(l.id))
            continue;
        const subject = subjectOfLine(l);
        fillable = fillsApplied ? fillSingleValues(subject, job.options, EDIT_KEYS) : [];
        const open = l.status === "pending" ||
            l.status === "backlog" ||
            l.status === "running" ||
            l.status === "awaiting";
        for (const v of requireViolations(subject, job.options))
            found(l.id, v);
        if (open && l.meta.kind === "research") {
            const wf = l.meta.workflow;
            const bad = wf !== undefined
                ? !wf.includes("research") && wf !== alt && !researchNames.includes(wf)
                : !research && !altExists;
            if (bad)
                out.push({
                    id: l.id,
                    check: "research",
                    detail: wf !== undefined
                        ? `workflow ${wf} is not a research workflow`
                        : alt !== undefined
                            ? `no research-task, and no ${alt} (the hygiene job's research_workflow), in the project`
                            : "no research-task in the project",
                });
        }
        if (l.status === "running" && !inCloudWindow(l) && !liveTasks.has(l.id))
            out.push({ id: l.id, check: "stuck", detail: "running, and no live session runs it" });
        if (l.status === "awaiting" && !liveTasks.has(l.id))
            out.push({ id: l.id, check: "stuck", detail: "awaiting, and no live session waits for it" });
        if (open && l.text !== "") {
            const key = norm(l.text);
            const first = texts.get(key);
            if (first !== undefined)
                out.push({ id: l.id, check: "duplicate", detail: `same text as ${first}` });
            else
                texts.set(key, l.id);
        }
        for (const v of ruleViolations(subject, job.options))
            found(l.id, v);
        for (const v of wordViolations(subject, job.options))
            found(l.id, v);
    }
    return out;
}
/** The project workflow files that carry a `model_table:`: `workflows:` dirs of the job, else `.claude/workflows`. */
function tunedWorkflows(job, project) {
    const dirs = Array.isArray(job.options.workflows)
        ? job.options.workflows.map(d => configPath(project, String(d)))
        : [path.join(project, ".claude", "workflows")];
    const out = [];
    for (const d of dirs) {
        let names;
        try {
            names = fs.readdirSync(d).filter(n => /\.ya?ml$/.test(n) && !isProjectSettingsFile(n));
        }
        catch {
            continue;
        }
        for (const n of names.sort()) {
            const file = path.join(d, n);
            try {
                const doc = YAML.parse(fs.readFileSync(file, "utf8"));
                if (doc && doc.model_table !== undefined)
                    out.push({
                        file,
                        name: typeof doc.name === "string" ? doc.name : n.replace(/\.ya?ml$/, ""),
                    });
            }
            catch {
                // a damaged file is the loader's to report
            }
        }
    }
    return out;
}
/** The tuning changes shown per workflow file: the newest. */
const TUNING_SHOWN = 3;
const TUNING_SCANNED = 60;
/** A file's text at `rev`, or undefined when it did not exist there. */
function showAt(dir, rev, name) {
    try {
        return execFileSync("git", ["show", `${rev}:./${name}`], {
            cwd: dir,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            maxBuffer: 1 << 24,
        });
    }
    catch {
        return undefined;
    }
}
const picksOf = (text) => {
    if (text === undefined)
        return undefined;
    try {
        return stagePicks(parseWorkflowSource(text));
    }
    catch {
        return undefined;
    }
};
/**
 * The newest tuning changes of each tuned workflow file: a commit whose diff changes a `model_table` row (the file
 * parsed at the commit and at its parent; a comment or any other edit is none). Each changed (stage, band) carries
 * the lands of that band on each side, in process-shape cells judged on that stage's own spend (curator-tuning.ts).
 * A side stops at the neighbouring change of the same stage and band.
 */
export function tuningChanges(job, project, entries) {
    const out = [];
    const findingsKey = typeof job.options.findings_key === "string" ? job.options.findings_key : undefined;
    for (const w of tunedWorkflows(job, project)) {
        const dir = path.dirname(w.file);
        const name = path.basename(w.file);
        let log = "";
        try {
            log = execFileSync("git", ["log", `-${TUNING_SCANNED}`, "--format=%H%x09%cI%x09%s", "--", name], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        }
        catch {
            continue; // not under git: no history to judge
        }
        const changes = log
            .split("\n")
            .filter(Boolean)
            .flatMap(line => {
            const [commit, at, subject] = line.split("\t");
            const now = picksOf(showAt(dir, commit, name));
            const was = picksOf(showAt(dir, `${commit}^`, name));
            if (now === undefined || was === undefined)
                return []; // no earlier table to compare with
            const changed = changedRows(was, now);
            return changed.length === 0
                ? []
                : [{ commit, at, subject: subject ?? "", t: Date.parse(at), changed, was, now }];
        });
        const lands = entries.filter(e => e.workflow === w.name);
        const day = 86_400_000;
        for (const c of changes.slice(0, TUNING_SHOWN)) {
            const stages = c.changed.map(ch => {
                const same = changes
                    .filter(o => o.changed.some(x => x.stage === ch.stage && x.band === ch.band))
                    .map(o => o.t);
                const next = Math.min(Number.POSITIVE_INFINITY, ...same.filter(t => t > c.t));
                const prev = Math.max(Number.NEGATIVE_INFINITY, ...same.filter(t => t < c.t));
                const after = lands.filter(e => {
                    const x = Date.parse(e.ended_at);
                    return x > c.t && x <= next;
                });
                const span = after.length === 0 ? 0 : Math.max(...after.map(e => Date.parse(e.ended_at))) - c.t;
                const before = lands.filter(e => {
                    const x = Date.parse(e.ended_at);
                    return x <= c.t && x > prev && x > c.t - Math.max(span, 7 * day);
                });
                const none = new Map();
                return stageEvidence(ch, before, after, { before: c.was.get(ch.stage) ?? none, after: c.now.get(ch.stage) ?? none }, findingsKey);
            });
            out.push({
                file: w.file,
                workflow: w.name,
                commit: c.commit,
                at: c.at,
                subject: c.subject,
                stages,
                enough: stages.some(s => s.enough),
            });
        }
    }
    return out;
}
// ---- lessons ----
/** The triage file of a queue: the header's `lessons_triage:` (relative = beside the queue), else the default beside it. */
export function triageFileOf(queue) {
    const dir = path.dirname(queue.file);
    const head = queue.header.lessons_triage?.trim();
    return head
        ? path.resolve(dir, head)
        : path.resolve(dir, "..", "backups", "slice-logs", "lessons-triage.txt");
}
/** A tool error's shape: its first line with paths, numbers, quoted text and ids written as placeholders. */
export function errorShape(text) {
    const first = text.split("\n").find(l => l.trim() !== "") ?? "";
    return first
        .replace(/<\/?tool_use_error>/g, "")
        .replace(/(["'`])(?:(?!\1).){0,200}\1/g, "<q>")
        .replace(/(?:~|\.{0,2})\/[^\s:,)]+/g, "<path>")
        .replace(/\b[0-9a-f]{7,40}\b/g, "<sha>")
        .replace(/\d+(?:\.\d+)?/g, "N")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160);
}
function resultText(c) {
    if (typeof c === "string")
        return c;
    if (Array.isArray(c))
        return c
            .map(x => typeof x === "object" && x !== null && typeof x.text === "string"
            ? x.text
            : "")
            .join("\n");
    return "";
}
/** All `.jsonl` files under `dir` changed after `since`, newest first, at most `max`. */
export function transcriptFiles(dir, since, max = 400) {
    const from = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
    const found = [];
    const walk = (d, depth) => {
        let ents;
        try {
            ents = fs.readdirSync(d, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const e of ents) {
            const f = path.join(d, e.name);
            if (e.isDirectory() && depth < 3 && e.name !== "memory")
                walk(f, depth + 1);
            else if (e.isFile() && e.name.endsWith(".jsonl")) {
                const t = fs.statSync(f).mtimeMs;
                if (t > from)
                    found.push({ f, t });
            }
        }
    };
    walk(dir, 0);
    return found
        .sort((a, b) => b.t - a.t)
        .slice(0, max)
        .map(x => x.f);
}
/** The error shapes seen in `min` or more transcripts, and the skills' usage, over `files`. */
export function transcriptFacts(files, skillsDirs, min = 3) {
    const shapes = new Map();
    const usage = {};
    const skillOf = (p) => {
        for (const d of skillsDirs) {
            const rel = path.relative(d, p);
            if (!rel.startsWith("..") && !path.isAbsolute(rel))
                return rel.split(path.sep)[0];
        }
        return undefined;
    };
    for (const f of files) {
        let text;
        try {
            text = fs.readFileSync(f, "utf8");
        }
        catch {
            continue;
        }
        for (const line of text.split("\n")) {
            if (!line.includes('"tool_result"') && !line.includes('"tool_use"'))
                continue;
            let j;
            try {
                j = JSON.parse(line);
            }
            catch {
                continue;
            }
            const content = Array.isArray(j.message?.content) ? j.message?.content : [];
            for (const c of content) {
                if (typeof c !== "object" || c === null)
                    continue;
                const b = c;
                if (b.type === "tool_result" && b.is_error === true) {
                    const raw = resultText(b.content);
                    const shape = errorShape(raw);
                    if (shape === "")
                        continue;
                    const s = shapes.get(shape) ?? {
                        files: new Set(),
                        count: 0,
                        example: raw.slice(0, 300),
                    };
                    s.files.add(f);
                    s.count++;
                    shapes.set(shape, s);
                }
                else if (b.type === "tool_use") {
                    const name = b.name === "Skill" && typeof b.input?.skill === "string"
                        ? b.input.skill
                        : b.name === "Read" && typeof b.input?.file_path === "string"
                            ? skillOf(b.input.file_path)
                            : undefined;
                    if (name !== undefined)
                        usage[name] = (usage[name] ?? 0) + 1;
                }
            }
        }
    }
    return {
        files: files.length,
        shapes: [...shapes]
            .filter(([, s]) => s.files.size >= min)
            .map(([shape, s]) => ({
            shape,
            transcripts: s.files.size,
            count: s.count,
            example: s.example,
        }))
            .sort((a, b) => b.transcripts - a.transcripts || b.count - a.count),
        usage,
    };
}
/** The skills directories of a job: `dirs:`, else `CLAUDE_SKILLS_DIR`, else `~/.claude/skills`. */
export function skillsDirs(job, project) {
    if (Array.isArray(job.options.dirs) && job.options.dirs.length > 0)
        return job.options.dirs.map(d => configPath(project, String(d)));
    return [process.env.CLAUDE_SKILLS_DIR ?? path.join(os.homedir(), ".claude", "skills")];
}
/** The transcript directory of a job: `transcripts:`, else the project's Claude Code directory. */
export function transcriptsDir(job, project) {
    if (typeof job.options.transcripts === "string")
        return configPath(project, job.options.transcripts);
    const home = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude");
    return path.join(home, "projects", projectDirName(project));
}
function skillInventory(dir, usage) {
    let ents = [];
    try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        // no such dir
    }
    const skills = ents
        .filter(e => e.isDirectory())
        .map(e => {
        const f = path.join(dir, e.name, "SKILL.md");
        let bytes = 0;
        try {
            bytes = fs.statSync(f).size;
        }
        catch {
            return null;
        }
        return {
            name: e.name,
            bytes,
            references: fs.existsSync(path.join(dir, e.name, "references")),
            preference: e.name.startsWith("preferences"),
            learned: e.name.startsWith("learned-"),
            uses: usage[e.name] ?? 0,
        };
    })
        .filter((x) => x !== null)
        .sort((a, b) => a.name.localeCompare(b.name));
    return { dir, skills };
}
/** The applied edits of a target whose commit body names `shape: <shape>` and `shape_transcripts: <n>`. */
function editEffects(target, transcripts, skills, dir) {
    const out = [];
    for (const line of historyLog(target, dir).split("\n").filter(Boolean)) {
        const commit = line.slice(0, 40);
        let body = "";
        let at = "";
        try {
            body = execFileSync("git", [`--git-dir=${historyGitDir(target, dir)}`, "show", "-s", "--format=%cI%n%b", commit], {
                encoding: "utf8",
            });
        }
        catch {
            continue;
        }
        [at = ""] = body.split("\n");
        const shape = /^shape: (.+)$/m.exec(body)?.[1];
        if (shape === undefined)
            continue;
        const before = Number(/^shape_transcripts: (\d+)$/m.exec(body)?.[1] ?? "0");
        const now = transcriptFacts(transcriptFiles(transcripts, at), skills, 1).shapes.find(s => s.shape === shape);
        out.push({
            target,
            commit,
            subject: line.slice(41),
            shape,
            before,
            since: now?.transcripts ?? 0,
        });
    }
    return out;
}
/** One job's counts, as the JSON the judge reads (`counts/<job>.json`), and a one-line summary. */
export function countJob(input) {
    const { ctx, job } = input;
    const project = ctx.config.project;
    const since = ctx.state.jobs[job.name]?.last_run_at;
    const dir = input.stateDir ?? stateDir();
    switch (job.bundled ? job.name : "project") {
        case "memory": {
            const dirs = memoryCounts(job, project, since);
            const n = dirs.reduce((a, d) => a +
                d.orphans.length +
                d.dangling.length +
                d.multiIndexed.length +
                d.files.filter(f => !f.description).length +
                (d.indexBudget.bytes > d.indexBudget.budget ? 1 : 0), 0);
            return {
                json: { job: job.name, since: since ?? null, dirs },
                summary: `memory: ${dirs.length} dir(s), ${n} mechanical finding(s)`,
            };
        }
        case "hygiene": {
            if (!input.queue)
                return {
                    json: { job: job.name, findings: [], note: "no queue" },
                    summary: "hygiene: no queue",
                };
            const findings = hygieneFindings(input.queue, job, project, input.liveTasks, ctx.config.edits === "direct");
            return {
                json: { job: job.name, queue: input.queue.file, findings },
                summary: `hygiene: ${findings.length} finding(s)`,
            };
        }
        case "calibration": {
            const lands = landsSince(input.ledger, ctx.scope, since);
            const all = landsSince(input.ledger, ctx.scope, undefined);
            const rows = calibrate(lands);
            const changes = tuningChanges(job, project, all);
            return {
                json: {
                    job: job.name,
                    since: since ?? null,
                    lands: lands.length,
                    rows,
                    tuning_changes: changes,
                },
                summary: `calibration: ${lands.length} new land(s), ${rows.length} row(s), ${changes.length} tuning change(s)`,
            };
        }
        case "lessons": {
            if (!input.queue)
                return { json: { job: job.name, triage: [], owed: [] }, summary: "lessons: no queue" };
            const triage = triageFileOf(input.queue);
            let rows = [];
            try {
                rows = fs
                    .readFileSync(triage, "utf8")
                    .split("\n")
                    .filter(l => l.trim() !== "");
            }
            catch {
                // no triage file: nothing unfiled
            }
            const owed = owedDueLines(input.queue);
            return {
                json: { job: job.name, triage_file: triage, triage: rows, owed },
                summary: `lessons: ${rows.length} triage row(s), ${owed.length} owed step(s)`,
            };
        }
        case "skills": {
            const skills = skillsDirs(job, project);
            const tdir = transcriptsDir(job, project);
            const min = typeof job.options.min_transcripts === "number" ? job.options.min_transcripts : 3;
            const facts = transcriptFacts(transcriptFiles(tdir, since), skills, min);
            const effects = skills.flatMap(s => editEffects(s, tdir, skills, dir));
            return {
                json: {
                    job: job.name,
                    since: since ?? null,
                    transcripts_dir: tdir,
                    transcripts: facts.files,
                    error_shapes: facts.shapes,
                    inventory: skills.map(s => skillInventory(s, facts.usage)),
                    earlier_edits: effects,
                },
                summary: `skills: ${facts.files} transcript(s), ${facts.shapes.length} repeated error shape(s), ${effects.length} earlier edit(s) to judge`,
            };
        }
        default: {
            const command = typeof job.options.command === "string" ? job.options.command : undefined;
            if (command === undefined)
                return {
                    json: { job: job.name, prompt: job.options.prompt },
                    summary: `${job.name}: no command`,
                };
            const r = spawnSync(shellCommand(process.env, undefined, project), ["-c", command], {
                cwd: project,
                encoding: "utf8",
                timeout: 120_000,
                maxBuffer: 1 << 20,
            });
            const stdout = (r.stdout ?? "").slice(0, 65_536);
            return {
                json: {
                    job: job.name,
                    prompt: job.options.prompt,
                    command,
                    exit: r.status,
                    stdout,
                    stderr: (r.stderr ?? "").slice(0, 4096),
                },
                summary: `${job.name}: command exit ${String(r.status)}, ${stdout.split("\n").filter(Boolean).length} line(s)`,
            };
        }
    }
}
