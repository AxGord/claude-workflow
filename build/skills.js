// The bundled skills on a user's machine. The plugin serves them itself: `.claude-plugin/plugin.json` lists
// `templates/skills` (the default set) and `templates/skills-stack` (the stack pack) as its skill directories, and
// every bundled SKILL.md is in the hidden form (scripts/skill-form.mjs: no description, `user-invocable: false`),
// so a skill stays out of the model's skill listing and the / menu and `Skill("<name>")` loads it by its bare
// name wherever the plugin is enabled. A same-named skill of the user (~/.claude/skills) or the project
// (.claude/skills) loads instead; the plugin's stays reachable as `workflow:<name>`. Nothing is copied any more.
//
// An earlier release copied the default set into ~/.claude/skills and recorded each copy in a manifest in the
// engine's state dir. `migrateSkills` (the SessionStart hook, while that manifest exists) removes the recorded
// copies that are still UNEDITED (their files equal what a release shipped: the manifest's record, this release's
// version, or any version in `templates/skills-history.txt`), so the plugin's version loads; an edited copy stays
// and is the user's override from then on. It refuses to delete anything in a skills dir that is a symlink or
// lies under one (a store the user keeps elsewhere, perhaps the very source of the bundle): it names what it
// would remove instead. A skill named `learned-<name>` is the user's own (lessons kept beside bundled `<name>`):
// never shipped, recorded or removed (`splitSkill` moves the additions of an edited copy there). Only node
// built-ins here: the hook runs this at a session start.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copySkill, liveForm } from "../scripts/skill-form.mjs";
/** Under its own subdirectory: a `*.json` directly in the state dir is a session to `Storage.list()`. */
export const MANIFEST_FILE = path.join("skills", "manifest.json");
const IGNORED_FILES = new Set([".DS_Store"]);
/** The personal sibling of a bundled skill: `learned-<name>`, written by reflection or by `splitSkill`, invisible to the manifest. */
export const LEARNED_PREFIX = "learned-";
export const isLearned = (name) => name.startsWith(LEARNED_PREFIX);
/** A staging directory an earlier release's copy left in the skills dir: a dot name. */
const SCRATCH = ".wf-";
/** Where each set lives under `<root>/templates`: both are the plugin's skill directories. */
const DEFAULT_SET = "skills";
const STACK_SET = "skills-stack";
/** Beside the manifest: the SessionStart hook keeps a link to the plugin's `scripts/wf-skills` here, a stable path for an agent. */
export const CLI_LINK = path.join("skills", "wf-skills");
const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
/** Every regular file under `dir` (a Finder `.DS_Store` aside), by relative path. */
export function hashTree(dir) {
    const out = {};
    const walk = (rel) => {
        const names = fs.readdirSync(path.join(dir, rel)).sort();
        for (const name of names) {
            if (IGNORED_FILES.has(name))
                continue;
            const r = rel ? `${rel}/${name}` : name;
            try {
                const st = fs.statSync(path.join(dir, r));
                if (st.isDirectory())
                    walk(r);
                else if (st.isFile())
                    out[r] = sha256(fs.readFileSync(path.join(dir, r)));
            }
            catch {
                // a broken link or a file gone while reading: not part of the skill
            }
        }
    };
    walk("");
    return out;
}
/** One digest for a whole skill: its file set and every file's content. */
export function treeDigest(files) {
    const lines = Object.keys(files)
        .sort()
        .map(rel => `${rel}\0${files[rel]}\n`);
    return sha256(lines.join(""));
}
function shippedSet(root, set) {
    const dir = path.join(root, "templates", set);
    const out = new Map();
    if (!fs.existsSync(dir))
        return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory() && !isLearned(ent.name))
            out.set(ent.name, hashTree(path.join(dir, ent.name)));
    }
    return out;
}
/** The skills this release ships, by name: the default set and the stack pack. */
export function shippedSkills(root) {
    return new Map([...shippedSet(root, DEFAULT_SET), ...shippedSet(root, STACK_SET)]);
}
/** The names of the stack pack. */
export function stackSkillNames(root) {
    return new Set(shippedSet(root, STACK_SET).keys());
}
/** The directory the plugin serves a shipped skill from. */
export function sourceDir(root, name) {
    const stack = path.join(root, "templates", STACK_SET, name);
    return fs.existsSync(stack) ? stack : path.join(root, "templates", DEFAULT_SET, name);
}
/** Every `<digest> <name>` line of the history file: the versions of each skill the repo ever shipped. */
export function loadHistory(root) {
    const out = new Map();
    let text;
    try {
        text = fs.readFileSync(path.join(root, "templates", "skills-history.txt"), "utf8");
    }
    catch {
        return out;
    }
    for (const line of text.split("\n")) {
        const m = /^([0-9a-f]{64}) (\S+)$/.exec(line);
        if (!m)
            continue;
        const set = out.get(m[2]) ?? new Set();
        set.add(m[1]);
        out.set(m[2], set);
    }
    return out;
}
export function engineVersion(root) {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
        return pkg.version ?? "0.0.0";
    }
    catch {
        return "0.0.0";
    }
}
export function skillsDir(env = process.env) {
    if (env.CLAUDE_SKILLS_DIR)
        return path.resolve(env.CLAUDE_SKILLS_DIR);
    return path.join(env.HOME || os.homedir(), ".claude", "skills");
}
/** The manifest, or null when there is none (or it is unreadable). */
export function readManifest(stateDir) {
    try {
        const raw = JSON.parse(fs.readFileSync(path.join(stateDir, MANIFEST_FILE), "utf8"));
        if (raw.version !== 1 || typeof raw.skills !== "object" || raw.skills === null)
            return null;
        return {
            version: 1,
            skills: raw.skills,
            deleted: Array.isArray(raw.deleted) ? raw.deleted : [],
            noticed: raw.noticed ?? {},
            ...(typeof raw.refused === "string" ? { refused: raw.refused } : {}),
        };
    }
    catch {
        return null;
    }
}
export function writeManifest(stateDir, manifest) {
    const file = path.join(stateDir, MANIFEST_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
    fs.renameSync(tmp, file);
}
/** What sits at `p`: nothing, a real directory, or anything else (a link, a stray file) — which is the user's. */
function kindOf(p) {
    try {
        return fs.lstatSync(p).isDirectory() ? "dir" : "other";
    }
    catch {
        return "none";
    }
}
/** The hashes of the shipped skill `name` as a copy holds it: SKILL.md in the live form (`shipped` is its hashTree). */
function liveHashes(ctx, name, shipped) {
    if (shipped["SKILL.md"] === undefined)
        return shipped;
    return { ...shipped, "SKILL.md": sha256(shippedText(ctx, name, "SKILL.md")) };
}
/**
 * For every skill the release ships or the manifest records: whether a copy in the skills dir shadows the
 * plugin's, and whether that copy is one an engine release made, unedited. A name neither shipped nor present is left out.
 */
export function planSkills(ctx, manifest) {
    const shipped = shippedSkills(ctx.root);
    const stack = stackSkillNames(ctx.root);
    const history = loadHistory(ctx.root);
    const entries = manifest?.skills ?? {};
    const names = [...new Set([...shipped.keys(), ...Object.keys(entries)])]
        .filter(n => !isLearned(n))
        .sort();
    const rows = [];
    for (const name of names) {
        const ship = shipped.get(name);
        const entry = entries[name];
        const dir = path.join(ctx.skillsDir, name);
        const kind = kindOf(dir);
        const row = (state) => ({
            name,
            shipped: ship !== undefined,
            pack: stack.has(name),
            installed: kind !== "none",
            recorded: entry !== undefined,
            state,
        });
        if (kind === "none") {
            if (ship)
                rows.push(row("served"));
            continue;
        }
        if (kind === "other") {
            rows.push(row("override"));
            continue;
        }
        const have = treeDigest(hashTree(dir));
        const unedited = (ship !== undefined &&
            (have === treeDigest(ship) || have === treeDigest(liveHashes(ctx, name, ship)))) ||
            (entry !== undefined && have === treeDigest(entry.files)) ||
            history.get(name)?.has(have) === true;
        rows.push(row(unedited ? "copy" : "override"));
    }
    return rows;
}
/**
 * Put back a copy an earlier release's two-rename swap left as `.wf-old.<name>.<pid>` (a crash between the
 * renames), before anything is planned, so the gap is not taken for a missing copy.
 */
function restoreInterrupted(skills) {
    if (!fs.existsSync(skills))
        return;
    for (const entry of fs.readdirSync(skills)) {
        const m = /^\.wf-old\.(.+)\.\d+$/.exec(entry);
        if (m && kindOf(path.join(skills, m[1])) === "none") {
            fs.renameSync(path.join(skills, entry), path.join(skills, m[1]));
        }
    }
}
/** The staging entries a sweep would remove: an `.wf-old.<name>.<pid>` whose `<name>` is gone is restored first, so it stays. */
function scratchEntries(skills) {
    if (!fs.existsSync(skills))
        return [];
    return fs.readdirSync(skills).filter(entry => {
        if (!entry.startsWith(SCRATCH))
            return false;
        const m = /^\.wf-old\.(.+)\.\d+$/.exec(entry);
        return !(m && kindOf(path.join(skills, m[1])) === "none");
    });
}
/**
 * `<stateDir>/skills.lock`: one process changing the skills dir at a time; a lock older than a minute is a crash's.
 * Held by another process: waits up to ten seconds when `wait`, else gives up (null). A lock that cannot be created
 * for any other reason (an unwritable or full state dir) is null for the hook's migration and an error otherwise.
 */
export function withSkillsLock(stateDir, wait, fn) {
    const lock = path.join(stateDir, "skills.lock");
    const sleep = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0;; attempt++) {
        try {
            fs.mkdirSync(stateDir, { recursive: true });
            fs.mkdirSync(lock);
            break;
        }
        catch (err) {
            if (err.code !== "EEXIST") {
                if (wait)
                    throw err;
                return null; // the hook's migration: nothing to do here, and it must never fail the start
            }
            if (attempt >= 100)
                return null;
            let age = 0;
            try {
                age = Date.now() - fs.statSync(lock).mtimeMs;
            }
            catch {
                continue; // released between the mkdir and the stat: try again at once
            }
            if (age > 60_000) {
                fs.rmSync(lock, { recursive: true, force: true });
                continue;
            }
            if (!wait)
                return null;
            Atomics.wait(sleep, 0, 0, 100);
        }
    }
    try {
        return fn();
    }
    finally {
        fs.rmSync(lock, { recursive: true, force: true });
    }
}
/**
 * Why nothing may be deleted in `dir`, or null: a skills dir that is a symlink, or lies under one, is a store the
 * user keeps elsewhere (on a maintainer's machine the very source the bundle is copied from).
 */
export function linkedStore(dir) {
    try {
        if (fs.lstatSync(dir).isSymbolicLink())
            return `${dir} is a symlink to ${fs.realpathSync(dir)}`;
        const real = fs.realpathSync(dir);
        if (real !== path.resolve(dir))
            return `${dir} lies under a symlink (it resolves to ${real})`;
    }
    catch {
        // no skills dir: nothing to delete in it
    }
    return null;
}
/**
 * The one-time move from copies to the plugin's own skills. Null when there is no manifest (nothing an earlier
 * release copied is known, so nothing is touched). Removes every recorded copy that is still unedited and the
 * manifest, keeps an edited copy and every `learned-*`; refuses in a linked store (see `linkedStore`) and then only
 * records the reason. `dryRun` reads and writes nothing else.
 */
export function migrateSkills(ctx, dryRun = false) {
    const plan = (manifest) => {
        const rows = planSkills(ctx, manifest).filter(r => r.recorded && r.installed);
        return {
            remove: rows.filter(r => r.state === "copy").map(r => r.name),
            keep: rows.filter(r => r.state === "override").map(r => r.name),
            refused: linkedStore(ctx.skillsDir),
        };
    };
    if (dryRun) {
        const manifest = readManifest(ctx.stateDir);
        return manifest ? { ...plan(manifest), done: false, news: false } : null;
    }
    return withSkillsLock(ctx.stateDir, false, () => {
        const manifest = readManifest(ctx.stateDir);
        if (!manifest)
            return null;
        const refused = linkedStore(ctx.skillsDir);
        if (refused === null)
            restoreInterrupted(ctx.skillsDir);
        const p = plan(manifest);
        if (p.refused !== null) {
            const news = manifest.refused !== p.refused;
            if (news)
                writeManifest(ctx.stateDir, { ...manifest, refused: p.refused });
            return { ...p, done: false, news };
        }
        for (const name of p.remove) {
            const dir = path.join(ctx.skillsDir, name);
            if (kindOf(dir) === "dir")
                fs.rmSync(dir, { recursive: true, force: true });
        }
        for (const name of scratchEntries(ctx.skillsDir)) {
            fs.rmSync(path.join(ctx.skillsDir, name), { recursive: true, force: true });
        }
        fs.rmSync(path.join(ctx.stateDir, MANIFEST_FILE), { force: true });
        return { ...p, done: true, news: p.remove.length + p.keep.length > 0 };
    });
}
/** What the hook prints after a migration that found something, once; "" otherwise. */
export function migrationNote(r, skills, cmd) {
    if (r === null || !r.news)
        return "";
    const head = "Workflow plugin: the bundled skills are now served by the plugin itself (loaded by name, kept out of the skill list).";
    const kept = r.keep.length === 0
        ? ""
        : ` Kept your edited copies, which load instead of the plugin's: ${r.keep.join(", ")} ` +
            `(\`${cmd} diff ${r.keep[0]}\` shows the difference, \`${cmd} split ${r.keep[0]}\` moves text you only added to learned-${r.keep[0]}, ` +
            `\`${cmd} update ${r.keep[0]}\` drops your copy, saved first, so the plugin's loads).`;
    if (r.refused !== null) {
        const listed = r.remove.length === 0
            ? ""
            : ` The unedited copies an earlier release made there were left in place and load instead of the plugin's: ${r.remove.join(", ")}; remove the ones that are only copies yourself (\`${cmd} migrate --dry-run\` lists them).`;
        return `${head} Nothing was deleted in ${skills}: ${r.refused}.${listed}${kept}`;
    }
    const removed = r.remove.length === 0
        ? ""
        : ` Removed the ${r.remove.length} unedited cop${r.remove.length === 1 ? "y" : "ies"} an earlier release made in ${skills}: ${r.remove.join(", ")}.`;
    return `${head}${removed}${kept}`;
}
/** Save the directory `dir` to `<stateDir>/skill-backups/<name>.<time>.<pid>`, then remove it; returns the backup. */
function backupAndRemove(ctx, name, dir) {
    const backup = path.join(ctx.stateDir, "skill-backups", `${name}.${Date.now()}.${process.pid}`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.cpSync(dir, backup, { recursive: true, dereference: true });
    fs.rmSync(dir, { recursive: true, force: true });
    return backup;
}
/** Drop the manifest's record of `name` (the copy is gone), when there is a manifest. */
function forget(ctx, name) {
    const had = readManifest(ctx.stateDir);
    if (!had || !(name in had.skills))
        return;
    const skills = { ...had.skills };
    delete skills[name];
    writeManifest(ctx.stateDir, { ...had, skills });
}
/**
 * Take the shipped version of `name`: remove the copy in the skills dir so the plugin's loads. An edited copy is
 * saved to `<stateDir>/skill-backups` first (returned); a link is the user's and refused. Null when no copy was there.
 */
export function updateSkill(ctx, name) {
    if (!shippedSkills(ctx.root).has(name))
        throw new Error(`no bundled skill named ${name}`);
    const result = withSkillsLock(ctx.stateDir, true, () => {
        const dir = path.join(ctx.skillsDir, name);
        const kind = kindOf(dir);
        if (kind === "other")
            throw new Error(`${dir} is a link or a file: yours, remove it yourself`);
        if (kind === "none")
            return { backup: null };
        const row = planSkills(ctx, readManifest(ctx.stateDir)).find(r => r.name === name);
        let backup = null;
        if (row?.state === "override")
            backup = backupAndRemove(ctx, name, dir);
        else
            fs.rmSync(dir, { recursive: true, force: true });
        forget(ctx, name);
        return { backup };
    });
    if (result === null)
        throw new Error("another process is changing the skills; try again");
    return result.backup;
}
export function planRemove(ctx) {
    const rows = planSkills(ctx, readManifest(ctx.stateDir));
    return {
        remove: rows.filter(r => r.installed && r.state === "copy").map(r => r.name),
        keep: rows.filter(r => r.installed && r.state === "override" && r.shipped).map(r => r.name),
        scratch: scratchEntries(ctx.skillsDir),
    };
}
/** Remove every unedited engine copy and the manifest; an edited copy and a skill the engine never shipped stay. */
export function removeSkills(ctx) {
    const stateExisted = fs.existsSync(ctx.stateDir);
    const result = withSkillsLock(ctx.stateDir, true, () => {
        if (fs.existsSync(ctx.skillsDir))
            restoreInterrupted(ctx.skillsDir);
        const plan = planRemove(ctx);
        for (const name of plan.remove) {
            fs.rmSync(path.join(ctx.skillsDir, name), { recursive: true, force: true });
        }
        for (const name of plan.scratch) {
            fs.rmSync(path.join(ctx.skillsDir, name), { recursive: true, force: true });
        }
        fs.rmSync(path.dirname(path.join(ctx.stateDir, MANIFEST_FILE)), {
            recursive: true,
            force: true,
        });
        return plan;
    });
    if (result === null)
        throw new Error("another process is changing the skills; try again");
    if (!stateExisted)
        fs.rmSync(ctx.stateDir, { recursive: true, force: true });
    return result;
}
/** The `learned-*` skills in the skills dir: the user's, listed apart and never touched. */
export function learnedSkills(ctx) {
    if (!fs.existsSync(ctx.skillsDir))
        return [];
    return fs
        .readdirSync(ctx.skillsDir)
        .filter(n => isLearned(n) && kindOf(path.join(ctx.skillsDir, n)) !== "none")
        .sort();
}
/**
 * A new `learned-<name>/SKILL.md`: the description makes Claude Code load it by itself wherever `<name>` applies
 * (a scratch probe on 2.1.327 loaded it by description alone, with and without an explicit `Skill(<name>)`).
 */
export function learnedSkillStub(name) {
    return (`---\nname: ${LEARNED_PREFIX}${name}\n` +
        `description: Your own lessons for the ${name} skill - load them whenever ${name} is loaded or its topic comes up\n---\n\n` +
        `# Learned: ${name}\n\nLessons that belong with the bundled \`${name}\` skill. The engine never ships, updates or removes this file.\n`);
}
/** The live form of the shipped skill `name` (the description in its frontmatter) in a new temp directory; the caller removes it. */
export function shippedLiveCopy(ctx, name) {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "wf-skill-live-"));
    copySkill(sourceDir(ctx.root, name), path.join(out, name), "live");
    return path.join(out, name);
}
/** Largest middle part (after the common head and tail are cut) the line matching below will compare. */
const MAX_LCS_CELLS = 25_000_000;
/** Which lines of `b` are matched to a line of `a` in a longest common subsequence; null when `a` is not a subsequence of `b`. */
function matchedLines(a, b) {
    const kept = new Array(b.length).fill(false);
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head])
        kept[head++] = true;
    let tail = 0;
    while (tail < a.length - head &&
        tail < b.length - head &&
        a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
        kept[b.length - 1 - tail++] = true;
    }
    const am = a.slice(head, a.length - tail);
    const bm = b.slice(head, b.length - tail);
    if (am.length === 0)
        return kept;
    if (am.length > bm.length || am.length * bm.length > MAX_LCS_CELLS)
        return null;
    const w = bm.length + 1;
    const dp = new Int32Array((am.length + 1) * w);
    for (let i = am.length - 1; i >= 0; i--) {
        for (let j = bm.length - 1; j >= 0; j--) {
            dp[i * w + j] =
                am[i] === bm[j]
                    ? dp[(i + 1) * w + j + 1] + 1
                    : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
        }
    }
    if (dp[0] !== am.length)
        return null;
    for (let i = 0, j = 0; i < am.length;) {
        if (am[i] === bm[j]) {
            kept[head + j] = true;
            i++;
            j++;
        }
        else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1])
            i++;
        else
            j++;
    }
    return kept;
}
/** The line index of the `---` closing a leading frontmatter block, or -1 when the text has none. */
function frontmatterEnd(lines) {
    if (lines[0] !== "---")
        return -1;
    return lines.indexOf("---", 1);
}
const trimBlank = (lines) => lines.join("\n").replace(/^\n+|\s+$/g, "");
/** Whether `text` stands in `base` as a whole section (its "moved from" line and block), not as a part of a longer one. */
function holdsSection(base, text) {
    for (let at = base.indexOf(text); at >= 0; at = base.indexOf(text, at + 1)) {
        const before = base.slice(0, at);
        const after = base.slice(at + text.length);
        if ((before === "" || before.endsWith("\n\n")) && /^\s*($|_Moved from )/.test(after)) {
            return true;
        }
    }
    return false;
}
/** A shipped file's text as a copy holds it: SKILL.md in the live form, any other file as it is. */
function shippedText(ctx, name, rel) {
    const text = fs.readFileSync(path.join(sourceDir(ctx.root, name), rel), "utf8");
    return rel === "SKILL.md" ? liveForm(text) : text;
}
/** What `split` would move, or the reason it refuses: only a copy that is the shipped text plus added lines and files splits. */
function planSplit(ctx, name) {
    const shipped = shippedSkills(ctx.root).get(name);
    if (!shipped)
        throw new Error(`no bundled skill named ${name}`);
    const mine = path.join(ctx.skillsDir, name);
    const kind = kindOf(mine);
    if (kind === "none")
        throw new Error(`${name} has no copy in ${ctx.skillsDir}`);
    if (kind === "other")
        throw new Error(`${mine} is a link: yours, never touched`);
    const row = planSkills(ctx, readManifest(ctx.stateDir)).find(r => r.name === name);
    if (row?.state !== "override")
        throw new Error(`${name} is not edited (${row?.state}): nothing to split`);
    const have = hashTree(mine);
    const sections = [];
    const added = {};
    for (const rel of Object.keys(shipped)) {
        if (have[rel] === undefined)
            throw new Error(`refusing: ${rel} was deleted from your copy of ${name}`);
    }
    for (const rel of Object.keys(have).sort()) {
        if (shipped[rel] === undefined) {
            added[rel] = fs.readFileSync(path.join(mine, rel));
            continue;
        }
        if (have[rel] === shipped[rel])
            continue;
        const text = fs.readFileSync(path.join(mine, rel), "utf8");
        const shippedLines = shippedText(ctx, name, rel);
        if (text === shippedLines)
            continue;
        const was = shippedLines.split("\n");
        const now = text.split("\n");
        const kept = matchedLines(was, now);
        if (kept === null) {
            throw new Error(`refusing: ${rel} of ${name} has lines changed or removed, not only added; ` +
                `\`wf-skills diff ${name}\` shows them, \`wf-skills update ${name}\` drops your copy so the shipped text loads (your copy is saved first)`);
        }
        const close = frontmatterEnd(now);
        let anchor = "";
        for (let i = 0; i < now.length;) {
            if (kept[i]) {
                if (now[i].trim() !== "")
                    anchor = now[i].trim().slice(0, 60);
                i++;
                continue;
            }
            let end = i;
            while (end < now.length && !kept[end])
                end++;
            const block = trimBlank(now.slice(i, end));
            if (rel === "SKILL.md" && close >= 0 && i < close && block !== "") {
                throw new Error(`refusing: SKILL.md of ${name} has lines added to its frontmatter (name, description): they cannot move into a learned skill`);
            }
            if (block !== "") {
                const where = anchor ? `${rel}, after "${anchor}"` : rel;
                sections.push({ block, text: `_Moved from your copy of ${name} (${where}):_\n\n${block}` });
            }
            i = end;
        }
    }
    return { sections, added };
}
/**
 * Move what the user added to an edited copy of a bundled skill into `learned-<name>`, then remove the copy (saved to
 * `<stateDir>/skill-backups` first) so the plugin's shipped version loads again, all under one hold of the skills
 * lock. Refuses (nothing written) unless the copy is the shipped text plus added lines and files; a run that died
 * after the learned write is finished by the next one.
 */
export function splitSkill(ctx, name) {
    const result = withSkillsLock(ctx.stateDir, true, () => {
        if (fs.existsSync(ctx.skillsDir))
            restoreInterrupted(ctx.skillsDir);
        const plan = planSplit(ctx, name);
        const learned = path.join(ctx.skillsDir, `${LEARNED_PREFIX}${name}`);
        if (kindOf(learned) === "other")
            throw new Error(`${learned} is not a directory: left as it is`);
        for (const [rel, bytes] of Object.entries(plan.added)) {
            const to = path.join(learned, rel);
            if (rel === "SKILL.md" || (fs.existsSync(to) && !fs.readFileSync(to).equals(bytes))) {
                throw new Error(`refusing: ${to} exists with other content`);
            }
        }
        fs.mkdirSync(learned, { recursive: true });
        const skillFile = path.join(learned, "SKILL.md");
        const base = fs.existsSync(skillFile)
            ? fs.readFileSync(skillFile, "utf8")
            : learnedSkillStub(name);
        // A section the learned skill already holds was written by a run that died before the removal: not twice.
        const fresh = plan.sections.filter(sec => !holdsSection(base, sec.text));
        if (fresh.length > 0) {
            const tmp = `${skillFile}.tmp.${process.pid}`;
            fs.writeFileSync(tmp, `${base.trimEnd()}\n\n${fresh.map(sec => sec.text).join("\n\n")}\n`);
            fs.renameSync(tmp, skillFile);
        }
        else if (!fs.existsSync(skillFile)) {
            fs.writeFileSync(skillFile, base);
        }
        for (const [rel, bytes] of Object.entries(plan.added)) {
            fs.mkdirSync(path.dirname(path.join(learned, rel)), { recursive: true });
            fs.writeFileSync(path.join(learned, rel), bytes);
        }
        const backup = backupAndRemove(ctx, name, path.join(ctx.skillsDir, name));
        forget(ctx, name);
        return { learned, sections: fresh.length, files: Object.keys(plan.added), backup };
    });
    if (result === null)
        throw new Error("another process is changing the skills; try again");
    return result;
}
