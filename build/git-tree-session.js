// What the git tree gate knows about a session: when it started, which changes of a tree were there before it,
// what its Edit / Write calls touched and which files it added to the index by name. One append-only JSON-lines
// file per session under the state dir: parallel agents of one session share it, and an append of one line needs
// no lock. Sub-agents carry the session id of their conversation, so their changes are the session's own.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { canon, fold } from "./path-canon.js";
import { stateDir } from "./workflow-dirs.js";
/** A record untouched this long belongs to no session that will come back to it. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** `git <args>` in `cwd`, never taking the optional locks a running git of the user's would meet. */
export function git(cwd, args, env, input) {
    // No file-system monitor: the gate reads a tree before the user has agreed to run anything in it.
    const quiet = ["--no-optional-locks", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false"];
    const r = spawnSync("git", [...quiet, ...args], {
        cwd,
        env: { ...env, LC_ALL: "C" },
        input,
        encoding: "utf8",
        timeout: 15_000,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024 * 1024,
    });
    return r.status === 0 ? r.stdout : undefined;
}
/** The working tree `dir` is in; undefined outside one (no repository, a bare one, no directory). */
export function treeAt(dir, env, globals = []) {
    const out = git(dir, [...globals, "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir", "--show-prefix"], env);
    if (out === undefined)
        return undefined;
    const [root, gitDir, commonDir, prefix = ""] = out.split("\n").map(l => l.replace(/\r$/, ""));
    if (!root || !gitDir || !commonDir)
        return undefined;
    return {
        root: canon(root),
        gitDir: canon(path.resolve(dir, gitDir)),
        commonDir: canon(path.resolve(dir, commonDir)),
        prefix,
    };
}
/** Every changed or untracked file of the tree. */
export function changes(tree, env) {
    const out = git(tree.root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], env);
    const found = [];
    for (const record of (out ?? "").split("\0")) {
        if (record.length < 4)
            continue;
        const x = record[0];
        const y = record[1];
        const untracked = x === "?";
        found.push({
            path: record.slice(3),
            untracked,
            staged: !untracked && x !== " ",
            unstaged: !untracked && y !== " ",
        });
    }
    return found;
}
export function headOf(tree, env) {
    return git(tree.root, ["rev-parse", "--verify", "--quiet", "HEAD"], env)?.trim() ?? "";
}
/** Last modification of a file of the tree (the link's own for a symlink); undefined for a removed one. */
export function modifiedAt(file) {
    return fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs;
}
/**
 * Whether the tree came into being after the session started: a linked worktree by the `commondir` file git
 * writes once when it adds one, a clone or `git init` by the birth of its git directory.
 */
export function madeSince(tree, start) {
    if (fold(tree.gitDir) !== fold(tree.commonDir)) {
        const made = modifiedAt(path.join(tree.gitDir, "commondir"));
        return made !== undefined && made > start;
    }
    const born = fs.statSync(tree.gitDir, { throwIfNoEntry: false })?.birthtimeMs;
    return born !== undefined && born > start;
}
/** A file of the tree as the record names it. */
export function fileKey(root, relative) {
    return fold(path.join(root, relative));
}
function recordDir(env) {
    return path.join(stateDir(env), "git-gate");
}
function recordFile(env, session) {
    return path.join(recordDir(env), `${session.replace(/[^\w.-]/g, "_")}.jsonl`);
}
function append(env, session, entry) {
    fs.mkdirSync(recordDir(env), { recursive: true });
    fs.appendFileSync(recordFile(env, session), JSON.stringify(entry) + "\n");
}
export function readRecord(env, session) {
    let start;
    const snapshots = new Map();
    const edited = new Set();
    const accepted = new Set();
    let text = "";
    try {
        if (session)
            text = fs.readFileSync(recordFile(env, session), "utf8");
    }
    catch {
        // No record: the session's changes cannot be known.
    }
    for (const line of text.split("\n")) {
        if (line === "")
            continue;
        let e;
        try {
            e = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (e.t === "start")
            start ??= e.at;
        else if (e.t === "snap") {
            const key = fold(e.root);
            // The first reading of a tree is the one that predates the session's work.
            if (!snapshots.has(key))
                snapshots.set(key, { head: e.head, paths: new Set(e.paths) });
        }
        else if (e.t === "edit")
            edited.add(e.file);
        else if (e.t === "accept")
            for (const f of e.files)
                accepted.add(f);
    }
    return { start, snapshots, edited, accepted };
}
/**
 * Keep what is dirty in the tree of `dir` and was so before the session: all of it at the session's start,
 * later only the files not modified since (a later change may be the session's own command).
 */
function snapshot(env, session, dir, start) {
    const tree = treeAt(dir, env);
    if (!tree)
        return;
    const record = readRecord(env, session);
    if (record.snapshots.has(fold(tree.root)))
        return;
    const since = record.start;
    if (since === undefined || (start === undefined && madeSince(tree, since)))
        return;
    const paths = changes(tree, env)
        .map(c => c.path)
        .filter(p => {
        if (start !== undefined)
            return true;
        const at = modifiedAt(path.join(tree.root, p));
        return at !== undefined && at < since;
    });
    append(env, session, { t: "snap", root: tree.root, head: headOf(tree, env), paths });
}
function prune(env, now) {
    let names;
    try {
        names = fs.readdirSync(recordDir(env));
    }
    catch {
        return;
    }
    for (const name of names) {
        const file = path.join(recordDir(env), name);
        const at = modifiedAt(file);
        if (at !== undefined && now - at > KEEP_MS)
            fs.rmSync(file, { force: true });
    }
}
/** The session began in `cwd`. A resume or a compaction of a recorded session changes nothing. */
export function recordStart(env, session, cwd, now = Date.now()) {
    prune(env, now);
    if (readRecord(env, session).start !== undefined)
        return;
    append(env, session, { t: "start", at: now });
    snapshot(env, session, cwd, now);
}
/** An Edit / Write of the session is about to change `file`: read its tree first, then note the file. */
export function recordEdit(env, session, file) {
    let dir = path.dirname(file);
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir)
        dir = path.dirname(dir);
    snapshot(env, session, dir);
    append(env, session, { t: "edit", file: fold(canon(file)) });
}
/** The session took these files into the index itself (by name, or after a warning that named them). */
export function recordAccepted(env, session, files) {
    if (files.length > 0)
        append(env, session, { t: "accept", files: [...files] });
}
