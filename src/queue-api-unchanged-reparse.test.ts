import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import { buildApp } from "./dashboard.js";
import { Engine } from "./engine.js";
import { planPick, readQueue } from "./queue.js";
import { Storage } from "./storage.js";
import type { Loader } from "./loader.js";
import type { SessionState } from "./types.js";

const parsedTouches = vi.hoisted(() => [] as string[]);
vi.mock("./touches.js", async original => {
  const touches = await original<typeof import("./touches.js")>();
  return {
    ...touches,
    parseTouch: (entry: string) => {
      parsedTouches.push(entry);
      return touches.parseTouch(entry);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-api-queue-reparse-")));
  dirs.push(dir);
  return dir;
};

const queueText = (ids: string[]): string =>
  `batch_size: 1\ntasks:\n${ids.map(id => `  - {id: ${id}, status: pending, repo: /tmp, text: t}\n`).join("")}`;

const session = (id: string, over: Partial<SessionState>): SessionState => ({
  session_id: id,
  stack: [],
  active_frame: -1,
  history: [],
  overrides: {},
  context: {},
  started_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  ...over,
});

describe("GET /api/queue of an unchanged queue file (ENG-API-QUEUE-UNCHANGED-FILE-REPARSED)", () => {
  it("does not parse the file again on the next poll, and still shows a change", async () => {
    const dir = tmp();
    const storage = new Storage(path.join(dir, "state"));
    const queue = path.join(dir, "queue.yaml");
    const text = queueText(["A", "B"]);
    fs.writeFileSync(queue, text);
    await storage.write("keeper", session("keeper", { context: { queue_file: queue } }));
    const server = buildApp(storage, {} as Loader).listen(0, "127.0.0.1");
    try {
      await new Promise<void>(resolve => server.once("listening", resolve));
      const port = (server.address() as AddressInfo).port;
      const poll = async (): Promise<{ ids: string[]; archived?: string[] }> => {
        const response = await fetch(
          `http://127.0.0.1:${port}/api/queue?file=${encodeURIComponent(queue)}`,
        );
        expect(response.status).toBe(200);
        const view = (await response.json()) as {
          lines: { id: string }[];
          archivedIds?: string[];
        };
        return { ids: view.lines.map(l => l.id), archived: view.archivedIds };
      };
      expect((await poll()).ids).toEqual(["A", "B"]);

      const parse = vi.spyOn(YAML, "parse");
      expect((await poll()).ids).toEqual(["A", "B"]);
      const reparsed = parse.mock.calls.filter(c => c[0] === text).length;
      parse.mockRestore();
      expect(reparsed).toBe(0);

      fs.writeFileSync(queue, queueText(["A", "B", "C"]));
      expect((await poll()).ids).toEqual(["A", "B", "C"]);

      // the archive alone changes: the queue's text stands, its parse does not
      fs.writeFileSync(
        path.join(dir, "queue.archive.yaml"),
        "tasks:\n  - {id: Z, status: done, text: t}\n",
      );
      expect((await poll()).archived).toEqual(["Z"]);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("asks for agent signs without reading the finished sessions again", async () => {
    const dir = tmp();
    const storage = new Storage(path.join(dir, "state"));
    const queue = path.join(dir, "queue.yaml");
    fs.writeFileSync(queue, queueText(["A"]));
    const context = { queue_file: queue };
    await storage.write("ended", session("ended", { context }));
    await storage.write(
      "boss",
      session("boss", {
        stack: [
          { workflow: "w", current_state: "collect", state_visits: {}, total_transitions: 0 },
        ],
        active_frame: 0,
        context,
      }),
    );
    const engine = new Engine(storage, {} as Loader);
    engine.agentSigns(queue);

    const read = vi.spyOn(fs, "readFileSync");
    const reads = (id: string): number =>
      read.mock.calls.filter(c => String(c[0]).endsWith(`${id}.json`)).length;
    engine.agentSigns(queue);
    expect(storage.queueFiles()).toEqual([queue]);
    expect(reads("ended")).toBe(0);

    // a session that changed is read again: the ended one runs now, as a task of the boss
    await storage.write(
      "ended",
      session("ended", {
        parent_session_id: "boss",
        stack: [{ workflow: "w", current_state: "s", state_visits: {}, total_transitions: 0 }],
        active_frame: 0,
        context: { ...context, task: "A" },
      }),
    );
    expect(storage.readWhere(h => h.live && h.parent === "boss").map(s => s.session_id)).toEqual([
      "ended",
    ]);
  });

  it("parses each line's touches and looks its files up once, not once per pair of lines", () => {
    const dir = tmp();
    const queue = path.join(dir, "queue.yaml");
    const ids = ["0", "1", "2", "3", "4", "5", "6", "7"];
    fs.writeFileSync(
      queue,
      `batch_size: 20\noverlap: files\ntasks:\n${ids
        .map(
          i =>
            `  - {id: T${i}, status: pending, difficulty: 3, repo: ${JSON.stringify(dir)}, touches: [f${i}.txt], text: t}\n`,
        )
        .join("")}`,
    );
    parsedTouches.length = 0;
    const resolve = vi.spyOn(path, "resolve");
    expect(planPick(readQueue(queue)).admitted).toHaveLength(ids.length);
    const lookups = resolve.mock.calls.filter(c => c[1] === "f0.txt").length;
    expect(planPick(readQueue(queue)).admitted).toHaveLength(ids.length);
    expect(parsedTouches.filter(e => e === "f0.txt")).toHaveLength(1);
    // T0 meets every other line: a lookup per pair would be one for each of them
    expect(lookups).toBeLessThan(ids.length / 2);
  });
});
