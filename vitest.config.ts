import { defineConfig } from "vitest/config";

// The per-test timeout is a hang guard, not a speed bound: tests that run real processes (git,
// sh, wf-run) take 5x longer on a host loaded the way a busy pool loads it, and a fixed 15 s
// failed them there (src/test-timeout-under-load.test.ts). A hung test still ends, a minute later. The hook timeout
// (default 10 s) is scaled the same way: a browser's `close()` in an `afterAll` outran it on a loaded host.
// The setup files keep the user's global git config (which signs commits) and a delegated owner (`WF_OWNER_PID`)
// out of every test, refuse a signal to pid 0, 1 or -1 (src/test-kill-tripwire.ts) and find `sh` and `bash` on a Windows
// host whose PATH has Git but not its shell (src/test-posix-shell.ts).
//
// The worker count is the pool grant: a leased run (the gate's exec, `wf-run`) hands its threads over as
// WF_THREADS, and without a cap vitest takes about cpus-1 workers whatever it was granted. Unset or not a
// positive integer (a run by hand, outside a lease) leaves vitest's own default.
const grant = Number.parseInt(process.env.WF_THREADS ?? "", 10);

export default defineConfig({
  test: {
    ...(grant > 0 ? { maxWorkers: grant } : {}),
    globalSetup: ["src/site-workflows-setup.ts"],
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/test-settings-env.ts", "src/test-git-env.ts", "src/test-owner-env.ts", "src/test-kill-tripwire.ts", "src/test-posix-shell.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
