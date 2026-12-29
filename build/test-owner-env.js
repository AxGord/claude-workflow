// Vitest setup file (vitest.config.ts `setupFiles`): no test inherits a delegated owner. A gate run by a Codex
// delegate or inside an exec carries `WF_OWNER_PID` (the Claude Code process the server acts for), and `ownerPid()`
// then names that pid where the suspend and owner tests expect `process.ppid`. A test of the delegation passes its
// own env (`ownerPid({ WF_OWNER_PID })`, `mcpEnv`).
delete process.env.WF_OWNER_PID;
export {};
