import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("bundled skill name must not shadow Claude Code's native /workflow-authoring", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** Run the real SessionStart hook against the real templates with a sandboxed HOME. */
  let lastState = "";
  function runStart(preset?: (skills: string) => void, linked?: "skills" | "parent"): string {
    // by its real path: a temp dir under a link (macOS /var) would make every store a linked one
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-skill-")));
    dirs.push(root);
    const home = path.join(root, "home");
    const skills = path.join(home, ".claude", "skills");
    if (linked === "skills") {
      // the skills dir is a link to a store kept elsewhere
      fs.mkdirSync(path.join(root, "store"), { recursive: true });
      fs.mkdirSync(path.dirname(skills), { recursive: true });
      fs.symlinkSync(path.join(root, "store"), skills);
    } else if (linked === "parent") {
      // the skills dir lies under a link: ~/.claude itself points elsewhere
      fs.mkdirSync(path.join(root, "claude-real", "skills"), { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      fs.symlinkSync(path.join(root, "claude-real"), path.join(home, ".claude"));
    } else fs.mkdirSync(skills, { recursive: true });
    preset?.(skills);
    const r = spawnSync(process.execPath, [path.join(ROOT, "hooks", "workflow-start.mjs")], {
      input: JSON.stringify({ source: "startup", session_id: "conv-1", cwd: root }) + "\n",
      env: {
        ...process.env,
        HOME: home,
        STATE_DIR: path.join(root, "state"),
        CLAUDE_CONFIG_DIR: path.join(root, "config"),
        CLAUDE_PLUGIN_ROOT: ROOT,
        // the hook and the skills CLI resolve the skills dir from this: never the developer's own
        CLAUDE_SKILLS_DIR: "",
      },
      encoding: "utf8",
    });
    if (r.status !== 0) throw new Error(`hook exited ${r.status}: ${r.stderr}`);
    lastState = path.join(root, "state");
    return skills;
  }

  it("a fresh install does not copy a skill named workflow-authoring into ~/.claude/skills", () => {
    const skills = runStart();
    expect(fs.readdirSync(skills)).not.toContain("workflow-authoring");
  });

  it("start removes an earlier install's copy of the engine skill, so the native one is visible again", () => {
    // The copy an earlier install made: the engine's SKILL.md as shipped before the rename, kept as a
    // fixture (byte for byte) because CI checks out with depth 1 and a test must not need the history.
    const engineSkill = fs.readFileSync(
      path.join(ROOT, "src", "fixtures", "workflow-authoring-skill-before-rename.md"),
      "utf8",
    );
    expect(engineSkill).toContain("name: workflow-authoring");
    // the same test the hook applies to recognise the engine's copy (hooks/workflow-start.mjs, `migrateOldAuthoringCopy`)
    expect(engineSkill.split("\n").slice(0, 6).join("\n")).toMatch(
      /^description: Reference for (authoring workflow YAML|creating workflows with exec\/fetch action states)/m,
    );
    const skills = runStart(s => {
      fs.mkdirSync(path.join(s, "workflow-authoring"));
      fs.writeFileSync(path.join(s, "workflow-authoring", "SKILL.md"), engineSkill);
    });
    expect(fs.existsSync(path.join(skills, "workflow-authoring"))).toBe(false);
    // moved, not deleted: a live copy may hold enrichments
    const backups = fs.readdirSync(path.join(lastState, "skill-backups"));
    expect(backups).toHaveLength(1);
    const backup = path.join(lastState, "skill-backups", String(backups[0]), "SKILL.md");
    expect(fs.readFileSync(backup, "utf8")).toBe(engineSkill);
  });

  it("start moves nothing out of a skills dir that is a symlink or lies under one", () => {
    const engineSkill = fs.readFileSync(
      path.join(ROOT, "src", "fixtures", "workflow-authoring-skill-before-rename.md"),
      "utf8",
    );
    for (const linked of ["skills", "parent"] as const) {
      const skills = runStart(s => {
        fs.mkdirSync(path.join(s, "workflow-authoring"));
        fs.writeFileSync(path.join(s, "workflow-authoring", "SKILL.md"), engineSkill);
      }, linked);
      expect(
        fs.readFileSync(path.join(skills, "workflow-authoring", "SKILL.md"), "utf8"),
        linked,
      ).toBe(engineSkill);
      expect(fs.existsSync(path.join(lastState, "skill-backups")), linked).toBe(false);
    }
  });

  it("start moves the old copy even with a Finder .DS_Store beside its SKILL.md", () => {
    const old =
      "---\nname: workflow-authoring\ndescription: Reference for authoring workflow YAML — x\n---\nold\n";
    const skills = runStart(s => {
      fs.mkdirSync(path.join(s, "workflow-authoring"));
      fs.writeFileSync(path.join(s, "workflow-authoring", "SKILL.md"), old);
      fs.writeFileSync(path.join(s, "workflow-authoring", ".DS_Store"), "x");
    });
    expect(fs.existsSync(path.join(skills, "workflow-authoring"))).toBe(false);
  });

  it("the plugin serves the engine's skill under its new name, and a fresh install copies nothing", () => {
    const skills = runStart();
    expect(fs.readdirSync(skills)).toEqual([]);
    expect(
      fs.readFileSync(
        path.join(ROOT, "templates", "skills", "wf-yaml-authoring", "SKILL.md"),
        "utf8",
      ),
    ).toMatch(/^---\nname: wf-yaml-authoring\n/);
  });

  it("start removes the copy an older release made, whose description read differently", () => {
    const old =
      "---\nname: workflow-authoring\ndescription: Reference for creating workflows with exec/fetch action states\n---\nold\n";
    const skills = runStart(s => {
      fs.mkdirSync(path.join(s, "workflow-authoring"));
      fs.writeFileSync(path.join(s, "workflow-authoring", "SKILL.md"), old);
    });
    expect(fs.existsSync(path.join(skills, "workflow-authoring"))).toBe(false);
  });

  it("start keeps a directory of that name holding more than the engine's SKILL.md", () => {
    const skills = runStart(s => {
      fs.mkdirSync(path.join(s, "workflow-authoring"));
      fs.writeFileSync(
        path.join(s, "workflow-authoring", "SKILL.md"),
        "---\nname: workflow-authoring\ndescription: Reference for authoring workflow YAML — mine now\n---\n",
      );
      fs.writeFileSync(path.join(s, "workflow-authoring", "notes.md"), "mine\n");
    });
    expect(fs.existsSync(path.join(skills, "workflow-authoring", "notes.md"))).toBe(true);
  });

  it("start keeps a user's own skill of that name", () => {
    const own = "---\nname: workflow-authoring\ndescription: my own notes\n---\nmine\n";
    const skills = runStart(s => {
      fs.mkdirSync(path.join(s, "workflow-authoring"));
      fs.writeFileSync(path.join(s, "workflow-authoring", "SKILL.md"), own);
    });
    expect(fs.readFileSync(path.join(skills, "workflow-authoring", "SKILL.md"), "utf8")).toBe(own);
  });
});
