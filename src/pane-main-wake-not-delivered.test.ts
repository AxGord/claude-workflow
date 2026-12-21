import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { buildApp } from "./dashboard.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { Storage } from "./storage.js";

const hasTerminalHost =
  spawnSync("claude", ["--version"]).status === 0 && spawnSync("tmux", ["-V"]).status === 0;

function readIfPresent(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

async function stopTmux(socket: string): Promise<void> {
  if (!fs.existsSync(socket)) return;
  // Interrupt the isolated model turn, then let Claude shut down and finish its writes.
  spawnSync("tmux", ["-S", socket, "send-keys", "C-c", "C-c"], { timeout: 5000 });
  await delay(100);
  if (!fs.existsSync(socket)) return;
  spawnSync("tmux", ["-S", socket, "send-keys", "/exit", "Enter"], { timeout: 5000 });
  for (let attempt = 0; attempt < 40 && fs.existsSync(socket); attempt++) await delay(50);
  if (!fs.existsSync(socket)) return;
  const stop = spawnSync("tmux", ["-S", socket, "kill-server"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (stop.error) throw stop.error;
  if (stop.status !== 0 && !/no server running|No such file or directory/.test(stop.stderr))
    throw new Error(stop.stderr);
}

function terminalWakeTest(name: string, dispatcher: boolean): void {
  it.skipIf(!hasTerminalHost)(name, async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-main-wake-")));
    const stateDir = path.join(dir, "state");
    const definitions = path.join(dir, "definitions");
    const config = path.join(dir, "config");
    const project = path.join(dir, "project");
    const plugin = path.join(dir, "plugin");
    const observer = path.join(dir, "observer");
    const pool = path.join(dir, "pool");
    const socket = path.join(dir, "tmux");
    const debug = path.join(dir, "debug.log");
    const queue = path.join(dir, "queue.yaml");
    const sessionFile = path.join(stateDir, "wf-root.json");
    const owner = randomUUID();
    const tmux = (...args: string[]) =>
      execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8", timeout: 5000 });
    let server: ReturnType<ReturnType<typeof buildApp>["listen"]> | undefined;
    try {
      for (const folder of [stateDir, definitions, config, project, plugin]) fs.mkdirSync(folder);
      for (const entry of [".claude-plugin", "scripts", "templates", "types", "package.json"]) {
        fs.cpSync(entry, path.join(plugin, entry), { recursive: true });
      }
      fs.mkdirSync(path.join(plugin, "hooks"));
      for (const name of ["plan-pane.tsx", "pane-view.ts", "module-dispatch.ts"]) {
        fs.copyFileSync(path.join("hooks", name), path.join(plugin, "hooks", name));
      }
      fs.writeFileSync(
        path.join(plugin, "hooks", "hooks.json"),
        JSON.stringify({ hooks: {}, modules: ["./plan-pane.tsx"] }),
      );
      execFileSync(process.execPath, [
        "node_modules/typescript7/bin/tsc",
        "--outDir",
        path.join(plugin, "build"),
      ]);
      fs.symlinkSync(path.resolve("node_modules"), path.join(plugin, "node_modules"));

      fs.writeFileSync(
        path.join(definitions, "slice-dispatch.yaml"),
        "name: slice-dispatch\nextends: batch\n",
      );
      fs.writeFileSync(
        queue,
        `batch_size: 0\ntasks:\n  - {id: NEXT, status: pending, repo: ${project}, workflow: batch-task, difficulty: 3}\n`,
      );
      fs.writeFileSync(
        path.join(config, ".claude.json"),
        JSON.stringify({
          hasCompletedOnboarding: true,
          theme: "dark",
          customApiKeyResponses: { approved: ["isolated-test-key"], rejected: [] },
          projects: { [project]: { hasTrustDialogAccepted: true } },
        }),
      );

      const app = buildApp(
        new Storage(stateDir),
        new Loader(path.join(plugin, "templates"), definitions),
        undefined,
        new Pool(pool),
      );
      server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve, reject) => {
        server!.once("listening", resolve).once("error", reject);
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test dashboard port");

      // Redirect the pane's dashboard reads to the fixture. The host still performs its file,
      // subprocess and messaging operations, including sending the wake to the owner.
      fs.mkdirSync(path.join(observer, ".claude-plugin"), { recursive: true });
      fs.mkdirSync(path.join(observer, "hooks"));
      fs.writeFileSync(
        path.join(observer, ".claude-plugin", "plugin.json"),
        '{"name":"test-dashboard","version":"0.0.1"}',
      );
      fs.writeFileSync(
        path.join(observer, "hooks", "hooks.json"),
        '{"hooks":{},"modules":["./dashboard.ts"]}',
      );
      fs.writeFileSync(
        path.join(observer, "hooks", "dashboard.ts"),
        `export const register = on => {
  on('http.fetch', (_$, event, next) => next({
    ...event,
    url: event.url.replace(/^http:\\/\\/127\\.0\\.0\\.1:3100\\//, 'http://127.0.0.1:${address.port}/'),
  }))
}`,
      );

      tmux(
        "new-session",
        "-d",
        "-x",
        "120",
        "-y",
        "35",
        "-c",
        project,
        "/usr/bin/env",
        "-i",
        `PATH=${process.env.PATH}`,
        `HOME=${config}`,
        `TMPDIR=${dir}`,
        "TERM=tmux-256color",
        `CLAUDE_CONFIG_DIR=${config}`,
        "ANTHROPIC_API_KEY=isolated-test-key",
        "ANTHROPIC_BASE_URL=http://127.0.0.1:1",
        "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1",
        "DISABLE_AUTOUPDATER=1",
        "DISABLE_TELEMETRY=1",
        "DISABLE_ERROR_REPORTING=1",
        `WF_STATE_DIR=${stateDir}`,
        `WF_POOL_DIR=${pool}`,
        `WORKFLOW_DIR=${definitions}`,
        "WF_DISPATCHER=1",
        "claude",
        "--plugin-dir",
        plugin,
        "--plugin-dir",
        observer,
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--setting-sources",
        "",
        "--tools",
        "SendMessage",
        "--debug-file",
        debug,
        "--session-id",
        owner,
      );
      const ownerPid = Number(tmux("display-message", "-p", "#{pane_pid}"));
      fs.writeFileSync(
        sessionFile,
        JSON.stringify({
          session_id: "wf-root",
          claude_session_id: owner,
          started_at: new Date().toISOString(),
          overrides: {},
          context: {
            queue_file: queue,
            cwd: project,
            ...(dispatcher ? { task_workflow: "batch-task" } : {}),
            claude_code_pid: ownerPid,
          },
          active_frame: 1,
          stack: [
            { workflow: "entry", current_state: "dispatch", state_visits: { dispatch: 1 } },
            { workflow: "slice-dispatch", current_state: "report", state_visits: { report: 1 } },
          ],
          history: [],
        }),
      );

      const capture = () => tmux("capture-pane", "-p");
      await expect.poll(capture, { timeout: 10_000 }).toContain("❯");
      tmux("send-keys", "-l", "/wf-plan");
      tmux("send-keys", "Enter");
      const running = "Running 0 / 0 − +";
      await expect.poll(capture, { timeout: 10_000 }).toContain(running);
      const screen = capture().split("\n");
      const row = screen.findIndex(line => line.includes(running));
      const column = screen[row].indexOf(running) + running.length;
      tmux("send-keys", "-l", `\u001b[<0;${column};${row + 1}M\u001b[<0;${column};${row + 1}m`);

      await expect.poll(() => readIfPresent(debug), { timeout: 10_000 }).toContain("window 0 → 1");
      expect(fs.readFileSync(queue, "utf8")).toContain("batch_size: 1");
      const storage = new Storage(stateDir);
      const { context } = storage.read("wf-root")!;
      const wake = context.main_wake_owed as { id: string };
      if (dispatcher) expect(wake?.id).toBeTypeOf("string");
      const projects = path.join(config, "projects");
      const readTranscript = () => {
        if (!fs.existsSync(projects)) return "";
        const transcript = fs
          .readdirSync(projects, { recursive: true })
          .find(file => path.basename(file) === `${owner}.jsonl`);
        return transcript ? readIfPresent(path.join(projects, transcript)) : "";
      };
      const delivery = dispatcher
        ? /Dispatcher session wf-root is at report[^\n]*refill/
        : /Start a dispatcher session for this queue[^\n]*Wake ID: /;
      try {
        await expect.poll(() => delivery.test(readTranscript()), { timeout: 10_000 }).toBe(true);
      } catch (error) {
        const wakeLines = readIfPresent(debug)
          .split("\n")
          .filter(line => /prompt.submit|session.send|plan pane wake|window 0 → 1/.test(line));
        throw new Error(wakeLines.join("\n"), { cause: error });
      }
      expect(readIfPresent(debug)).toContain("window 0 → 1 · wake pending");
      if (dispatcher) {
        expect(readTranscript()).toContain(`Wake ID: ${wake.id}`);
        await expect
          .poll(() => storage.read("wf-root")?.context.owner_wake_claimed, { timeout: 10_000 })
          .toBe(`main:${wake.id}`);
      } else {
        await expect.poll(() => fs.readFileSync(queue, "utf8")).not.toContain("window_wake:");
      }
    } finally {
      try {
        await stopTmux(socket);
      } finally {
        if (server) await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
      }
    }
  });
}

terminalWakeTest("raising the plan window delivers the report wake to its owner", true);
terminalWakeTest(
  "an idle owner receives dispatcher-start instructions from the authorized turn",
  false,
);
