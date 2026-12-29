#!/usr/bin/env node
// wf-validate: does a project's workflow files still load? A check for a pre-commit or gate step of a
// project that tracks `.claude/workflows`, outside any session: it builds the SAME Loader the server
// builds and reports its YAML validation. --project also checks the named project's settings.
// The conversion mode rewrites workflow tables and replaces settings JSON with YAML.
// --routes checks failure paths for reads of success-only context. Only the explicit --exec-state
// fixture mode executes a command. It runs one foreground exec outside a session.
//   wf-validate [--routes [--allow-route <id>]...] [--project <dir>] [<file.yaml | dir>...]
// One line per file: `ok <name>`, or `fail <file>: <the loader's reason>`; `warn <name>: ...` lines for
// what the server only warns about at start (a sub_workflow or skill that is not there, a station
// without a prompt) never change the exit status. A directory that does not exist is a note, not a failure.
// Exit: 0 every file loads (or nothing to check) · 1 a file does not load · 2 usage.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ExecFixtureSchema, runExecState } from "./exec-harness.js";
import { Loader } from "./loader.js";
import { convertModelTable, convertProjectSettings } from "./model-table-convert.js";
import { isProjectSettingsFile, legacySettingsTarget } from "./model-table-source.js";
import { POOL_GATE_FILE } from "./pool-gate.js";
import { assertNoProjectModelStages, projectDefaultPriority, projectModelTable, } from "./project-settings.js";
import { stationWarnings } from "./stations.js";
import { projectOfWorkflowsDir, TrustStore } from "./trust.js";
import { workflowDirs } from "./workflow-dirs.js";
import { execRouteFindings } from "./workflow-routes.js";
export const VALIDATE_USAGE = "usage: wf-validate [--routes [--allow-route <id>]...] [--project <dir>] [<file.yaml | dir>...]\n" +
    "         Default: .claude/workflows. --routes checks reads of context_set keys on exec failure paths.\n" +
    "       wf-validate --exec-state <file.yaml> <state> --fixture <file.json>\n" +
    "         Runs one foreground exec fixture and prints its result, route and context writes as JSON.\n" +
    "         Set env.WF_PLUGIN_ROOT in the fixture to use a replacement plugin root.\n" +
    "       wf-validate --convert-model-table <file>...\n" +
    "         Converts workflows in place and replaces project settings JSON with YAML.";
const YAML_FILE = /\.ya?ml$/;
function real(p) {
    try {
        return fs.realpathSync(p);
    }
    catch {
        return p;
    }
}
/** `build()` with the loader's own stderr chatter held back: its reasons are reported as lines, once. */
function quiet(build) {
    const original = console.error;
    console.error = () => undefined;
    try {
        return build();
    }
    finally {
        console.error = original;
    }
}
/** Resolve the same tiers as the server, with describe-only trust and temporary directory creation. */
function withValidationLoader(dir, env, cwd, use) {
    const dirs = workflowDirs(env, cwd);
    const isBundled = real(dir) === real(dirs.bundled);
    const isGlobal = !isBundled && real(dir) === real(dirs.global);
    // A shared file can extend a workflow in the server's project tier. --project selects
    // settings for the second check; the YAML still resolves against the same catalogue.
    const serverProject = dirs.project && fs.statSync(dirs.project, { throwIfNoEntry: false })?.isDirectory()
        ? dirs.project
        : null;
    const projectDir = isBundled || isGlobal ? serverProject : dir;
    const hasSettings = !isBundled && !isGlobal && projectOfWorkflowsDir(dir) !== dir;
    let scratch;
    try {
        let global = isGlobal ? dir : dirs.global;
        // The loader creates a missing global directory. Validation keeps that write in scratch space.
        if (!fs.existsSync(global) || (isBundled && real(global) === real(dir))) {
            scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wf-validate-"));
            global = scratch;
        }
        const loader = quiet(() => new Loader(isBundled ? dir : dirs.bundled, global, projectDir, TrustStore.describeOnly()));
        return use(loader, hasSettings);
    }
    finally {
        if (scratch)
            fs.rmSync(scratch, { recursive: true, force: true });
    }
}
function loadedFile(loader, file, reason) {
    if (reason !== undefined)
        throw new Error(reason);
    const wf = loader.getFile(file);
    if (!wf)
        throw new Error("not loaded (another file of this directory declares the same name and replaced it)");
    return wf;
}
/** The loader's verdict on the yaml files of `dir` (only `only`, when given), one line each. */
function validateDir(dir, only, env, cwd, projectCwd, routes) {
    return withValidationLoader(dir, env, cwd, (loader, hasSettings) => {
        const broken = new Map(loader.broken().map(b => [b.file, b.reason]));
        const lines = [];
        const checked = new Map();
        let ok = true;
        const files = fs
            .readdirSync(dir)
            .filter(f => YAML_FILE.test(f) && f !== POOL_GATE_FILE && !(hasSettings && isProjectSettingsFile(f)))
            .map(f => path.join(dir, f))
            .filter(f => only === undefined || f === only)
            .sort();
        for (const file of files) {
            try {
                const wf = loadedFile(loader, file, broken.get(file));
                if (projectCwd !== undefined) {
                    if (wf.model_table)
                        projectModelTable(projectCwd, wf.name, wf.model_table, wf);
                    else
                        assertNoProjectModelStages(projectCwd, wf.name);
                }
                checked.set(wf.name, wf);
                const findings = routes
                    ? execRouteFindings(wf).filter(({ id }) => {
                        if (!routes.allow.has(id))
                            return true;
                        routes.used.add(id);
                        return false;
                    })
                    : [];
                if (findings.length) {
                    ok = false;
                    for (const { message } of findings)
                        lines.push(`fail ${file}: ${message}`);
                }
                else
                    lines.push(`ok ${wf.name}`);
            }
            catch (err) {
                ok = false;
                lines.push(`fail ${file}: ${err.message}`);
            }
        }
        if (files.length === 0)
            lines.push(`note: no workflow files in ${dir}`);
        for (const [name, def] of checked)
            for (const w of stationWarnings(def))
                lines.push(`warn ${name}: ${w}`);
        for (const w of [
            ...loader.validateReferences(checked),
            ...loader.validateSkillReferences(checked),
        ])
            lines.push(`warn ${w}`);
        return { lines, ok };
    });
}
/** Publish the complete YAML before removing JSON. A retry can finish an interrupted conversion. */
function convertSettingsFile(source, target) {
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    const destination = () => fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat && destination()?.isFile())
        return `unchanged ${target}`;
    if (!stat?.isFile() &&
        !(stat?.isSymbolicLink() && fs.statSync(source, { throwIfNoEntry: false })?.isFile()))
        throw new Error("expected a regular settings JSON file");
    let text;
    try {
        text = convertProjectSettings(fs.readFileSync(source, "utf8"));
    }
    catch (err) {
        if (err.code === "ENOENT" && destination()?.isFile())
            return `unchanged ${target}`;
        throw err;
    }
    if (text === undefined)
        return undefined;
    if (!stat.isFile())
        throw new Error("expected a regular settings JSON file");
    const scratch = fs.mkdtempSync(path.join(path.dirname(target), ".wf-settings-"));
    try {
        const output = path.join(scratch, "settings.yaml");
        fs.writeFileSync(output, text, { mode: stat.mode & 0o777 });
        try {
            fs.linkSync(output, target);
        }
        catch (err) {
            if (err.code !== "EEXIST")
                throw err;
            if (!destination()?.isFile() || fs.readFileSync(target, "utf8") !== text)
                throw new Error(`destination already exists: ${target}`);
        }
        try {
            fs.unlinkSync(source);
        }
        catch (err) {
            if (err.code !== "ENOENT")
                throw err;
        }
    }
    finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
    return `converted ${source} -> ${target}`;
}
function convertFile(file, globalDir) {
    const dir = path.dirname(file);
    if (projectOfWorkflowsDir(dir) !== dir && real(dir) !== globalDir) {
        const name = path.basename(file);
        const renamed = legacySettingsTarget(name);
        if (renamed !== undefined) {
            const result = convertSettingsFile(file, path.join(dir, renamed));
            if (result !== undefined)
                return result;
        }
        else if (isProjectSettingsFile(name)) {
            if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile())
                throw new Error("expected an existing settings YAML file");
            return `unchanged ${file}`;
        }
    }
    const json = file.endsWith(".json");
    if (!json && !YAML_FILE.test(file))
        throw new Error("expected a .yaml, .yml or .json file");
    const { text, changed } = convertModelTable(fs.readFileSync(file, "utf8"), json);
    if (changed)
        fs.writeFileSync(file, text);
    return `${changed ? "converted" : "unchanged"} ${file}`;
}
function convertFiles(files, env, cwd) {
    if (!files.length || files.some(file => file.startsWith("-")))
        return { lines: [VALIDATE_USAGE], code: 2 };
    const lines = [];
    const globalDir = real(workflowDirs(env, cwd).global);
    let ok = true;
    for (const file of files) {
        const target = path.resolve(cwd, file);
        try {
            lines.push(convertFile(target, globalDir));
        }
        catch (err) {
            ok = false;
            lines.push(`fail ${target}: ${err.message}`);
        }
    }
    return { lines, code: ok ? 0 : 1 };
}
/** What `wf-validate <args>` prints and exits with, run from `cwd`. */
export function runValidate(args, env = process.env, cwd = process.cwd()) {
    if (args.includes("-h") || args.includes("--help"))
        return { lines: [VALIDATE_USAGE], code: 0 };
    if (args[0] === "--convert-model-table")
        return convertFiles(args.slice(1), env, cwd);
    let parsed;
    try {
        parsed = parseArgs({
            args: [...args],
            options: {
                project: { type: "string" },
                routes: { type: "boolean" },
                "allow-route": { type: "string", multiple: true },
            },
            allowPositionals: true,
        });
    }
    catch (err) {
        return { lines: [err.message, VALIDATE_USAGE], code: 2 };
    }
    const allowed = parsed.values["allow-route"] ?? [];
    if (allowed.length && !parsed.values.routes)
        return { lines: ["--allow-route requires --routes", VALIDATE_USAGE], code: 2 };
    const routes = parsed.values.routes
        ? { allow: new Set(allowed), used: new Set() }
        : undefined;
    const projectCwd = parsed.values.project === undefined ? undefined : path.resolve(cwd, parsed.values.project);
    if (projectCwd && !fs.statSync(projectCwd, { throwIfNoEntry: false })?.isDirectory())
        return { lines: [`fail ${projectCwd}: expected a project directory`], code: 1 };
    if (projectCwd !== undefined) {
        try {
            projectDefaultPriority(projectCwd);
        }
        catch (err) {
            return { lines: [`fail ${err.message}`], code: 1 };
        }
    }
    const targets = parsed.positionals.length
        ? parsed.positionals
        : [path.join(".claude", "workflows")];
    const lines = [];
    let ok = true;
    for (const arg of targets) {
        const target = path.resolve(cwd, arg);
        const stat = fs.statSync(target, { throwIfNoEntry: false });
        if (stat === undefined) {
            if (YAML_FILE.test(target)) {
                ok = false;
                lines.push(`fail ${target}: no such file`);
            }
            else
                lines.push(`note: ${target} does not exist, nothing to validate`);
            continue;
        }
        if (!stat.isDirectory() && !YAML_FILE.test(target)) {
            ok = false;
            lines.push(`fail ${target}: not a workflow file (.yaml or .yml) or a directory`);
            continue;
        }
        try {
            const r = stat.isDirectory()
                ? validateDir(target, undefined, env, cwd, projectCwd, routes)
                : validateDir(path.dirname(target), target, env, cwd, projectCwd, routes);
            lines.push(...r.lines);
            ok &&= r.ok;
        }
        catch (err) {
            ok = false;
            lines.push(`fail ${target}: ${err.message}`);
        }
    }
    for (const id of routes?.allow ?? []) {
        if (routes?.used.has(id))
            continue;
        ok = false;
        lines.push(`fail --allow-route ${id}: no matching finding`);
    }
    return { lines, code: ok ? 0 : 1 };
}
/** Explicit execution entry point. A command's nonzero exit is fixture data in the JSON reply. */
export async function runValidateExec(args, env = process.env, cwd = process.cwd()) {
    let parsed;
    try {
        parsed = parseArgs({
            args: [...args],
            options: { fixture: { type: "string" } },
            allowPositionals: true,
        });
    }
    catch (err) {
        return { lines: [err.message, VALIDATE_USAGE], code: 2 };
    }
    const [fileArg, stateName] = parsed.positionals;
    if (parsed.positionals.length !== 2 || !parsed.values.fixture || !YAML_FILE.test(fileArg))
        return { lines: [VALIDATE_USAGE], code: 2 };
    const file = path.resolve(cwd, fileArg);
    const fixtureFile = path.resolve(cwd, parsed.values.fixture);
    try {
        if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile())
            throw new Error("expected an existing workflow YAML file");
        const wf = withValidationLoader(path.dirname(file), env, cwd, loader => loadedFile(loader, file, loader.broken().find(b => b.file === file)?.reason));
        if (!Object.hasOwn(wf.states, stateName))
            throw new Error(`unknown state "${stateName}"`);
        const fixture = ExecFixtureSchema.parse(JSON.parse(fs.readFileSync(fixtureFile, "utf8")));
        const base = path.dirname(fixtureFile);
        const outcome = await runExecState(wf.states[stateName], {
            ...fixture,
            cwd: path.resolve(base, fixture.cwd ?? "."),
            bin: fixture.bin === undefined ? undefined : path.resolve(base, fixture.bin),
            vars: { root_workflow: wf.name, ...fixture.vars },
        });
        return { lines: [JSON.stringify(outcome)], code: 0 };
    }
    catch (err) {
        return { lines: [`fail ${file}#${stateName}: ${err.message}`], code: 1 };
    }
}
if (process.argv[1] !== undefined &&
    fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    const exec = args[0] === "--exec-state" && !args.includes("--help") && !args.includes("-h");
    const r = exec ? await runValidateExec(args.slice(1)) : runValidate(args);
    (r.code === 2 || (exec && r.code !== 0) ? process.stderr : process.stdout).write(`${r.lines.join("\n")}\n`);
    process.exitCode = r.code;
}
