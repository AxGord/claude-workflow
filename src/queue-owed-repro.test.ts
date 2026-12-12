import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { markDeadAfterHanded, markOwedHanded } from "./queue.js";

it("does not write or throw when an owed hand-back is already recorded", async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".owed-repro-"));
  const file = path.join(dir, "queue.yaml");
  try {
    fs.writeFileSync(
      file,
      "batch_size: 1\ntasks:\n  - id: A\n    status: done\n    on_end_tell_parent: tell the parent\n",
    );
    expect(await markOwedHanded(file, "A")).toBe(true);
    const before = fs.statSync(file);
    const content = fs.readFileSync(file, "utf8");
    const result = await markOwedHanded(file, "A").catch((error: Error) => error);
    const after = fs.statSync(file);
    expect.soft(result).toBe(false);
    expect.soft(after.ino).toBe(before.ino);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("does not write when a dead dependency hand-back is already recorded or absent", async () => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), ".dead-after-repro-"));
  const file = path.join(dir, "queue.yaml");
  try {
    fs.writeFileSync(
      file,
      "batch_size: 1\ntasks:\n  - id: A\n    status: failed\n  - id: B\n    status: pending\n    after: [A]\n  - id: C\n    status: pending\n",
    );
    expect(await markDeadAfterHanded(file, "B")).toBe(true);
    const before = fs.statSync(file);
    const content = fs.readFileSync(file, "utf8");
    expect(await markDeadAfterHanded(file, "B")).toBe(false);
    expect(await markDeadAfterHanded(file, "C")).toBe(false);
    expect(fs.statSync(file).ino).toBe(before.ino);
    expect(fs.readFileSync(file, "utf8")).toBe(content);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
