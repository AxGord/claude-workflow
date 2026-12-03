import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(import.meta.dirname, "..", "templates", "skills-stack", "hxq-write", "SKILL.md"),
  "utf8",
);
const flat = skill.replace(/\s+/g, " ");

describe("ENG-SKILL-HXQ-WRITE-ADD-MEMBER-FIX: the bundled hxq-write skill's add-member lesson", () => {
  it("a new member is `add-member --write --fix` with no position, never a patch anchored on a neighbour", () => {
    expect(flat).toContain("A new member is `add-member --write --fix`, with no position named");
    expect(flat).toContain("Never anchor a `patch` on a neighbour's text to insert a member");
  });

  it("member-order moving the member is qualified by the project enabling it", () => {
    expect(flat).toContain(
      "`member-order` (when the project enables it) moves the member to its rank at once",
    );
  });

  it("every writer-emit op runs as `--write --fix` and the diff is read for a neighbouring safe fix", () => {
    expect(flat).toContain("Every writer-emit op runs as `--write --fix`");
    expect(flat).toContain("read the diff, a neighbouring safe fix can come along");
  });
});
