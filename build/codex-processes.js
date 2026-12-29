import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { readWindowsAttempt } from "./host-tools.js";
export const SUPERVISOR_ENV = "WF_CODEX_SUPERVISOR";
export const SUPERVISOR_PARENT_ENV = "WF_CODEX_SUPERVISOR_PARENT";
export const SUPERVISOR_POOL_ENV = "WF_CODEX_SUPERVISOR_POOL";
export function spawnCodexWorker(command, args, env) {
    const workerEnv = { ...env, WF_CODEX_ATTEMPT: env[SUPERVISOR_ENV] };
    delete workerEnv[SUPERVISOR_ENV];
    delete workerEnv[SUPERVISOR_PARENT_ENV];
    delete workerEnv[SUPERVISOR_POOL_ENV];
    delete workerEnv.WF_CODEX_LAUNCH_RESULT;
    return spawn(command, args, { env: workerEnv, stdio: "inherit", detached: true });
}
export function publishCodexLaunch(env) {
    const result = env.WF_CODEX_LAUNCH_RESULT;
    if (result)
        fs.renameSync(`${result}.${env[SUPERVISOR_ENV]}.tmp`, result);
}
/** One host sweep. A subsequent empty scan confirms delivery before the account can run again. */
export function killAttemptMembers(id, platform = process.platform, scanWindows = readWindowsAttempt) {
    if (!/^[a-f0-9-]{36}$/.test(id))
        throw new Error("invalid Codex attempt id");
    let supervising = false;
    const survivors = [];
    if (platform === "win32") {
        // Windows has no `ps`: the environments are read from each process's own memory.
        for (const m of scanWindows(id)) {
            if (m.supervisor)
                supervising = true;
            if (m.attempt && m.pid > 4 && m.pid !== process.pid)
                survivors.push(m.pid);
        }
    }
    else {
        const marker = new RegExp(`(?:^|\\s)WF_CODEX_ATTEMPT=${id}(?:\\s|$)`);
        const supervisor = new RegExp(`(?:^|\\s)${SUPERVISOR_ENV}=${id}(?:\\s|$)`);
        const args = process.platform === "darwin"
            ? ["-xEww", "-o", "pid=,stat=,command="]
            : ["xeww", "-o", "pid=,stat=,args="];
        let table;
        try {
            // ps sees exec-time environments even when a worker's sandbox denied its own process probes.
            // Only the marker is used. Process arguments and environment values never enter the run log.
            table = execFileSync("ps", args, {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
                maxBuffer: 32 << 20,
                timeout: 2000,
            });
        }
        catch (err) {
            const { code, status } = err;
            throw new Error(`cannot inspect subprocesses on the host (ps ${code ?? status})`);
        }
        for (const row of table.split("\n")) {
            const fields = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(row);
            if (!fields || fields[2].startsWith("Z"))
                continue;
            if (supervisor.test(fields[3]))
                supervising = true;
            if (!marker.test(fields[3]))
                continue;
            const pid = Number(fields[1]);
            if (pid > 1 && pid !== process.pid)
                survivors.push(pid);
        }
    }
    for (const pid of survivors) {
        try {
            // Signal the identified process. A separate group can contain processes without the marker.
            process.kill(pid, "SIGKILL");
        }
        catch (err) {
            if (err.code !== "ESRCH")
                throw err;
        }
    }
    return !supervising && survivors.length === 0;
}
export async function reapAttempt(id) {
    const deadline = Date.now() + 5000;
    while (!killAttemptMembers(id)) {
        if (Date.now() >= deadline)
            throw new Error("Codex subprocesses still alive after cleanup");
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}
export function killPid(pid) {
    try {
        process.kill(pid, "SIGKILL");
    }
    catch (error) {
        if (error.code !== "ESRCH")
            throw error;
    }
}
