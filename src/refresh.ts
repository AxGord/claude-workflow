// The manual replacement of a dispatcher agent that is dead or broken. The engine never decides it: a live
// dispatcher auto-compacts like any agent. Main spawns a fresh one from the session's `dispatcher_call` and links it;
// this file words the REBIND lines a prompt then shows that fresh dispatcher, so each live task driver learns it.

/** The session context key `link_agent` records the replaced dispatcher's id in when it links a different dispatcher. */
export const REPLACED_KEY = "dispatcher_replaced";

/** The session context key the fresh dispatcher records its rebind in: its own id. */
export const REBOUND_KEY = "dispatcher_rebound";

/** The lines a prompt shows the fresh dispatcher: each live task driver is told its dispatcher once. */
export function rebindLines(i: {
  readonly session: string;
  readonly old: string;
  readonly fresh: string;
  readonly drivers: ReadonlyArray<{ task: string; session: string; driver: string }>;
}): string[] {
  const { session: d, fresh } = i;
  return [
    `REBIND: you (${fresh}) replace dispatcher ${i.old}. For each REBIND-TASK line, SendMessage that driver EXACTLY \`DISPATCHER CHANGED: your dispatcher is now ${fresh}; nothing to do.\` (once: the driver's later report then reaches you), then \`context_set({session_id: "${d}", key: "${REBOUND_KEY}", value: "${fresh}"})\`; none listed → only the context_set. When main's message said the run was restarted, send NO message: only the context_set (the restart's Continue already rebound each driver).`,
    ...i.drivers.map(t => `REBIND-TASK: task=${t.task} session=${t.session} driver=${t.driver}`),
  ];
}
