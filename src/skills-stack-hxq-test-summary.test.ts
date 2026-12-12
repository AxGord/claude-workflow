import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addSkills } from "./skills.js";

describe("installed hxq skills", () => {
  it("do not teach the removed hxq test-summary command", () => {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "hxq-skill-repro-"));
    try {
      const skillsDir = path.join(scratch, "skills");
      const result = addSkills(
        { root: process.cwd(), skillsDir, stateDir: path.join(scratch, "state"), version: "test" },
        ["hxq", "hxq-write"],
      );
      expect(result.installed).toEqual(["hxq", "hxq-write"]);
      const delivered = [
        "hxq/SKILL.md",
        "hxq/references/parser-dev.md",
        "hxq/references/confusions.md",
        "hxq/references/commands.md",
        "hxq-write/SKILL.md",
      ].flatMap(file =>
        readFileSync(path.join(skillsDir, file), "utf8")
          .split("\n")
          .filter(
            line =>
              /test-summary|lint-score|mutation-(?:verdict|schema)|shard-plan|stdlib-dup/.test(
                line,
              ) && !line.includes("node bin/dev.js"),
          )
          .map(line => `${file}: ${line}`),
      );
      expect(delivered).toEqual([]);
      const recipes = readFileSync(path.join(skillsDir, "hxq/references/parser-dev.md"), "utf8");
      expect(recipes).toContain("tests executed:");
      expect(recipes).toContain("results:");
      expect(recipes).toContain("node bin/dev.js shard");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
