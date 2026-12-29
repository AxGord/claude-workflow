// The processes of `detach:` exec states: start one, watch it, write its result into its session
// when it ends, kill it. A job is recorded on its session, so any server takes it over (`recover`),
// and a result is written once, under the session's lock, whoever sees the end first.
import { randomBytes } from "node:crypto";
import { EXIT_CODE_TIMEOUT } from "./action-outcome.js";
import { Executor } from "./executor.js";
import { withDetachedJob, withDetachedResult } from "./detached-result.js";
/** A detached command's deadline when its state sets no `timeout`. */
export const DEFAULT_DETACHED_TIMEOUT = 60 * 60 * 1000;
export const EXIT_CODE_KILLED = 130;
/** What a command that could not be started leaves under `<key>_exit`. */
const EXIT_CODE_NOT_STARTED = 127;
const POLL_MS = 200;
export class DetachedJobs {
    _storage;
    _executor;
    _watched = new Map();
    constructor(_storage, _executor) {
        this._storage = _storage;
        this._executor = _executor;
    }
    /**
     * Start the job of a `detach:` state and record it, its result key cleared. A live job of the
     * same key is replaced and killed. The answer is the exit-0 result the state routes on; a session
     * that ended or is being aborted meanwhile gets no job.
     */
    async launch(sessionId, state, vars, ctx, aborting) {
        const spec = state.detach;
        const key = spec.result_key;
        const routed = {
            type: "exec",
            success: true,
            exit_code: 0,
            stdout: "",
            stderr: "",
        };
        const started = this._executor.spawnDetached(state, vars, ctx);
        const run = "pgid" in started ? started : undefined;
        const job = {
            id: randomBytes(6).toString("hex"),
            started_at: new Date().toISOString(),
            run,
            timeout: state.timeout ?? DEFAULT_DETACHED_TIMEOUT,
            max_output: state.max_output,
            stdout: spec.stdout ?? "line",
        };
        let replaced;
        let recorded;
        await this._storage.update(sessionId, cur => {
            replaced = undefined;
            recorded = undefined;
            if (!cur || cur.stack.length === 0 || aborting())
                return null;
            const had = cur.detached_jobs?.[key];
            if (had?.ended_at === undefined)
                replaced = had;
            recorded = { ...job, seq: (had?.seq ?? 0) + 1 };
            // a command that never started has ended already: the state still routes on
            return run
                ? withDetachedJob(cur, key, recorded, "", "")
                : withDetachedResult(cur, key, recorded, "", EXIT_CODE_NOT_STARTED);
        });
        if (replaced)
            this._end(replaced);
        if (run && !recorded) {
            Executor.endRun(run, EXIT_CODE_KILLED);
            Executor.discardRun(run);
        }
        else if (run) {
            this._watch(sessionId, key, recorded);
        }
        else if ("error" in started) {
            console.error(`Detached exec of session ${sessionId} not started: ${started.error}`);
        }
        return routed;
    }
    /** Kill the live jobs of a session (abort): each ends with exit 130. `settle` writes the results. */
    kill(session) {
        for (const job of Object.values(session.detached_jobs ?? {}))
            if (job.ended_at === undefined && job.run)
                Executor.endRun(job.run, EXIT_CODE_KILLED);
    }
    /** Write the result of every job of `sessions` that ended, and watch the ones still running. */
    async recover(sessions) {
        for (const session of sessions)
            for (const [key, job] of Object.entries(session.detached_jobs ?? {}))
                if (job.ended_at === undefined && job.run)
                    if (!(await this._check(session.session_id, key, job)))
                        this._watch(session.session_id, key, job);
    }
    /** `recover` of one session, read now. */
    async settle(sessionId) {
        const session = this._storage.read(sessionId);
        if (session)
            await this.recover([session]);
    }
    /** Stop watching (a server's exit): the jobs run on and another `recover` takes them over. */
    close() {
        for (const timer of this._watched.values())
            clearInterval(timer);
        this._watched.clear();
    }
    _watch(sessionId, key, job) {
        if (this._watched.has(job.id))
            return;
        let busy = false;
        const timer = setInterval(() => {
            if (busy)
                return;
            busy = true;
            void this._check(sessionId, key, job)
                .then(done => {
                if (done)
                    this._unwatch(job.id);
            })
                // a contended or unreadable session file: the next tick tries again
                .catch(err => console.error(`Detached result of session ${sessionId} not written:`, err))
                .finally(() => {
                busy = false;
            });
        }, POLL_MS);
        timer.unref();
        this._watched.set(job.id, timer);
    }
    _unwatch(id) {
        clearInterval(this._watched.get(id));
        this._watched.delete(id);
    }
    _end(job) {
        this._unwatch(job.id);
        if (!job.run)
            return;
        Executor.endRun(job.run, EXIT_CODE_KILLED);
        Executor.discardRun(job.run);
    }
    /** One look at a live job: kill it past its deadline, write its result once it ended. False: still running. */
    async _check(sessionId, key, job) {
        const run = job.run;
        if (Executor.fate(run) === "running") {
            const deadline = Date.parse(job.started_at) + (job.timeout ?? DEFAULT_DETACHED_TIMEOUT);
            if (Date.now() < deadline)
                return false;
            Executor.endRun(run, EXIT_CODE_TIMEOUT);
        }
        // read inside the lock: the run's files are removed only after the job is marked ended
        await this._storage.update(sessionId, cur => {
            const now = cur?.detached_jobs?.[key];
            if (!cur || now?.id !== job.id || now.ended_at !== undefined)
                return null;
            const { value, exitCode } = Executor.runOutcome(run, job.stdout ?? "line", job.max_output);
            return withDetachedResult(cur, key, now, value, exitCode);
        });
        Executor.discardRun(run);
        return true;
    }
}
