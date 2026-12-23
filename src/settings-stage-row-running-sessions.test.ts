import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { registerTools } from "./tools.js";
import { cleanupDir, createTestEngine, InMemoryStorage, isolatePoolDir } from "./test-helpers.js";

let restorePool = (): void => {};
const dirs: string[] = [];
beforeEach(() => {
  restorePool = isolatePoolDir().restore;
});
afterEach(() => {
  restorePool();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-stage-row-")));
  dirs.push(d);
  return d;
}

/** A throwaway project (a `.git` directory) with an empty `.claude/workflows`. */
function project(): string {
  const root = tmp();
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(root, ".claude", "workflows"), { recursive: true });
  return root;
}

function writeSettings(root: string, text: string): void {
  fs.writeFileSync(path.join(root, ".claude", "workflows", "settings.local.yaml"), text);
}

const RECON_ROW = { "1-10": "sonnet medium" };

/** A `recon` row for `workflow`, which declares no such stage when it is loaded. */
function addReconRow(root: string, workflow = "task", rows: object = {}): void {
  writeSettings(
    root,
    JSON.stringify({ model_table: { [workflow]: { ...rows, recon: RECON_ROW } } }),
  );
}

function task(stages: Record<string, unknown>): object {
  return {
    name: "task",
    initial: "a",
    model_table: { stages },
    states: {
      a: { prompt: "A {{context.model_execute}}", transitions: { next: "b" } },
      b: { prompt: "B", transitions: { next: "c" } },
      c: { prompt: "C", transitions: { next: "done" } },
      done: { terminal: true, outcome: "complete" },
    },
  };
}

const EXECUTE = { execute: { "1-10": "opus high" } };

describe("a settings stage row the loaded template does not declare", () => {
  it("never fails a running session's calls, and warns once", async () => {
    const root = project();
    const { engine, storage } = createTestEngine({ task: task(EXECUTE) });
    const { sessionId } = await engine.start("task", undefined, undefined, root);

    addReconRow(root);
    const replies = [
      await engine.setContextDelivering(sessionId, "difficulty", 3),
      await engine.transition(sessionId, "next"),
      await engine.transition(sessionId, "next"),
    ].map(reply => JSON.stringify(reply));

    expect(storage.read(sessionId)!.context.model_execute).toBe("opus");
    const warned = replies.filter(reply => reply.includes("recon"));
    expect(warned).toEqual([replies[0]]);
    expect(warned[0]).toContain("settings.local.yaml");
  });

  it("refuses a start on a stale server with the restart hint", async () => {
    const bundled = tmp();
    const file = path.join(bundled, "task.yaml");
    fs.writeFileSync(file, JSON.stringify(task(EXECUTE)));
    const loader = new Loader(bundled, tmp(), null);
    const engine = new Engine(new InMemoryStorage(), loader, new Executor());
    // The plugin is updated on disk after this process loaded its templates.
    fs.writeFileSync(file, JSON.stringify(task({ ...EXECUTE, recon: {} })));
    const root = project();
    addReconRow(root);

    await expect(engine.start("task", undefined, undefined, root)).rejects.toThrow(
      /restart Claude Code to load the new task template/,
    );
  });

  it.each(["starting", "server's"])(
    "names a plugin version installed beside the loaded one, for an heir of the %s project",
    async owner => {
      const plugins = tmp();
      const version = (v: string, def: object): string => {
        const dir = path.join(plugins, "cache", "market", "engine", v, "templates");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "task.yaml"), JSON.stringify(def));
        return dir;
      };
      const loaded = version("1", task(EXECUTE));
      const newer = version("2", task({ ...EXECUTE, recon: {} }));
      // Both projects have workflows of their own; only one of them has the heir.
      const server = project();
      const root = project();
      fs.writeFileSync(
        path.join(owner === "starting" ? root : server, ".claude", "workflows", "mine.yaml"),
        "name: mine\nextends: task\n",
      );
      const engine = new Engine(
        new InMemoryStorage(),
        new Loader(loaded, tmp(), path.join(server, ".claude", "workflows")),
        new Executor(),
      );
      addReconRow(root, "mine");
      const refusal = () =>
        engine.start("mine", undefined, undefined, root).then(
          () => "",
          (err: Error) => err.message,
        );

      expect(await refusal()).not.toContain("restart Claude Code");
      fs.writeFileSync(
        path.join(plugins, "installed_plugins.json"),
        JSON.stringify({ plugins: { "engine@market": [{ installPath: path.dirname(newer) }] } }),
      );
      expect(await refusal()).toContain("restart Claude Code to load the new mine template");
    },
  );

  it("applies the rows the table takes on a server that did not start the session", async () => {
    const root = project();
    const { engine, storage, loader } = createTestEngine({ task: task(EXECUTE) });
    const { sessionId } = await engine.start("task", undefined, undefined, root);
    addReconRow(root, "task", { execute: { "1-10": "haiku low" } });

    const restarted = new Engine(storage, loader, new Executor());
    const reply = await restarted.setContextDelivering(sessionId, "difficulty", 3);

    expect(storage.read(sessionId)!.context.model_execute).toBe("haiku");
    expect(reply.settingsWarning).toContain('stage "recon"');
  });

  it("keeps the started table when the settings stop reading, and says so in a tool reply", async () => {
    const root = project();
    writeSettings(root, JSON.stringify({ model_table: { task: { execute: RECON_ROW } } }));
    const { engine, storage, loader } = createTestEngine({ task: task(EXECUTE) });
    type Handler = (a: object) => Promise<{ content: { text: string }[] }>;
    const handlers = new Map<string, Handler>();
    const server = { registerTool: (n: string, _c: unknown, h: Handler) => handlers.set(n, h) };
    registerTools(server as never, engine, {} as never, loader, storage);
    const call = async (n: string, a: object) => (await handlers.get(n)!(a)).content[0].text;
    const { sessionId } = await engine.start("task", undefined, undefined, root);
    const session_id = sessionId;

    writeSettings(root, "model_table: [");
    const first = await call("status", { session_id });
    const written = await call("context_set", { session_id, key: "difficulty", value: 3 });

    expect(first).toContain("WARNING:");
    expect(first).toContain("settings.local.yaml");
    expect(written).not.toContain("WARNING:");
    expect(storage.read(sessionId)!.context.model_execute).toBe("sonnet");

    writeSettings(root, "{}");
    await call("context_set", { session_id, key: "difficulty", value: 3 });
    addReconRow(root);
    expect(await call("transition", { session_id, transition: "next" })).toContain("WARNING:");
  });
});
