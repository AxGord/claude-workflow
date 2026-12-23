// The session side of a `detach:` job: how its record and result sit in a session, apart from the
// process handling (`detached-jobs.ts`). Pure, so `Storage` can apply it on every write.
import { randomBytes } from "node:crypto";
import { detachExitKey, type DetachedJob, type SessionState } from "./types.js";

/** Whether the session still has a `detach:` job whose result is not written yet. */
export function hasLiveDetached(session: Pick<SessionState, "detached_jobs">): boolean {
  return Object.values(session.detached_jobs ?? {}).some(job => job.ended_at === undefined);
}

/**
 * A result is written by whoever sees the job end, while other writers hold older snapshots of the
 * session: `next` keeps every job `previous` knows better (a later launch, or an end `next` has not
 * seen), with the context values of that job.
 */
export function keepDetachedResults(
  previous: SessionState | null,
  next: SessionState,
): SessionState {
  let out = next;
  for (const [key, had] of Object.entries(previous?.detached_jobs ?? {})) {
    const has = out.detached_jobs?.[key];
    const stale =
      !has ||
      has.seq < had.seq ||
      (has.id === had.id && had.ended_at !== undefined && has.ended_at === undefined);
    if (!stale) continue;
    const context = { ...out.context };
    for (const k of [key, detachExitKey(key)])
      if (Object.hasOwn(previous!.context, k)) context[k] = previous!.context[k];
    out = { ...out, context, detached_jobs: { ...out.detached_jobs, [key]: had } };
  }
  return out;
}

/** `session` with `job` as the job of `key` and `value` / `exitCode` in the context under it. */
export function withDetachedJob(
  session: SessionState,
  key: string,
  job: DetachedJob,
  value: string,
  exitCode: number | "",
): SessionState {
  return {
    ...session,
    context: { ...session.context, [key]: value, [detachExitKey(key)]: exitCode },
    detached_jobs: { ...session.detached_jobs, [key]: job },
  };
}

/**
 * `session` with the result of an ended job written. An ended session is bumped to the newest, so the
 * retention of terminal sessions does not drop the value it was just given.
 */
export function withDetachedResult(
  session: SessionState,
  key: string,
  job: DetachedJob,
  value: string,
  exitCode: number,
  now: string = new Date().toISOString(),
): SessionState {
  const ended: DetachedJob = { ...job, run: undefined, ended_at: now, exit_code: exitCode };
  const written = withDetachedJob(session, key, ended, value, exitCode);
  return session.stack.length === 0 ? { ...written, updated_at: now } : written;
}

/**
 * The result of a command the engine did not start (`wf-codex judge --context`). While a `detach:`
 * job of the key is live only the context is written: the job's own end is the last word.
 */
export function withExternalResult(
  session: SessionState,
  key: string,
  value: string,
  exitCode: number,
): SessionState {
  const had = session.detached_jobs?.[key];
  if (had && had.ended_at === undefined)
    return {
      ...session,
      context: { ...session.context, [key]: value, [detachExitKey(key)]: exitCode },
    };
  const now = new Date().toISOString();
  const job = { id: randomBytes(6).toString("hex"), seq: (had?.seq ?? 0) + 1, started_at: now };
  return withDetachedResult(session, key, job, value, exitCode, now);
}
