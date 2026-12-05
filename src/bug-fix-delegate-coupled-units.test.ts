import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Loader } from "./loader.js";

const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-bf-")));
  dirs.push(d);
  return d;
};

const prompt = (workflow: string, state: string): string => {
  const def = new Loader(TEMPLATES, tmp(), null).get(workflow)!;
  return def.states[state].prompt!;
};

// A MIXED fix (independent files plus coupled groups) must fan out per UNIT: a single
// independent file or one coupled group, each handed to exactly one agent with the whole
// group plan and contracts. coding's `delegate` already says so; bug-fix's route did not.
describe("bug-fix: fix_delegate fans out per unit, not per file", () => {
  it("coding/delegate states the unit rule (reference)", () => {
    const p = prompt("coding", "delegate");
    expect(p).toMatch(/COUPLED set goes to ONE agent/);
  });

  it("fix_delegate sends a coupled group to ONE agent carrying the whole group plan", () => {
    const p = prompt("bug-fix", "fix_delegate");
    expect(p).toMatch(/coupled group/i);
    expect(p).toMatch(/ONE agent/);
    expect(p).not.toMatch(/spawn one Agent per file/);
  });

  it.each(["diagnose", "add_logging"])("%s words multi_independent as independent units", s => {
    const p = prompt("bug-fix", s);
    expect(p).toMatch(/independent units/);
    expect(p).toMatch(/coupled groups/);
  });

  it("file-code's understand names the coupled group, as file-review does for a batch", () => {
    const p = prompt("file-code", "understand");
    expect(p).toMatch(/COUPLED group/);
    expect(p).toMatch(/each file in your\s+group/);
    expect(prompt("file-code", "report")).toMatch(/one section per file/);
  });
});
