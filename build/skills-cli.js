#!/usr/bin/env node
// wf-skills: the bundled skills, which the plugin serves itself (hidden from the skill list, loaded by name), and
// the copies an earlier release made in ~/.claude/skills (src/skills.ts).
//   wf-skills list [--json]         every bundled skill and what loads for its name: the plugin's (served), an unedited
//                                   copy an earlier release made (copy), or your own copy (override);
//                                   your learned-* skills under their own heading
//   wf-skills diff <name>           your copy against the version this release ships (diff -ru, both in the live form)
//   wf-skills split <name>          move the text you ADDED to your copy of a bundled skill into learned-<name> and remove the
//                                   copy (saved first), so the shipped version loads again; refuses unless the diff is pure additions
//   wf-skills update <name>…        remove your copy so the shipped version loads; an edited copy is saved to
//                                   <state dir>/skill-backups first
//   wf-skills migrate [--quiet] [--dry-run]
//                                   what the SessionStart hook runs while an earlier release's manifest exists: remove the
//                                   unedited copies it records (never in a skills dir that is or lies under a symlink),
//                                   keep the edited ones; --quiet prints only the one-time note, --dry-run changes nothing
//   wf-skills remove [--state] [--dry-run]
//                                   remove every UNEDITED engine copy, the manifest and the staging directories an interrupted
//                                   copy left (.wf-*); an edited copy and a skill the
//                                   engine never shipped stay. --state also removes the engine's state and pool
//                                   directories (sessions, ledger, skill backups, pool log), named first
// Exit: 0 done · 2 usage or error.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MANIFEST_FILE, engineVersion, learnedSkills, migrateSkills, migrationNote, planRemove, planSkills, readManifest, removeSkills, shippedLiveCopy, shippedSkills, skillsDir, splitSkill, updateSkill, } from "./skills.js";
import { resolvePoolDir } from "./pool.js";
import { stateDir, workflowDirs } from "./workflow-dirs.js";
const USAGE = "usage: wf-skills list [--json] | diff <name> | split <name> | update <name>… | migrate [--quiet] [--dry-run] | remove [--state] [--dry-run]";
class UsageError extends Error {
}
function context() {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    return { root, skillsDir: skillsDir(), stateDir: stateDir(), version: engineVersion(root) };
}
const out = (line) => console.log(line);
const LABEL = {
    served: "served by the plugin",
    copy: "an unedited copy an earlier release made: it loads instead of the plugin's (wf-skills update <name> removes it)",
    override: "your copy: it loads instead of the plugin's (kept as it is)",
};
function list(ctx, json) {
    const rows = planSkills(ctx, readManifest(ctx.stateDir));
    if (json) {
        out(JSON.stringify(rows.map(({ name, shipped, pack, installed, state }) => ({
            name,
            shipped,
            pack,
            installed,
            state,
        })), null, 2));
        return;
    }
    const width = Math.max(...rows.map(r => r.name.length));
    for (const r of rows) {
        const label = r.shipped ? LABEL[r.state] : "no longer shipped: your copy, kept";
        out(`${r.name.padEnd(width)}  ${r.pack ? "stack  " : "default"}  ${label}`);
    }
    const count = (s) => rows.filter(r => r.state === s).length;
    out(`${rows.filter(r => r.shipped).length} bundled skill(s): ${count("served")} served by the plugin, ${count("copy")} shadowed by an unedited copy, ${count("override")} by your own copy in ${ctx.skillsDir}`);
    const learned = learnedSkills(ctx);
    if (learned.length > 0) {
        out("learned (yours: never shipped, updated or removed):");
        for (const name of learned)
            out(`  ${name}`);
    }
    if (readManifest(ctx.stateDir)) {
        out(`manifest of an earlier release: ${path.join(ctx.stateDir, MANIFEST_FILE)} (the next session start migrates the copies it records)`);
    }
}
function diff(ctx, name) {
    if (!shippedSkills(ctx.root).has(name))
        throw new UsageError(`no bundled skill named ${name}`);
    const mine = path.join(ctx.skillsDir, name);
    if (!fs.existsSync(mine)) {
        out(`${name} has no copy in ${ctx.skillsDir}: the plugin's version loads`);
        return;
    }
    const shipped = shippedLiveCopy(ctx, name);
    try {
        const r = spawnSync("diff", ["-ru", "-x", ".DS_Store", mine, shipped], {
            encoding: "utf8",
        });
        out(r.stdout.length > 0 ? r.stdout.trimEnd() : `${name}: your copy equals the shipped version`);
    }
    finally {
        fs.rmSync(path.dirname(shipped), { recursive: true, force: true });
    }
}
function remove(ctx, flags) {
    const dry = flags.has("--dry-run");
    const poolDir = resolvePoolDir();
    const stateDirs = flags.has("--state") ? [ctx.stateDir, poolDir] : [];
    // the engine creates the global workflow directory at its first start; it goes only while still empty
    const workflows = workflowDirs().global;
    const emptyWorkflows = flags.has("--state") && fs.existsSync(workflows) && fs.readdirSync(workflows).length === 0;
    for (const dir of emptyWorkflows ? [...stateDirs, workflows] : stateDirs) {
        if (path.parse(dir).root === dir || dir === os.homedir()) {
            throw new UsageError(`refusing to remove ${dir}`);
        }
    }
    const manifest = path.join(ctx.stateDir, MANIFEST_FILE);
    const hadManifest = fs.existsSync(manifest);
    const plan = dry ? planRemove(ctx) : removeSkills(ctx);
    const pre = dry ? "would remove" : "removed";
    for (const name of plan.remove)
        out(`${pre} ${path.join(ctx.skillsDir, name)}`);
    for (const name of plan.keep)
        out(`kept (edited) ${path.join(ctx.skillsDir, name)}`);
    for (const name of plan.scratch)
        out(`${pre} ${path.join(ctx.skillsDir, name)} (interrupted copy)`);
    if (hadManifest)
        out(`${pre} ${manifest}`);
    if (stateDirs.length === 0) {
        out(`left in place: ${ctx.stateDir} and ${poolDir} (the ledger and the pool log are yours; --state removes them)`);
    }
    for (const dir of stateDirs) {
        if (!fs.existsSync(dir))
            continue;
        out(`${pre} ${dir} (sessions, ledger, skill backups, pool log; end every Claude Code session first)`);
        if (!dry)
            fs.rmSync(dir, { recursive: true, force: true });
    }
    if (emptyWorkflows) {
        out(`${pre} ${workflows} (empty)`);
        if (!dry)
            fs.rmdirSync(workflows);
    }
}
function migrate(ctx, quiet, dry) {
    const r = migrateSkills(ctx, dry);
    const cmd = path.join(ctx.root, "scripts", "wf-skills");
    if (quiet) {
        const note = migrationNote(r, ctx.skillsDir, cmd);
        if (note)
            out(note);
        return;
    }
    if (r === null) {
        out(`no manifest of an earlier release in ${ctx.stateDir}: nothing to migrate`);
        return;
    }
    const pre = r.done ? "removed" : "would remove";
    if (r.refused !== null)
        out(`refused: ${r.refused}; nothing is deleted there`);
    for (const name of r.remove)
        out(`${pre} ${path.join(ctx.skillsDir, name)} (unedited copy)`);
    for (const name of r.keep)
        out(`kept ${path.join(ctx.skillsDir, name)} (edited: loads instead of the plugin's)`);
    if (r.done)
        out(`removed ${path.join(ctx.stateDir, MANIFEST_FILE)}`);
}
function main(argv) {
    const [cmd, ...rest] = argv;
    const flags = new Set(rest.filter(a => a.startsWith("--")));
    const names = rest.filter(a => !a.startsWith("--"));
    const ctx = context();
    const only = (allowed, n) => {
        const bad = [...flags].find(f => !allowed.includes(f));
        if (bad)
            throw new UsageError(`unknown flag ${bad}`);
        if (n === "some" ? names.length === 0 : names.length !== n)
            throw new UsageError(USAGE);
    };
    switch (cmd) {
        case "list":
            only(["--json"], 0);
            return list(ctx, flags.has("--json"));
        case "add":
            // An earlier release installed a stack skill this way; an older copy of a skill's text may still say so.
            out("nothing to install: the plugin serves every bundled skill, the stack pack included; load one by name (Skill tool)");
            return;
        case "diff":
            only([], 1);
            return diff(ctx, names[0]);
        case "split": {
            only([], 1);
            const r = splitSkill(ctx, names[0]);
            out(`moved ${r.sections} added block(s)${r.files.length > 0 ? ` and ${r.files.length} added file(s)` : ""} of ${names[0]} to ${r.learned}; your copy of ${names[0]} is removed, the shipped version loads`);
            if (r.backup)
                out(`your edited copy was saved to ${r.backup}`);
            return;
        }
        case "update":
            only([], "some");
            for (const name of names) {
                const backup = updateSkill(ctx, name);
                out(`${name}: the shipped version loads${backup ? ` (your edited copy saved to ${backup})` : ""}`);
            }
            return;
        case "migrate":
            only(["--quiet", "--dry-run"], 0);
            return migrate(ctx, flags.has("--quiet"), flags.has("--dry-run"));
        case "remove":
            only(["--state", "--dry-run"], 0);
            return remove(ctx, flags);
        default:
            throw new UsageError(USAGE);
    }
}
try {
    main(process.argv.slice(2));
}
catch (err) {
    console.error(`wf-skills: ${err.message}`);
    process.exitCode = 2;
}
