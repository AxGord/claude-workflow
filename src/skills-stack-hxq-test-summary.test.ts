import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sourceDir } from "./skills.js";

describe("served apq skills", () => {
  it("do not teach the removed test-summary command", () => {
    const read = (file: string): string => {
      const [name, ...rest] = file.split("/");
      return readFileSync(path.join(sourceDir(process.cwd(), name), ...rest), "utf8");
    };
    const delivered = [
      "apq/SKILL.md",
      "apq/references/parser-dev.md",
      "apq/references/confusions.md",
      "apq/references/commands.md",
      "apq-write/SKILL.md",
    ].flatMap(file =>
      read(file)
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
    const recipes = read("apq/references/parser-dev.md");
    expect(recipes).toContain("tests executed:");
    expect(recipes).toContain("results:");
    expect(recipes).toContain("node bin/dev.js shard");
  });
});
