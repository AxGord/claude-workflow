// The Claude Code process this server acts for. A server Claude Code starts is its child, so the owner is
// `process.ppid`. A server another host starts for a delegated worker (`wf-codex` gives Codex one) names the
// Claude Code process of the session it works on in `WF_OWNER_PID`: its calls then own what that process
// owns, and it runs none of the process-wide duties (dashboard, watchdog, startup reaper) that process's own
// server already runs.
import fs from "node:fs";
import path from "node:path";
import { isPidAlive, processStart } from "./process.js";
/** The env variable a delegate server reads its owner from. */
export const OWNER_PID_ENV = "WF_OWNER_PID";
/** `WF_OWNER_PID` as a pid, or undefined when unset or not a positive whole number. */
export function delegatedOwnerPid(env = process.env) {
    const raw = env[OWNER_PID_ENV]?.trim();
    if (!raw || !/^\d+$/.test(raw))
        return undefined;
    const pid = Number(raw);
    return pid > 1 ? pid : undefined;
}
/** The pid that owns the sessions this server starts and may step: the delegated owner, else the parent. */
export function ownerPid(env = process.env) {
    return delegatedOwnerPid(env) ?? process.ppid;
}
/** The current conversation recorded by SessionStart for this Claude Code process. */
export function ownerConversation(stateDir, pid) {
    try {
        return (fs.readFileSync(path.join(stateDir, `claude-session-${pid}`), "utf8").trim() || undefined);
    }
    catch {
        return undefined;
    }
}
let self;
/** This server process as a run record names it (its start time read once: it never changes). */
export function thisServer() {
    if (!self) {
        const start = processStart(process.pid);
        self = { pid: process.pid, ...(start !== undefined ? { start } : {}) };
    }
    return self;
}
/**
 * Whether `ref` names another server process that is still alive: two servers act for one owner (a
 * delegate's beside the owner's own), so a step one of them runs is never the other's to adopt.
 */
export function otherServerAlive(ref) {
    if (!ref || ref.pid === process.pid || !isPidAlive(ref.pid))
        return false;
    if (ref.start === undefined)
        return true;
    const now = processStart(ref.pid);
    return now === undefined || now === ref.start;
}
