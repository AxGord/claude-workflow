import koffi from "koffi";
import { killPid } from "./codex-processes.js";
export function darwinFamily() {
    const lib = koffi.load("/usr/lib/libproc.dylib");
    const list = lib.func("int proc_listallpids(void *buffer, int size)");
    const info = lib.func("int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int size)");
    const responsibility = koffi
        .load("/usr/lib/system/libquarantine.dylib")
        .func("uint64_t responsibility_get_uniqueid_responsible_for_pid(int pid)");
    // Keep the responsible process alive until cleanup finishes. Descendants
    // retain its identity across exec, setsid and the death of any other ancestor.
    const owner = responsibility(process.pid);
    const buffer = Buffer.alloc(56);
    const identity = (pid) => info(pid, 17, 0, buffer, buffer.length) === buffer.length
        ? buffer.readBigUInt64LE(16)
        : undefined;
    if (BigInt(owner) !== identity(process.pid))
        throw new Error("cannot establish responsibility for Codex subprocesses");
    const snapshot = () => {
        let count = list(null, 0);
        while (count > 0) {
            const pids = new Int32Array(count + 64);
            count = list(pids, pids.byteLength);
            if (count > 0 && count < pids.length)
                return pids.subarray(0, count);
        }
        throw new Error("cannot enumerate host processes");
    };
    let previousEmpty = false;
    return {
        sweep() {
            const pids = snapshot();
            let empty = true;
            for (const pid of pids) {
                if (pid <= 1 || pid === process.pid || responsibility(pid) !== owner)
                    continue;
                empty = false;
                // Recheck the process identity and responsibility before signaling it.
                const uid = identity(pid);
                if (uid !== undefined && responsibility(pid) === owner && identity(pid) === uid)
                    killPid(pid);
            }
            const confirming = previousEmpty && empty;
            if (confirming) {
                // A helper can fork and exit during either sweep. A new PID at the
                // end of the confirming sweep may be a descendant we never checked.
                const scanned = new Set(pids);
                empty = !snapshot().some(pid => !scanned.has(pid));
            }
            previousEmpty = empty;
            return confirming && empty;
        },
    };
}
