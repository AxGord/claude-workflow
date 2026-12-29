import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Storage } from "./storage.js";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Modifier } from "./modifier.js";
import { registerTools, setContextEpochFile } from "./tools.js";
import { createDashboard } from "./dashboard.js";
import { thisEngine } from "./engine-build.js";
import { stateDir, workflowLoader } from "./workflow-dirs.js";
import { delegatedOwnerPid, ownerPid } from "./owner-pid.js";
import { CloudPublisher } from "./cloud-publish.js";
import { CloudWatch } from "./cloud-run.js";
import { TrustStore } from "./trust.js";
const STATE_DIR = stateDir();
const DASHBOARD_PORT = parseInt(process.env["DASHBOARD_PORT"] ?? "3100", 10);
// Last-resort net: one stray rejection or throw in a callback must not take the
// MCP server (and every session it holds) down. Staying alive after an
// uncaughtException is acceptable here: the server keeps no in-memory state a
// half-run callback could corrupt — sessions live in files written under locks —
// and a request that hit it fails on its own; exiting would only drop the others.
process.on("unhandledRejection", reason => {
    console.error("[workflow-engine] unhandledRejection:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
});
process.on("uncaughtException", err => {
    console.error("[workflow-engine] uncaughtException:", err.stack ?? err.message);
});
// Initialize components
const storage = new Storage(STATE_DIR);
storage.engineBuild = thisEngine();
const loader = workflowLoader();
// Validate cross-references
const refErrors = loader.validateReferences();
if (refErrors.length > 0) {
    console.error("Workflow reference warnings:", refErrors.join("; "));
}
const skillErrors = loader.validateSkillReferences();
if (skillErrors.length > 0) {
    console.error("Skill reference warnings:", skillErrors.join("; "));
}
// Start hot-reload
loader.startWatching();
const executor = new Executor(undefined, path.join(STATE_DIR, "exec"));
const ttlDays = Number(process.env["WF_SUSPENDED_TTL_DAYS"]);
const engine = new Engine(storage, loader, executor, {
    stateDir: STATE_DIR,
    ...(Number.isFinite(ttlDays) && ttlDays > 0 ? { suspendedTtlDays: ttlDays } : {}),
});
const modifier = new Modifier(storage, loader);
modifier.setEngine(engine);
// Create MCP server
const server = new McpServer({
    name: "workflow-engine",
    version: "1.0.0",
});
// Register all tools
registerTools(server, engine, modifier, loader, storage, executor.pool);
// Written by hooks/workflow-start.mjs on /clear and /compact (keyed by the
// Claude Code pid this server acts for).
setContextEpochFile(path.join(STATE_DIR, `context-epoch-${ownerPid()}`));
// A delegate server (another host's worker, `WF_OWNER_PID`) steps its worker's session only: the owner's
// own server keeps the watchdog, the cloud watch, the dashboard and the startup reaper.
if (delegatedOwnerPid() === undefined) {
    // A dispatcher agent that survived a restart is watched from the start
    engine.armWatchdog();
    // The opt-in cloud window of this conversation's queues: sessions started, results collected
    new CloudWatch({
        storage,
        engine,
        trust: TrustStore.inStateDir(STATE_DIR),
        stateDir: STATE_DIR,
    }).arm();
    // On a cloud machine such a window started, and nowhere else: the step of its line, told on a branch
    new CloudPublisher({ storage, loader, pool: executor.pool, stateDir: STATE_DIR }).arm();
    // Start dashboard
    createDashboard(storage, loader, DASHBOARD_PORT, (id, route, text) => engine.answer(id, route, text, "dashboard"), queueFile => engine.agentSigns(queueFile));
    // On startup: suspend sessions of dead processes, abandon long-suspended ones
    engine
        .reapOrphanedSessions()
        .then(({ suspended, expired }) => {
        if (suspended.length > 0)
            console.error(`Suspended orphaned sessions: ${suspended.join(", ")}`);
        if (expired.length > 0)
            console.error(`Abandoned expired suspended sessions: ${expired.join(", ")}`);
    })
        .catch(err => console.error("Reap failed:", err));
}
// Connect via stdio
async function main() {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("MCP Workflow Engine running on stdio");
}
main().catch(err => {
    console.error("Fatal error:", err);
    process.exit(1);
});
