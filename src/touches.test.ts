import { describe, expect, it } from "vitest";
import {
  changedSections,
  markdownSections,
  parseOutside,
  parseTouch,
  sectionsMeet,
  sectionsNamed,
} from "./touches.js";

const spans = (text: string): [string, number, number, number][] =>
  markdownSections(text).map(s => [s.title, s.level, s.start, s.end]);

describe("a touches entry that names a section", () => {
  it("reads the path and the heading, whatever the heading holds", () => {
    expect(parseTouch("docs/a.md § The slice gate")).toEqual({
      path: "docs/a.md",
      heading: "The slice gate",
    });
    expect(parseTouch("./docs/a.md (the guide) § Waits, (and `x`)")).toEqual({
      path: "docs/a.md",
      heading: "Waits, (and `x`)",
    });
  });

  it("keeps a `§` in parentheses as prose, and ignores a section of a file that is no Markdown", () => {
    expect(parseTouch("docs/a.md (see § 2)")).toEqual({ path: "docs/a.md" });
    expect(parseTouch("src/a.ts § Gate")).toEqual({ path: "src/a.ts", sectionIgnored: true });
    expect(parseTouch("— § Gate")).toBeNull();
  });

  it("reads an engine-written entry without cutting a path at a space", () => {
    expect(parseOutside("docs/my notes.md")).toEqual({ path: "docs/my notes.md" });
    expect(parseOutside("docs/a.md § B (c)")).toEqual({ path: "docs/a.md", heading: "B (c)" });
  });
});

describe("the sections of a Markdown text", () => {
  it("runs each to the next heading of the same or a higher level", () => {
    expect(spans("# T\n## A\n### A1\nx\n## B\ny\n# U")).toEqual([
      ["T", 1, 1, 6],
      ["A", 2, 2, 4],
      ["A1", 3, 3, 4],
      ["B", 2, 5, 6],
      ["U", 1, 7, 7],
    ]);
  });

  it("takes no heading from front matter, a fence or a comment", () => {
    const text = [
      "---",
      "# front",
      "---",
      "~~~~",
      "# fenced",
      "~~~",
      "# still fenced",
      "~~~~",
      "<!--",
      "# hidden",
      "-->",
      "## Seen ##",
    ].join("\n");
    expect(spans(text)).toEqual([["Seen", 2, 12, 12]]);
  });

  it("reads setext headings, not a rule, a list or a table row over dashes", () => {
    const text = "Top\n===\n\ntext\n\n---\n- item\n---\n| a |\n---\nSub\nheading\n---\nx";
    expect(spans(text)).toEqual([
      ["Top", 1, 1, 14],
      ["Sub heading", 2, 11, 14],
    ]);
  });
});

describe("the sections an entry and a diff name", () => {
  const sections = markdownSections("intro\n## A `x`\n### B\nb\n## C (old)\nc\n## A x\n");

  it("matches without backticks, quotes or a trailing note, every section of a repeated title", () => {
    expect(sectionsNamed(sections, "A x").map(s => s.start)).toEqual([2, 7]);
    expect(sectionsNamed(sections, '"B"').map(s => s.start)).toEqual([3]);
    expect(sectionsNamed(sections, "B (new)").map(s => s.start)).toEqual([3]);
    expect(sectionsNamed(sections, "C (old)").map(s => s.start)).toEqual([5]);
    expect(sectionsNamed(sections, "D")).toEqual([]);
  });

  it("meets a section with itself, its parent and its child only", () => {
    const at = (h: string) => sectionsNamed(sections, h);
    expect(sectionsMeet(at("B"), at("A x"))).toBe(true);
    expect(sectionsMeet(at("C (old)"), at("B"))).toBe(false);
  });

  it("maps a hunk to the deepest section of each old line, an insertion to the line it follows", () => {
    const titles = (diff: string) => changedSections(sections, diff)?.map(s => s.title) ?? null;
    expect(titles("@@ -4 +4 @@\n-b\n+B\n")).toEqual(["B"]);
    expect(titles("@@ -4,2 +4 @@ ## A\n")).toEqual(["B", "C (old)"]);
    expect(titles("@@ -6,0 +7,3 @@\n")).toEqual(["C (old)"]);
    expect(titles("@@ -1 +1 @@\n")).toBeNull();
    expect(titles("@@ -0,0 +1 @@\n")).toBeNull();
    expect(titles("Binary files differ\n")).toBeNull();
  });
});
