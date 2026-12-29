// The git calls of a Bash command: which directory each runs in, its subcommand and its arguments. The command
// is read by the splitter of the other gates (`splitSegments`, `stripHeredocs`) and the variable and redirect
// reading of the sed gate; nothing here parses a shell text of its own.
import { resolveIn } from "./path-canon.js";
import { basename, commandOf, splitSegments } from "./pool-gate.js";
import { assign, read, redirectsOf } from "./sed-gate.js";
import { cdDestination, programAt } from "./shell-walk.js";
import { stripHeredocs } from "./trust-write-gate.js";
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Global options of git that take the next word. */
const GLOBAL_VALUE = new Set([
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--exec-path",
    "--config-env",
]);
const INDEX = "GIT_INDEX_FILE";
/** The `git` call of `words` (the first word is git), or nothing when it names no subcommand. */
function gitCall(words, fed, ownIndex, walk) {
    const word = (w) => {
        const r = read(w, walk.command, walk.vars);
        return { text: r.text, known: r.known };
    };
    let dir = walk.dir;
    const globals = [];
    let k = 1;
    for (; k < words.length && words[k].value.startsWith("-"); k++) {
        const option = words[k].value;
        if (option === "-C") {
            const to = k + 1 < words.length ? word(words[++k]) : undefined;
            dir = to?.known && dir !== undefined ? resolveIn(dir, to.text) : undefined;
        }
        else if (GLOBAL_VALUE.has(option)) {
            const value = k + 1 < words.length ? word(words[++k]).text : "";
            if (option === "--git-dir" || option === "--work-tree")
                globals.push(`${option}=${value}`);
        }
        else if (/^--(git-dir|work-tree)=/.test(option))
            globals.push(word(words[k]).text);
    }
    if (k >= words.length)
        return undefined;
    const args = words.slice(k + 1).map(word);
    if (fed)
        args.push({ text: ".", known: false });
    return {
        dir,
        globals,
        sub: words[k].value,
        args,
        stashed: walk.stashed,
        unstagedBefore: walk.unstaged,
        madeRepository: walk.made,
        privateIndex: ownIndex || walk.privateIndex,
    };
}
/** What a call leaves behind for the later calls of the same command. */
function follow(call, walk) {
    const flags = call.args.map(a => a.text);
    if (call.sub === "stash") {
        const words = flags.filter((f, i) => !f.startsWith("-") && !["-m", "--message"].includes(flags[i - 1]));
        // `save` takes a message; a path named to `push` saves that path alone.
        const saves = words.length === 0 || words[0] === "save" || (words[0] === "push" && words.length === 1);
        if (saves && !flags.includes("--staged")) {
            const all = flags.some(f => ["-u", "--include-untracked", "-a", "--all"].includes(f));
            walk.stashed = all ? "all" : (walk.stashed ?? "tracked");
        }
    }
    if (call.sub === "reset" && flags.every(f => f === "-q" || f === "HEAD"))
        walk.unstaged = true;
    if (call.sub === "init" || call.sub === "clone")
        walk.made = true;
}
/** `export GIT_INDEX_FILE=…` or a bare assignment sets it for what follows; `unset` takes it back. */
function followIndex(words, walk) {
    const first = words[0]?.value;
    if (first === "unset") {
        if (words.some(w => w.value === INDEX))
            walk.privateIndex = false;
    }
    else if (first === undefined || first === "export" || first.includes("=")) {
        if (words.some(w => w.value.startsWith(`${INDEX}=`)))
            walk.privateIndex = true;
    }
}
function directory(words, walk) {
    const name = words[0].value;
    if (name === "popd") {
        walk.dir = undefined;
        return;
    }
    walk.dir = cdDestination(words, walk.command, walk.vars, walk.dir);
}
function walkCommand(command, walk, depth) {
    const { plain, bodies } = stripHeredocs(command);
    const inner = { ...walk, command: plain };
    let shellFed = false;
    for (const seg of splitSegments(plain) ?? []) {
        const { args } = redirectsOf(seg, plain);
        const { words, env } = commandOf({ words: args, op: seg.op });
        const { at, fed } = programAt(words);
        const rest = words.slice(at);
        const name = rest.length > 0 ? basename(rest[0].value).replace(/\.exe$/i, "") : "";
        if (name === "cd" || name === "pushd" || name === "popd")
            directory(rest, inner);
        else if (name === "git") {
            const own = env.has(INDEX) || words.slice(0, at).some(w => w.value.startsWith(`${INDEX}=`));
            const call = gitCall(rest, fed, own, inner);
            if (call) {
                inner.calls.push(call);
                follow(call, inner);
            }
        }
        else if (SHELLS.has(name) && depth < 3) {
            const c = rest.findIndex(w => /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value));
            if (c < 0)
                shellFed = true;
            else if (rest[c + 1])
                walkCommand(rest[c + 1].value, { ...inner }, depth + 1);
        }
        else {
            // the segment as written: a bare assignment has no command words left
            followIndex(words.length === 0 ? args : words, inner);
            assign(seg, plain, inner.vars);
        }
    }
    if (shellFed && depth < 3)
        for (const body of bodies)
            walkCommand(body, { ...inner }, depth + 1);
}
/** Every git call of `command`, run from `cwd`, in the order the shell meets them. */
export function gitCalls(command, cwd, env) {
    const vars = new Map();
    const home = env.HOME ?? env.USERPROFILE;
    if (home)
        vars.set("HOME", home);
    const calls = [];
    const walk = {
        command,
        vars,
        calls,
        dir: cwd,
        stashed: undefined,
        unstaged: false,
        made: false,
        privateIndex: false,
    };
    walkCommand(command, walk, 0);
    return calls;
}
