// ENG-QUEUE-HEADER-STALE-STARVED-KEYS: the queue-write gate refuses a hand edit, so the header's limits in
// minutes (stale_task_after, starved_after, agent_ping_after, agent_parent_after) are set and removed by
// queue_header's setQueueHeader, the `queue_header` tool and `wf-queue --header-set`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import {
  agentWatchAfter,
  type Queue,
  readQueue,
  setQueueHeaderKey,
  staleTaskAfter,
  starvedAfter,
} from "./queue.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const TEMPLATES = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  "templates",
);

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const LIMITS: readonly (readonly [string, (q: Queue) => number | undefined])[] = [
  ["stale_task_after", staleTaskAfter],
  ["starved_after", starvedAfter],
  ["agent_ping_after", q => agentWatchAfter(q).ping],
  ["agent_parent_after", q => agentWatchAfter(q).parent],
];

const queueFile = (head = "batch_size: 1\n"): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-watch-limits-")));
  dirs.push(d);
  const file = path.join(d, "queue.yaml");
  fs.writeFileSync(
    file,
    `${head}tasks:\n  - id: A\n    status: pending\n    difficulty: 3\n    touches: src/a\n    text: x\n`,
  );
  return file;
};
const text = (file: string): string => fs.readFileSync(file, "utf8");

async function cli(
  ...args: string[]
): Promise<{ code: number | undefined; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(c => (out.push(String(c)), true));
  vi.spyOn(process.stderr, "write").mockImplementation(c => (err.push(String(c)), true));
  const argv = process.argv;
  process.argv = ["node", "wf-queue", ...args];
  process.exitCode = undefined;
  try {
    vi.resetModules();
    await import("./queue-cli.js");
    for (let i = 0; i < 100 && process.exitCode === undefined; i++)
      await new Promise(r => setTimeout(r, 10));
    return { code: process.exitCode as number | undefined, out: out.join(""), err: err.join("") };
  } finally {
    process.argv = argv;
    process.exitCode = undefined;
  }
}

/** The `queue_header` tool of a server over an empty project: its input schema, then its handler. */
function queueHeader(file: string) {
  const storage = new InMemoryStorage();
  // a workflow directory of its own: the queue file beside it is no workflow
  const loader = new Loader(TEMPLATES, path.join(path.dirname(file), "flows"), null);
  let tool:
    | {
        schema: { parse: (a: object) => object };
        handler: (a: object) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
      }
    | undefined;
  registerTools(
    {
      registerTool: (name: string, config: { inputSchema: never }, handler: never) => {
        if (name === "queue_header") tool = { schema: config.inputSchema, handler };
      },
    } as never,
    new Engine(storage, loader, new Executor()),
    {} as never,
    loader,
    storage,
  );
  return async (args: object): Promise<{ isError?: boolean; text: string }> => {
    const r = await tool!.handler(tool!.schema.parse({ file, ...args }));
    return { isError: r.isError, text: r.content[0].text };
  };
}

describe("the header's limits in minutes are keys a writer sets and removes", () => {
  it.each(LIMITS)(
    "setQueueHeaderKey writes %s as its reader takes it, null removes it",
    async (key, read) => {
      const file = queueFile();
      const before = text(file);
      expect((await setQueueHeaderKey(file, key, 45)).to).toBe(45);
      expect(read(readQueue(file))).toBe(45);
      expect((await setQueueHeaderKey(file, key, 1)).from).toBe("45");
      expect(read(readQueue(file))).toBe(1);
      await setQueueHeaderKey(file, key, null);
      expect(text(file)).toBe(before);
    },
  );

  it.each(LIMITS)(
    "%s takes whole minutes of 1 or more only, nothing written otherwise",
    async key => {
      const file = queueFile(`batch_size: 1\n${key}: 30\n`);
      const before = text(file);
      for (const bad of [0, -5, 1.5, 1e21, "30", "soon"])
        await expect(setQueueHeaderKey(file, key, bad)).rejects.toThrow(
          `${key} is a whole number of minutes ≥ 1`,
        );
      expect(text(file)).toBe(before);
    },
  );

  it.each(LIMITS)(
    "wf-queue --header-set %s=N sets it, `=` removes it, 0 and a word are refused",
    async (key, read) => {
      const file = queueFile();
      const before = text(file);
      const set = await cli(file, "--header-set", `${key}=90`);
      expect(set.out).toBe(`${key} (none) → 90\n`);
      expect(read(readQueue(file))).toBe(90);
      const written = text(file);
      for (const bad of ["0", "1.5", "soon"])
        expect((await cli(file, "--header-set", `${key}=${bad}`)).code).toBe(2);
      expect(text(file)).toBe(written);
      expect((await cli(file, "--header-set", `${key}=`)).out).toBe(`${key} 90 → (none)\n`);
      expect(text(file)).toBe(before);
    },
  );

  it.each(LIMITS)("the queue_header tool sets %s and null removes it", async (key, read) => {
    const file = queueFile();
    const before = text(file);
    const call = queueHeader(file);
    const set = await call({ [key]: 120 });
    expect(set.isError).not.toBe(true);
    expect(set.text).toContain(`${key} (none) → 120`);
    expect(read(readQueue(file))).toBe(120);
    expect((await call({ [key]: null })).text).toContain(`${key} 120 → (none)`);
    expect(text(file)).toBe(before);
    await expect(call({ [key]: 0 })).rejects.toThrow();
    await expect(call({ [key]: "30" })).rejects.toThrow();
    expect(text(file)).toBe(before);
  });

  it("the queue_header tool repairs a value a hand edit left unreadable", async () => {
    const file = queueFile("batch_size: 1\nstale_task_after: soon\n");
    expect(() => staleTaskAfter(readQueue(file))).toThrow("stale_task_after");
    const r = await queueHeader(file)({ stale_task_after: 15 });
    expect(r.text).toContain("stale_task_after soon → 15");
    expect(staleTaskAfter(readQueue(file))).toBe(15);
  });
});
