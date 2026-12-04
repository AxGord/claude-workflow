// ENG-BATCH-TASK-SYNC-LINEAR-LAND: batch-task's sync and land read three header keys (`land_mode`, `merge_driver`,
// `sync_build`); a hand edit of the queue is refused, so queue_header and `wf-queue --header-set` must set them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readQueue, setQueueHeaderKey } from "./queue.js";
import { cleanupDir } from "./test-helpers.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) cleanupDir(d);
});

const queueFile = (head: string): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-land-keys-")));
  dirs.push(d);
  const file = path.join(d, "queue.yaml");
  fs.writeFileSync(
    file,
    `${head}tasks:\n  - id: A\n    status: pending\n    difficulty: 3\n    touches: src/a\n    text: x\n`,
  );
  return file;
};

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

describe("land_mode, merge_driver, sync_build: header keys a writer sets", () => {
  it("setQueueHeaderKey sets and removes the three; a bad value is refused with nothing written", async () => {
    const file = queueFile("batch_size: 1\n");
    await setQueueHeaderKey(file, "land_mode", "merge");
    await setQueueHeaderKey(file, "merge_driver", "mine=node bin/merge.js %O %A %B --path %P");
    await setQueueHeaderKey(file, "sync_build", "npm run build");
    expect(readQueue(file).header).toMatchObject({
      land_mode: "merge",
      merge_driver: "mine=node bin/merge.js %O %A %B --path %P",
      sync_build: "npm run build",
    });
    const before = fs.readFileSync(file, "utf8");
    for (const [key, bad] of [
      ["land_mode", "rebase"],
      ["land_mode", "Linear"],
      ["merge_driver", "node bin/merge.js"],
      ["merge_driver", "mine="],
      ["merge_driver", "mine=a\nb"],
      ["sync_build", "a\nb"],
    ] as const)
      await expect(setQueueHeaderKey(file, key, bad)).rejects.toThrow(key);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    for (const key of ["land_mode", "merge_driver", "sync_build"])
      expect((await setQueueHeaderKey(file, key, null)).to).toBeUndefined();
    expect(readQueue(file).header.land_mode).toBeUndefined();
  });

  it("wf-queue --header-set merge_driver=<name>=<command> keeps the value's own `=`; --header reads it back", async () => {
    const file = queueFile("batch_size: 1\n");
    const set = await cli(
      file,
      "--header-set",
      "merge_driver=both=git merge-file --union %A %O %B",
    );
    expect([set.code, set.err]).toEqual([0, ""]);
    expect(set.out).toContain("merge_driver (none) → both=git merge-file --union %A %O %B");
    const mode = await cli(file, "--header-set", "land_mode=linear");
    expect(mode.code).toBe(0);
    const read = await cli(file, "--header", "merge_driver");
    expect(read.out).toBe("both=git merge-file --union %A %O %B");
  });
});
