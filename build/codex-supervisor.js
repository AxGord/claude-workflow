// A separate Node process owns Codex's descendants, including children that
// create a session, close their pipes and start with an empty environment.
import fs from "node:fs";
import os from "node:os";
import { Socket } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import koffi from "koffi";
import { darwinFamily } from "./codex-darwin-family.js";
import { Pool } from "./pool.js";
import { killProcessGroup } from "./process.js";
import { SUPERVISOR_ENV, SUPERVISOR_PARENT_ENV, SUPERVISOR_POOL_ENV, killPid, publishCodexLaunch, spawnCodexWorker, } from "./codex-processes.js";
function spawnDarwinSupervisor(lib) {
    const init = lib.func("int posix_spawnattr_init(void *attr)");
    const destroy = lib.func("int posix_spawnattr_destroy(void *attr)");
    const initActions = lib.func("int posix_spawn_file_actions_init(void *actions)");
    const destroyActions = lib.func("int posix_spawn_file_actions_destroy(void *actions)");
    const inherit = lib.func("int posix_spawn_file_actions_addinherit_np(void *actions, int fd)");
    const spawn = lib.func("int posix_spawn(void *pid, const char *path, void *actions, void *attr, const char **argv, const char **env)");
    const wait = lib.func("int waitpid(int pid, void *status, int options)");
    const disclaim = koffi
        .load("/usr/lib/system/libquarantine.dylib")
        .func("int responsibility_spawnattrs_setdisclaim(void *attr, int flag)");
    const attr = Buffer.alloc(8); // Darwin's posix_spawnattr_t is an opaque pointer.
    const pid = Buffer.alloc(4);
    if (init(attr) !== 0)
        throw new Error("cannot initialize Codex supervisor spawn attributes");
    try {
        // Start a new responsibility lineage for this attempt, without inheriting
        // the terminal or launcher as its responsible process.
        if (disclaim(attr, 1) !== 0)
            throw new Error("cannot set Codex supervisor spawn responsibility");
        const actions = Buffer.alloc(8);
        if (initActions(actions) !== 0)
            throw new Error("cannot initialize Codex supervisor descriptors");
        try {
            // Explicitly inherit stdio and the signal channel; fd 3 is an unused slot.
            for (const fd of [0, 1, 2, 4]) {
                if (inherit(actions, fd) !== 0)
                    throw new Error(`cannot inherit Codex supervisor fd ${fd}`);
            }
            const env = { ...process.env, [SUPERVISOR_PARENT_ENV]: `-${process.pid}` };
            const entries = Object.entries(env).map(([key, value]) => `${key}=${value}`);
            const error = spawn(pid, process.execPath, actions, attr, [...process.argv, null], [...entries, null]);
            if (error !== 0)
                throw new Error(`cannot spawn the Codex supervisor (errno ${error})`);
        }
        finally {
            destroyActions(actions);
        }
    }
    finally {
        destroy(attr);
    }
    return new Promise((resolve, reject) => {
        const status = Buffer.alloc(4);
        // Keep the measuring shell waiting for the real supervisor and retain its CPU usage.
        wait.async(pid.readInt32LE(), status, 0, (error, result) => {
            if (error || result < 0) {
                reject(error ?? new Error("cannot wait for the Codex supervisor"));
                return;
            }
            const raw = status.readInt32LE();
            const signal = raw & 0x7f;
            resolve(signal ? 128 + signal : (raw >> 8) & 0xff);
        });
    });
}
function linuxFamily(lib) {
    const prctl = lib.func("int prctl(int option, unsigned long a, unsigned long b, unsigned long c, unsigned long d)");
    const waitpid = lib.func("int waitpid(int pid, void *status, int options)");
    if (prctl(36, 1, 0, 0, 0) !== 0)
        throw new Error("cannot become a Codex child subreaper");
    return {
        sweep() {
            let pid;
            do {
                pid = waitpid(-1, null, 1); // WNOHANG. Node has already waited for the direct child.
            } while (pid > 0 || (pid < 0 && koffi.errno() === os.constants.errno.EINTR));
            if (pid < 0) {
                if (koffi.errno() === os.constants.errno.ECHILD)
                    return true;
                throw new Error("cannot wait for adopted Codex subprocesses");
            }
            const children = fs.readFileSync("/proc/thread-self/children", "utf8").trim();
            for (const child of children.split(/\s+/)) {
                const adopted = Number(child);
                if (adopted > 1)
                    killPid(adopted);
            }
            return false;
        },
    };
}
async function drain(family) {
    const deadline = Date.now() + 5000;
    while (!family.sweep()) {
        if (Date.now() >= deadline)
            throw new Error("Codex descendants remained alive on the host");
        await delay(25);
    }
}
async function supervise() {
    const parentSetting = Number(process.env[SUPERVISOR_PARENT_ENV]);
    const parent = Math.abs(parentSetting);
    const attempt = process.env[SUPERVISOR_ENV];
    if (!attempt || parent <= 1 || process.ppid !== parent)
        throw new Error("Codex supervisor lost its measuring shell before launch");
    if (process.platform !== "darwin" && process.platform !== "linux")
        throw new Error("Codex supervision requires macOS or Linux");
    const lib = koffi.load(null);
    if (process.platform === "darwin" && parentSetting > 0)
        return spawnDarwinSupervisor(lib);
    const setpgid = lib.func("int setpgid(int pid, int pgid)");
    // A group kill may end the measuring shell. Stay alive to reap the family.
    if (setpgid(0, 0) !== 0)
        throw new Error("cannot isolate the Codex supervisor");
    const family = process.platform === "darwin" ? darwinFamily() : linuxFamily(lib);
    const poolDir = process.env[SUPERVISOR_POOL_ENV];
    const pool = poolDir ? new Pool(poolDir) : undefined;
    // A crash or failed sweep leaves the lease pending, even for children without a marker.
    await pool?.setCodexCleanupPending(attempt, true);
    try {
        return await runWorker(parent);
    }
    finally {
        await drain(family);
        await pool?.setCodexCleanupPending(attempt, false);
    }
}
async function runWorker(parent) {
    const [command, ...args] = process.argv.slice(2);
    if (process.ppid !== parent)
        throw new Error("Codex supervisor lost its measuring shell");
    const control = new Socket({ fd: 4, readable: true, writable: false });
    const worker = spawnCodexWorker(command, args, process.env);
    const exited = new Promise((resolve, reject) => {
        worker.once("error", reject);
        worker.once("exit", (code, signal) => resolve(code ?? 128 + (signal ? os.constants.signals[signal] : 0)));
    });
    const signalWorker = (signal) => {
        if (worker.pid && worker.exitCode === null && worker.signalCode === null)
            killProcessGroup(worker.pid, signal);
    };
    const commands = createInterface({ input: control });
    commands.on("line", line => {
        if (line === "SIGINT" || line === "SIGTERM" || line === "SIGHUP" || line === "SIGKILL")
            signalWorker(line);
    });
    const stop = () => signalWorker("SIGKILL");
    commands.on("close", stop);
    commands.on("error", stop);
    const watch = setInterval(() => {
        if (process.ppid !== parent)
            stop();
    }, 50);
    try {
        if (worker.pid)
            publishCodexLaunch(process.env);
        return await exited;
    }
    finally {
        clearInterval(watch);
        commands.close();
        control.destroy();
        if (worker.pid && worker.exitCode === null && worker.signalCode === null)
            await exited;
    }
}
void supervise().then(code => {
    process.exitCode = code;
}, error => {
    process.stderr.write(`wf-codex supervisor: ${error.message}\n`);
    process.exitCode = error.code === "ENOENT" ? 127 : 1;
});
