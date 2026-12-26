import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

/** The text `Skill("<name>")` hands an agent, resolved through the skill dirs the plugin manifest serves. */
function served(name: string): string {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"),
  ) as { skills: string[] };
  const file = manifest.skills
    .map(dir => path.join(ROOT, dir, name, "SKILL.md"))
    .find(f => fs.existsSync(f));
  if (!file) throw new Error(`the plugin serves no skill ${name}`);
  return fs.readFileSync(file, "utf8");
}

/** The list item that starts at the line matching `head`, with every line indented under it, on one line. */
function item(selector: string, head: RegExp): string {
  const lines = selector.split("\n");
  const start = lines.findIndex(l => head.test(l));
  if (start < 0) throw new Error(`the selector has no item ${head}`);
  const indent = lines[start].search(/\S/);
  let end = start + 1;
  while (end < lines.length && lines[end].search(/\S/) > indent) end++;
  return lines.slice(start, end).join(" ").replace(/\s+/g, " ");
}

const hxRule = (selector: string): string => item(selector, /^\s*- \.hx →/);

describe("ENG-SELECTOR-LOADS-APQ-WRITE: the bundled selector on a route that writes .hx", () => {
  it("the plugin serves the apq-write skill the rule has to name", () => {
    expect(served("apq-write")).toContain("name: apq-write");
  });

  it("loads apq-write after apq on a writing route, and says a read-only route does not", () => {
    const rule = hxRule(served("coding-skill-selector"));
    expect(rule).toContain('Skill("apq")');
    expect(rule).toContain('Skill("apq-write")');
    expect(rule.indexOf('Skill("apq-write")')).toBeGreaterThan(rule.indexOf('Skill("apq")'));
    expect(rule).toContain("under the same condition");
    expect(rule).toContain("edits or creates .hx (coding, bug-fix, testing, file-code)");
    expect(rule).toMatch(/A read-only route \([^)]*review, exploration[^)]*\) loads `apq` alone/);
  });

  it("tops up apq-write before the first write to a .hx on a route that loaded apq alone", () => {
    const topUp = item(served("coding-skill-selector"), /^4\. \*\*Top-up rule\*\*/);
    expect(topUp).toContain("loaded `apq` alone comes to its first write to a .hx");
    expect(topUp).toContain('load `Skill("apq-write")` BEFORE that write');
  });
});
