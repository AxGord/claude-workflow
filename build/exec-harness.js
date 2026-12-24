import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { actionContextSet, actionRoute } from "./action-outcome.js";
import { Executor } from "./executor.js";
import { Pool } from "./pool.js";
/** JSON fixtures resolve cwd and bin relative to the fixture file. */
export const ExecFixtureSchema = z
    .object({
    cwd: z.string().min(1).optional(),
    bin: z.string().min(1).optional(),
    env: z.record(z.string()).optional(),
    vars: z
        .object({ context: z.record(z.unknown()).optional() })
        .catchall(z.unknown())
        .optional(),
})
    .strict();
/** Run just the selected command, using the executor's foreground wrapper and deadline. */
export async function runExecState(state, fixture) {
    if (state.type !== "exec" || !state.command || state.background || state.fanout)
        throw new Error("the exec harness requires a single foreground exec without fanout");
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "wf-exec-fixture-"));
    try {
        const poolDir = path.join(scratch, "pool");
        const env = {
            ...process.env,
            STATE_DIR: path.join(scratch, "state"),
            WF_POOL_DIR: poolDir,
            WF_OWNER_PID: String(process.pid),
            ...fixture.env,
        };
        if (fixture.bin !== undefined) {
            env.PATH = [fixture.bin, env.PATH ?? "/usr/bin:/bin"].join(path.delimiter);
        }
        const vars = {
            session_id: "fixture",
            parent_session_id: "",
            project_root: fixture.cwd,
            visits: {},
            cycle_visits: {},
            ...fixture.vars,
            context: { cwd: fixture.cwd, ...fixture.vars?.context },
        };
        const executor = new Executor(new Pool(poolDir), path.join(scratch, "runs"));
        const result = await executor.execute(state, vars, {
            cwd: fixture.cwd,
            env,
            pluginRoot: fixture.env?.WF_PLUGIN_ROOT,
            sessionId: "fixture",
            rootSessionId: "fixture",
        });
        const { target } = actionRoute(state, result);
        return { result, target, context_set: actionContextSet(state, vars, result) };
    }
    finally {
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}
