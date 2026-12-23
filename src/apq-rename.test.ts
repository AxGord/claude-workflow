import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shippedSkills } from "./skills.js";

// anyparse renamed its Haxe query CLI from `hxq` to `apq`; the old name is a stub that only fails.

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The files of `dir` (relative to the root) that `keep` picks, as root-relative paths. */
const files = (dir: string, keep: (name: string) => boolean = () => true): string[] =>
  fs
    .readdirSync(path.join(root, dir), { withFileTypes: true })
    .filter(ent => ent.isFile() && keep(ent.name))
    .map(ent => `${dir}/${ent.name}`);

describe("ENG-SKILLS-HXQ-TO-APQ: the bundle calls apq", () => {
  it("ships the apq and apq-write skills and no skill under the old name", () => {
    const names = [...shippedSkills(root).keys()];
    expect(names).toEqual(expect.arrayContaining(["apq", "apq-write"]));
    expect(names.filter(name => name.startsWith("hxq"))).toEqual([]);
  });

  it("no bundled workflow, script or skill selector runs or names the old CLI", () => {
    const found = [
      ...files("templates", name => name.endsWith(".yaml")),
      ...files("scripts"),
      "templates/skills/coding-skill-selector/SKILL.md",
    ].flatMap(file =>
      fs
        .readFileSync(path.join(root, file), "utf8")
        .split("\n")
        // the lint script keeps its file name
        .filter(line => /hxq/i.test(line.replaceAll("hxq-lint-file.sh", "")))
        .map(line => `${file}: ${line.trim()}`),
    );
    expect(found).toEqual([]);
  });
});
