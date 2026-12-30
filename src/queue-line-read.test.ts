import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { cleanupDir, createFixtureDir, InMemoryStorage } from "./test-helpers.js";
import { registerTools } from "./tools.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

type Reply = { isError?: boolean; content: Array<{ text: string }> };

const QUEUE = `batch_size: 2
tasks:
  - id: T1
    status: running
    difficulty: 4
    touches: [ src/old-touched.ts, CHANGELOG.md ]
    owner: old-owner-name
    text_hash: 0123456789ab
    text: the brief of the running line
`;

const ARCHIVE = `tasks:
  - id: OLD1
    status: done
    difficulty: 2
    touches: [ src/archived-touched.ts ]
    text: the brief of the archived line
`;

/** The real tool handlers over a temporary repo holding a queue, its archive and a task workflow. */
function setup() {
  const dir = createFixtureDir({
    task: {
      initial: "work",
      states: {
        work: { prompt: "work", transitions: { finish: "done" } },
        done: { terminal: true, outcome: "complete" },
      },
    },
  });
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".git"));
  fs.mkdirSync(path.join(dir, ".claude", "batch"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "old-touched.ts"), "");
  fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "");
  const file = path.join(dir, ".claude", "batch", "q.yaml");
  fs.writeFileSync(file, QUEUE);
  fs.writeFileSync(path.join(dir, ".claude", "batch", "q.archive.yaml"), ARCHIVE);

  const storage = new InMemoryStorage();
  const loader = new Loader(null, dir, null);
  const engine = new Engine(storage, loader, new Executor());
  const handlers = new Map<string, (args: object) => Promise<Reply>>();
  registerTools(
    {
      registerTool: (name: string, _schema: unknown, handler: never) => handlers.set(name, handler),
    } as never,
    engine,
    {} as never,
    loader,
    storage,
  );
  const call = async (name: string, args: object) => {
    const r = await handlers.get(name)!(args);
    return { isError: r.isError === true, text: r.content[0].text };
  };
  /** A task session as the dispatcher starts it: `task` and `queue_file` in its context. */
  const session = async (task: string) =>
    (await engine.start("task", undefined, undefined, dir, undefined, { task, queue_file: file }))
      .sessionId;
  return { file, call, session };
}

describe("a driver reads its queue line without writing it", () => {
  it("status key queue_line gives the line as written and leaves the queue as it was", async () => {
    const { file, call, session } = setup();
    const sid = await session("T1");
    const before = fs.readFileSync(file);
    const r = await call("status", { session_id: sid, key: "queue_line" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("id: T1");
    expect(r.text).toContain("src/old-touched.ts");
    expect(r.text).toContain("the brief of the running line");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("status key queue_line gives an archived line", async () => {
    const { call, session } = setup();
    const sid = await session("OLD1");
    const r = await call("status", { session_id: sid, key: "queue_line" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("id: OLD1");
    expect(r.text).toContain("src/archived-touched.ts");
  });
});

describe("queue_edit names what it replaced or removed", () => {
  it("gives the old touches of a replaced list", async () => {
    const { file, call } = setup();
    const r = await call("queue_edit", { file, id: "T1", set: { touches: "CHANGELOG.md" } });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("src/old-touched.ts");
  });

  it("gives the value of a removed key", async () => {
    const { file, call } = setup();
    const r = await call("queue_edit", { file, id: "T1", set: { owner: "" } });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("old-owner-name");
  });

  it("gives the old hash of a changed text, not the old text", async () => {
    const { file, call } = setup();
    const r = await call("queue_edit", { file, id: "T1", set: { text: "another brief" } });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("0123456789ab");
    expect(r.text).not.toContain("the brief of the running line");
  });
});

describe("a touches entry that names no path is refused", () => {
  it("by queue_edit, which leaves the queue as it was", async () => {
    const { file, call } = setup();
    const before = fs.readFileSync(file);
    const r = await call("queue_edit", { file, id: "T1", set: { touches: "__noop__" } });
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain("__noop__");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("but not an entry the line already holds, a directory of the repo or a new file", async () => {
    const { file, call } = setup();
    fs.writeFileSync(file, QUEUE.replace("CHANGELOG.md ]", "CHANGELOG.md, gone ]"));
    const r = await call("queue_edit", {
      file,
      id: "T1",
      set: { touches: ["gone", "src", "NOTICE (new)"] },
    });
    expect(r.isError, r.text).toBe(false);
  });

  it("by queue_add, which leaves the queue as it was", async () => {
    const { file, call } = setup();
    const before = fs.readFileSync(file);
    const r = await call("queue_add", {
      file,
      task: { id: "T2", difficulty: 3, touches: ["__noop__"], text: "new line" },
    });
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain("__noop__");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});
