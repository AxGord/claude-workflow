// Each test file gets an empty home and settings root; subprocesses inherit both.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
// Preserve Playwright's normal cache before changing HOME, including an explicit override.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
    const cache = process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Caches")
        : process.platform === "win32"
            ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
            : process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
    process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(cache, "ms-playwright");
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-test-home-"));
process.env.WF_TEST_FIXTURES_ROOT = root;
process.env.TMPDIR = root;
// Windows reads TEMP / TMP, not TMPDIR: without them a test's scratch directory is outside the fixtures root.
process.env.TEMP = root;
process.env.TMP = root;
process.env.HOME = root;
process.env.CLAUDE_CONFIG_DIR = path.join(root, ".claude");
process.env.CODEX_HOME = path.join(root, ".codex");
process.env.WF_TEST_SETTINGS_ROOT = root;
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
