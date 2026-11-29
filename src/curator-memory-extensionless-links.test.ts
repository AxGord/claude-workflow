import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseCuratorConfig } from "./curator.js";
import { memoryCounts } from "./curator-counts.js";

// ENG-CURATOR-MEMORY-COUNT-LINKS: a memory index that says «targets omit .md» (`](name)`, hubs `](name)`) is read
// as having 0 links and every note as an orphan, while a real read finds no orphan and no dangling link.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

it("a memory dir whose index and hubs link `](name)` without .md has its links counted and no orphans", () => {
  const mem = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cur-ext-")));
  dirs.push(mem);
  fs.writeFileSync(
    path.join(mem, "MEMORY.md"),
    "- [Direct](feedback_direct)\n- [Hub](hub_a) - the hub\n",
  );
  fs.writeFileSync(
    path.join(mem, "hub_a.md"),
    "---\ndescription: hub\n---\n- [Via hub](note_x)\n- [Gone](note_gone)\n",
  );
  fs.writeFileSync(path.join(mem, "feedback_direct.md"), "---\ndescription: d\n---\nD\n");
  fs.writeFileSync(path.join(mem, "note_x.md"), "---\ndescription: x\n---\nX\n");
  const job = parseCuratorConfig(`jobs:\n  memory: {dirs: [${mem}]}\n`, "c.yaml", mem).jobs[0];
  const [d] = memoryCounts(job, mem, undefined);
  expect(d?.indexes).toMatchObject([{ name: "MEMORY.md", links: 2 }]);
  expect(d?.orphans).toEqual([]);
  // a link that names no file is still reported
  expect(d?.dangling).toEqual([{ index: "hub_a.md", target: "note_gone" }]);
});

it("a `[[name]]` wiki link and `](name#heading)` resolve; a URL, an anchor and a non-memory file are no links", () => {
  const mem = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cur-ext-")));
  dirs.push(mem);
  fs.writeFileSync(
    path.join(mem, "MEMORY.md"),
    "- [A](note_a#part) [[note_b]]\n- [web](https://x.example/a.md) [top](#top) [pic](shot.png) [mail](mailto:a@b.c)\n",
  );
  fs.writeFileSync(path.join(mem, "note_a.md"), "---\ndescription: a\n---\nA\n");
  fs.writeFileSync(path.join(mem, "note_b.md"), "---\ndescription: b\n---\nB\n");
  const job = parseCuratorConfig(`jobs:\n  memory: {dirs: [${mem}]}\n`, "c.yaml", mem).jobs[0];
  const [d] = memoryCounts(job, mem, undefined);
  expect(d?.orphans).toEqual([]);
  expect(d?.dangling).toEqual([]);
});

it("`index:` takes a list with a `*` pattern: the hubs it names are indexes, their links counted, a note they link is no orphan", () => {
  const mem = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cur-ext-")));
  dirs.push(mem);
  fs.writeFileSync(path.join(mem, "MEMORY.md"), "- [Hub](hub_a)\n");
  fs.writeFileSync(path.join(mem, "hub_a.md"), "- [X](note_x)\n- [Y](note_y)\n");
  fs.writeFileSync(path.join(mem, "note_x.md"), "X\n");
  fs.writeFileSync(path.join(mem, "note_y.md"), "Y\n");
  const job = parseCuratorConfig(
    `jobs:\n  memory: {dirs: [${mem}], index: [MEMORY.md, "hub_*.md"], index_budget_bytes: 99999}\n`,
    "c.yaml",
    mem,
  ).jobs[0];
  const [d] = memoryCounts(job, mem, undefined);
  expect(d?.indexes).toMatchObject([
    { name: "MEMORY.md", links: 1 },
    { name: "hub_a.md", links: 2 },
  ]);
  expect(d?.files.map(f => [f.name, f.indexes])).toEqual([
    ["note_x.md", ["hub_a.md"]],
    ["note_y.md", ["hub_a.md"]],
  ]);
  expect(d?.indexBudget.name).toBe("MEMORY.md");
});
