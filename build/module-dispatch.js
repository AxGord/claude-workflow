// Module mode of a `dispatcher:` workflow (WF_DISPATCHER=module): the plan pane module of the owning conversation does
// the dispatcher agent's mechanical work. The engine computes what is due at the dispatching session as data (this
// file's plan, read through `status({session_id, key: "module_dispatch"})`), and the module carries it out with the host
// calls only it has (spawn an agent, message one) and the workflow tools. Nothing here holds state: the plan is
// recomputed from the session files on every read.
/** The derived `status` key that answers the plan as JSON. */
export const MODULE_DISPATCH_KEY = "module_dispatch";
/** A task session's context key the module writes (an ISO time) right before it spawns that session's driver. */
export const DRIVER_SPAWN_CLAIM_KEY = "driver_spawning";
/** How long a spawn claim keeps a second spawn off the session: the spawn and its link take seconds. */
export const DRIVER_SPAWN_CLAIM_MS = 2 * 60 * 1000;
/** The dispatching session's key of task ids whose driver was spawned again once (space-separated). */
export const DRIVERS_RESPAWNED_KEY = "drivers_respawned";
/** The `start` of an admitted line, as the bundled `dispatch` prompt spells it. */
export function moduleStartOf(row, dispatcher) {
    const str = (v) => (typeof v === "string" && v !== "" ? v : undefined);
    const context = { task: row.id };
    const queueFile = str(dispatcher.queue_file);
    if (queueFile)
        context.queue_file = queueFile;
    if (row.difficulty !== "-")
        context.difficulty = row.difficulty;
    else {
        if (row.model !== "-")
            context.model = row.model;
        if (row.effort !== "-")
            context.effort = row.effort;
    }
    const memory = str(dispatcher.memory_index);
    if (memory)
        context.memory_index = memory;
    if (row.executor)
        context.executor = row.executor;
    return {
        task: row.id,
        workflow: row.workflow !== "-" ? row.workflow : (str(dispatcher.task_workflow) ?? "batch-task"),
        cwd: row.repo,
        context,
    };
}
