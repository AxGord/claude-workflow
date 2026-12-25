// Module mode of a `dispatcher:` workflow (WF_DISPATCHER=module): the plan pane module of the owning conversation does
// the dispatcher agent's mechanical work. The engine computes what is due at the dispatching session as data (this
// file's plan, read through `status({session_id, key: "module_dispatch"})`), and the module carries it out with the host
// calls only it has (spawn an agent, message one) and the workflow tools. Nothing here holds state: the plan is
// recomputed from the session files on every read.

import type { DriverSpawn } from "./driver.js";
import type { AdmittedRow } from "./queue.js";

/** The derived `status` key that answers the plan as JSON. */
export const MODULE_DISPATCH_KEY = "module_dispatch";

/** A task session's context key the module writes (an ISO time) right before it spawns that session's driver. */
export const DRIVER_SPAWN_CLAIM_KEY = "driver_spawning";

/** How long a spawn claim keeps a second spawn off the session: the spawn and its link take seconds. */
export const DRIVER_SPAWN_CLAIM_MS = 2 * 60 * 1000;

/** The dispatching session's key of task ids whose driver was spawned again once (space-separated). */
export const DRIVERS_RESPAWNED_KEY = "drivers_respawned";

export interface ModuleStart {
  readonly task: string;
  readonly workflow: string;
  readonly cwd: string;
  readonly context: Record<string, string>;
}

export interface ModuleTask {
  readonly task: string;
  readonly session: string;
  /** The driver's agent id, `-` none yet, `main` for a task workflow with no `driver:`. */
  readonly driver: string;
  /** The task session has ended, or waits for its owner's answer: its slot is free. */
  readonly freed: boolean;
  /** How to spawn the session's driver (fresh or again); absent: the workflow declares no `driver:`. */
  readonly spawn?: DriverSpawn;
}

export interface ModuleDispatchPlan {
  readonly session: string;
  readonly state: string;
  /** `module` / `agent`: who drives the session; absent: it runs no dispatcher. */
  readonly mode?: "agent" | "module";
  /** The linked dispatcher: the module's id, an agent's, or `` none. */
  readonly linked: string;
  readonly suspended: boolean;
  /** The transitions of the current state. */
  readonly routes: readonly string[];
  /** `context.wake_owed`, `` none. */
  readonly wake: string;
  /** At `collect`: the last pick admitted nothing. */
  readonly admittedNothing: boolean;
  /** At `dispatch`: one task session to start per admitted line that has none yet. */
  readonly start: readonly ModuleStart[];
  /** At `dispatch`: answered human waits the pick resumed; their session goes on under its driver. */
  readonly resume: readonly ModuleTask[];
  /** The `tasks` key's entries. */
  readonly tasks: readonly ModuleTask[];
  /** The active task sessions below the session, `driver` their linked driver (`-` none, `main` no `driver:`). */
  readonly children: readonly ModuleTask[];
  /** Active task sessions with a `driver:` and no linked driver, none being spawned. */
  readonly spawn: readonly ModuleTask[];
  /** Parent answers the engine holds for a driver. */
  readonly relay: readonly { task: string; session: string; driver: string; text: string }[];
  /** Delivered deliverables a driver may be asleep on, keyed once per delivery. */
  readonly deliveries: readonly { task: string; session: string; driver: string; key: string }[];
  readonly respawned: readonly string[];
  /**
   * At `collect`: task sessions past the stale window (the watchdog's `reason=stale` episodes), keyed once per episode;
   * `wakeAgent` when the driver waits on a worker silent past the window. Their driver is pinged as the agent did.
   */
  readonly stale: readonly {
    task: string;
    session: string;
    driver: string;
    key: string;
    wakeAgent: boolean;
  }[];
  /**
   * At `collect`: what the silent-agent watch has for a driver now (a ping about a silent agent, an agent's
   * lost last line), keyed once per episode; `text` is the message.
   */
  readonly watch: readonly {
    task: string;
    session: string;
    driver: string;
    key: string;
    text: string;
  }[];
}

/** The `start` of an admitted line, as the bundled `dispatch` prompt spells it. */
export function moduleStartOf(
  row: AdmittedRow,
  dispatcher: Readonly<Record<string, unknown>>,
): ModuleStart {
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const context: Record<string, string> = { task: row.id };
  const queueFile = str(dispatcher.queue_file);
  if (queueFile) context.queue_file = queueFile;
  if (row.difficulty !== "-") context.difficulty = row.difficulty;
  else {
    if (row.model !== "-") context.model = row.model;
    if (row.effort !== "-") context.effort = row.effort;
  }
  const memory = str(dispatcher.memory_index);
  if (memory) context.memory_index = memory;
  if (row.executor) context.executor = row.executor;
  return {
    task: row.id,
    workflow: row.workflow !== "-" ? row.workflow : (str(dispatcher.task_workflow) ?? "batch-task"),
    cwd: row.repo,
    context,
  };
}
