// The manual replacement of a dispatcher agent that is dead or broken. The engine never decides it: a live
// dispatcher auto-compacts like any agent. Main spawns a fresh one from the session's `dispatcher_call` and links it;
// this file words the REBIND lines a prompt then shows that fresh dispatcher, so it can probe the live task drivers.

/** The session context key `link_agent` records the replaced dispatcher's id in when it links a different dispatcher. */
export const REPLACED_KEY = "dispatcher_replaced";

/** The session context key the fresh dispatcher records its rebind in: its own id. */
export const REBOUND_KEY = "dispatcher_rebound";

/** The lines a prompt shows the fresh dispatcher: the replacement probes each live task driver once. */
export function rebindLines(i: {
  readonly session: string;
  readonly old: string;
  readonly fresh: string;
  readonly drivers: ReadonlyArray<{ task: string; session: string; driver: string }>;
}): string[] {
  const { session: d, fresh } = i;
  return [
    `REBIND: you (${fresh}) replace dispatcher ${i.old}. For each REBIND-TASK line, SendMessage that driver EXACTLY \`DISPATCHER CHANGED: your dispatcher is now ${fresh}; nothing to do.\` (a liveness probe; drivers send reports to the current dispatcher link), then \`context_set({session_id: "${d}", key: "${REBOUND_KEY}", value: "${fresh}"})\`; none listed → only the context_set. When main's message said the run was restarted, send NO message: only the context_set (the restart's Continue already probed each driver).`,
    ...i.drivers.map(t => `REBIND-TASK: task=${t.task} session=${t.session} driver=${t.driver}`),
  ];
}
