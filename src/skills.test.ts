import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Storage } from "./storage.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { hiddenForm, isHiddenForm, liveForm } from "../scripts/skill-form.mjs";
import { Loader } from "./loader.js";
import type { WorkflowDefinition } from "./types.js";
import {
  CLI_LINK,
  MANIFEST_FILE,
  hashTree,
  linkedStore,
  loadHistory,
  migrateSkills,
  migrationNote,
  planRemove,
  planSkills,
  readManifest,
  removeSkills,
  shippedSkills,
  sourceDir,
  stackSkillNames,
  treeDigest,
  updateSkill,
  writeManifest,
  type SkillsContext,
} from "./skills.js";
import { shellPath } from "./test-posix-shell.js";

// WF_HISTORY_ROOT: src/skills-history-after-master-moves.test.ts runs the history block below against a landed fixture
// tree, so every `REPO` read of that block (the original per-tree assertion too) sees the fixture.
const REPO =
  process.env.WF_HISTORY_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Files = Record<string, string>;

function put(dir: string, files: Files): void {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

/** What an earlier release did on a session start: copy `names` of the shipped default set into the skills dir and record them. */
function earlierRelease(ctx: SkillsContext, names: readonly string[]): void {
  const skills: Record<string, { engine: string; files: Record<string, string> }> = {};
  for (const name of names) {
    fs.cpSync(sourceDir(ctx.root, name), path.join(ctx.skillsDir, name), { recursive: true });
    skills[name] = { engine: "0.2.0", files: { ...hashTree(sourceDir(ctx.root, name)) } };
  }
  writeManifest(ctx.stateDir, { version: 1, skills, deleted: [], noticed: {} });
}

describe("bundled skills: the plugin serves them, the copies an earlier release made go", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** A scratch plugin root shipping `skills` (and `stack`, the pack), and a scratch HOME's skills and state dirs. */
  function setup(skills: Record<string, Files>, stack: Record<string, Files> = {}) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-skills-")));
    dirs.push(base);
    const ctx: SkillsContext = {
      root: path.join(base, "plugin"),
      skillsDir: path.join(base, "home", ".claude", "skills"),
      stateDir: path.join(base, "state"),
      version: "1.0.0",
    };
    for (const [set, of] of [
      ["skills", skills],
      ["skills-stack", stack],
    ] as const) {
      fs.mkdirSync(path.join(ctx.root, "templates", set), { recursive: true });
      for (const [name, files] of Object.entries(of))
        put(path.join(ctx.root, "templates", set, name), files);
    }
    /** Record a version of a skill as shipped once (the history table). */
    const remember = (name: string, files: Files): void => {
      const scratch = path.join(base, "scratch", name);
      fs.rmSync(scratch, { recursive: true, force: true });
      put(scratch, files);
      fs.appendFileSync(
        path.join(ctx.root, "templates", "skills-history.txt"),
        `${treeDigest(hashTree(scratch))} ${name}\n`,
      );
    };
    return { ctx, base, remember };
  }

  const has = (ctx: SkillsContext, name: string): boolean =>
    fs.existsSync(path.join(ctx.skillsDir, name));
  const states = (ctx: SkillsContext): string[] =>
    planSkills(ctx, readManifest(ctx.stateDir)).map(r => `${r.name}:${r.state}`);

  const V1 = {
    a: { "SKILL.md": "a v1\n", "references/x.md": "x v1\n" },
    b: { "SKILL.md": "b v1\n" },
    c: { "SKILL.md": "c v1\n" },
  };

  it("a skill with no copy is served by the plugin; a copy is `copy` while unedited and `override` once edited or a link", () => {
    const { ctx } = setup(V1, { "lang-x": { "SKILL.md": "x\n" } });
    expect(states(ctx)).toEqual(["a:served", "b:served", "c:served", "lang-x:served"]);
    earlierRelease(ctx, ["a", "b"]);
    fs.writeFileSync(path.join(ctx.skillsDir, "b", "SKILL.md"), "mine\n");
    fs.symlinkSync(path.join(ctx.skillsDir, "a"), path.join(ctx.skillsDir, "c"));
    expect(states(ctx)).toEqual(["a:copy", "b:override", "c:override", "lang-x:served"]);
    expect(planSkills(ctx, null).find(r => r.name === "lang-x")?.pack).toBe(true);
  });

  it("a copy equal to a version the history lists, or to the live form of the shipped text, is unedited", () => {
    const hidden = hiddenForm("---\nname: a\ndescription: Does a\n---\n\n# A\n");
    const { ctx, remember } = setup({ a: { "SKILL.md": hidden }, b: { "SKILL.md": "b v2\n" } });
    remember("b", { "SKILL.md": "b v1\n" });
    put(path.join(ctx.skillsDir, "a"), { "SKILL.md": liveForm(hidden) });
    put(path.join(ctx.skillsDir, "b"), { "SKILL.md": "b v1\n" });
    expect(states(ctx)).toEqual(["a:copy", "b:copy"]);
    put(path.join(ctx.skillsDir, "b"), { "SKILL.md": "b, mine\n" });
    expect(states(ctx)).toEqual(["a:copy", "b:override"]);
  });

  describe("migrate", () => {
    it("removes every recorded copy still unedited and the manifest; keeps an edited one, learned-*, and an unrecorded copy", () => {
      const { ctx } = setup(V1);
      earlierRelease(ctx, ["a", "b"]);
      fs.appendFileSync(path.join(ctx.skillsDir, "b", "SKILL.md"), "my lesson\n");
      put(path.join(ctx.skillsDir, "learned-a"), { "SKILL.md": "lessons\n" });
      fs.cpSync(sourceDir(ctx.root, "c"), path.join(ctx.skillsDir, "c"), { recursive: true });
      const r = migrateSkills(ctx);
      expect(r).toMatchObject({
        remove: ["a"],
        keep: ["b"],
        refused: null,
        done: true,
        news: true,
      });
      expect(fs.readdirSync(ctx.skillsDir).sort()).toEqual(["b", "c", "learned-a"]);
      expect(fs.existsSync(path.join(ctx.stateDir, MANIFEST_FILE))).toBe(false);
      expect(migrateSkills(ctx)).toBeNull();
      const note = migrationNote(r, ctx.skillsDir, "wf-skills");
      expect(note).toContain("served by the plugin itself");
      expect(note).toContain(`in ${ctx.skillsDir}: a.`);
      expect(note).toContain("Kept your edited copies, which load instead of the plugin's: b");
      expect(note).toContain("`wf-skills diff b`");
    });

    it("without a manifest nothing is touched, not even an unedited copy", () => {
      const { ctx } = setup(V1);
      fs.cpSync(sourceDir(ctx.root, "a"), path.join(ctx.skillsDir, "a"), { recursive: true });
      expect(migrateSkills(ctx)).toBeNull();
      expect(has(ctx, "a")).toBe(true);
      expect(migrationNote(null, ctx.skillsDir, "wf-skills")).toBe("");
    });

    it("refuses to delete in a skills dir that is a symlink: names what it would remove, once, and keeps the manifest", () => {
      const { ctx, base } = setup(V1);
      const store = path.join(base, "store");
      const real = { ...ctx, skillsDir: store };
      fs.mkdirSync(store);
      earlierRelease(real, ["a", "b"]);
      fs.mkdirSync(path.dirname(ctx.skillsDir), { recursive: true });
      fs.symlinkSync(store, ctx.skillsDir);
      expect(linkedStore(ctx.skillsDir)).toContain("is a symlink to");
      const dry = migrateSkills(ctx, true);
      expect(dry).toMatchObject({ remove: ["a", "b"], done: false });
      const r = migrateSkills(ctx);
      expect(r).toMatchObject({ remove: ["a", "b"], keep: [], done: false, news: true });
      expect(r?.refused).toContain("is a symlink");
      expect(fs.readdirSync(store).sort()).toEqual(["a", "b"]);
      expect(readManifest(ctx.stateDir)?.refused).toBe(r?.refused);
      const note = migrationNote(r, ctx.skillsDir, "wf-skills");
      expect(note).toContain(`Nothing was deleted in ${ctx.skillsDir}`);
      expect(note).toContain("a, b");
      expect(note).toContain("wf-skills migrate --dry-run");
      const again = migrateSkills(ctx);
      expect(again?.news).toBe(false);
      expect(migrationNote(again, ctx.skillsDir, "wf-skills")).toBe("");
      expect(fs.readdirSync(store).sort()).toEqual(["a", "b"]);
    });

    it("refuses in a skills dir that lies under a symlink", () => {
      const { ctx, base } = setup(V1);
      const realHome = path.join(base, "real-claude");
      fs.mkdirSync(path.join(realHome, "skills"), { recursive: true });
      fs.mkdirSync(path.join(base, "home"));
      fs.symlinkSync(realHome, path.join(base, "home", ".claude"));
      earlierRelease(ctx, ["a"]);
      const r = migrateSkills(ctx);
      expect(r?.refused).toContain("lies under a symlink");
      expect(fs.existsSync(path.join(realHome, "skills", "a", "SKILL.md"))).toBe(true);
    });

    it("never removes a recorded copy that is a link", () => {
      const { ctx, base } = setup(V1);
      earlierRelease(ctx, ["a"]);
      const elsewhere = path.join(base, "elsewhere-a");
      fs.renameSync(path.join(ctx.skillsDir, "a"), elsewhere);
      fs.symlinkSync(elsewhere, path.join(ctx.skillsDir, "a"));
      expect(migrateSkills(ctx)).toMatchObject({ remove: [], keep: ["a"], done: true });
      expect(fs.lstatSync(path.join(ctx.skillsDir, "a")).isSymbolicLink()).toBe(true);
    });

    it("a second process holding the lock makes it do nothing", () => {
      const { ctx } = setup(V1);
      earlierRelease(ctx, ["a"]);
      fs.mkdirSync(path.join(ctx.stateDir, "skills.lock"));
      expect(migrateSkills(ctx)).toBeNull();
      expect(has(ctx, "a")).toBe(true);
    });

    it("a copy an interrupted swap left under .wf-old is restored and removed; staging directories go", () => {
      const { ctx } = setup(V1);
      earlierRelease(ctx, ["a"]);
      fs.renameSync(path.join(ctx.skillsDir, "a"), path.join(ctx.skillsDir, ".wf-old.a.4242"));
      put(path.join(ctx.skillsDir, ".wf-new.b.4242"), { "SKILL.md": "half\n" });
      expect(migrateSkills(ctx)?.remove).toEqual(["a"]);
      expect(fs.readdirSync(ctx.skillsDir)).toEqual([]);
    });

    it("the manifest is no session: Storage lists nothing beside it", () => {
      const { ctx } = setup(V1);
      earlierRelease(ctx, ["a"]);
      expect(new Storage(ctx.stateDir).list()).toEqual([]);
    });
  });

  it("update drops a copy so the shipped version loads: an edited one is saved first, a link is refused", () => {
    const { ctx, base } = setup(V1);
    earlierRelease(ctx, ["a", "b"]);
    fs.writeFileSync(path.join(ctx.skillsDir, "a", "SKILL.md"), "mine\n");
    const backup = updateSkill(ctx, "a");
    expect(backup).not.toBeNull();
    expect(fs.readFileSync(path.join(backup ?? "", "SKILL.md"), "utf8")).toBe("mine\n");
    expect(updateSkill(ctx, "b")).toBeNull();
    expect(fs.readdirSync(ctx.skillsDir)).toEqual([]);
    expect(Object.keys(readManifest(ctx.stateDir)?.skills ?? {})).toEqual([]);
    expect(updateSkill(ctx, "c")).toBeNull();
    fs.mkdirSync(path.join(base, "mine-c"));
    fs.symlinkSync(path.join(base, "mine-c"), path.join(ctx.skillsDir, "c"));
    expect(() => updateSkill(ctx, "c")).toThrow(/yours, remove it yourself/);
    expect(() => updateSkill(ctx, "nope")).toThrow(/no bundled skill/);
  });

  it("remove takes every unedited engine copy and the manifest, keeps an edited copy and a skill the engine never shipped", () => {
    const { ctx } = setup(V1);
    earlierRelease(ctx, ["a", "b"]);
    fs.writeFileSync(path.join(ctx.skillsDir, "b", "SKILL.md"), "mine\n");
    put(path.join(ctx.skillsDir, "own"), { "SKILL.md": "own\n" });
    expect(planRemove(ctx)).toEqual({ remove: ["a"], keep: ["b"], scratch: [] });
    removeSkills(ctx);
    expect(fs.readdirSync(ctx.skillsDir).sort()).toEqual(["b", "own"]);
    expect(fs.existsSync(path.join(ctx.stateDir, MANIFEST_FILE))).toBe(false);
  });

  it("planSkills reads without writing", () => {
    const { ctx } = setup(V1);
    planSkills(ctx, null);
    expect(fs.existsSync(ctx.stateDir)).toBe(false);
    expect(fs.existsSync(ctx.skillsDir)).toBe(false);
  });
});

describe("skill-form: the hidden form the plugin serves and the live form a copy holds", () => {
  const LIVE = "---\nname: a\ndescription: Does a — when b\nmetadata: x\n---\n\n# A\n\nbody\n";

  it("hides the description out of the frontmatter into the first body paragraph, and back exactly", () => {
    const hidden = hiddenForm(LIVE);
    expect(hidden).toBe(
      "---\nname: a\nuser-invocable: false\nmetadata: x\n---\n\nDoes a — when b\n\n# A\n\nbody\n",
    );
    expect(isHiddenForm(hidden)).toBe(true);
    expect(liveForm(hidden)).toBe(LIVE);
    expect(liveForm(LIVE)).toBe(LIVE);
    expect(isHiddenForm(LIVE)).toBe(false);
  });

  it("refuses a text it could not take back: no description, a multi-line one, user-invocable already set", () => {
    expect(() => hiddenForm("# A\n")).toThrow(/no frontmatter/);
    expect(() => hiddenForm("---\nname: a\n---\n\nx\n")).toThrow(/no description/);
    expect(() => hiddenForm("---\nname: a\ndescription: >\n  long\n---\n")).toThrow(/one-line/);
    expect(() => hiddenForm("---\nname: a\ndescription: a\n  more\n---\n")).toThrow(/one-line/);
    expect(() => hiddenForm("---\nname: a\ndescription: a\nuser-invocable: true\n---\n")).toThrow(
      /user-invocable/,
    );
  });

  it("the CLI copies a skill directory in either form, and refuses a text that cannot take one", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "wf-skill-form-"));
    try {
      const cli = (...args: string[]) =>
        spawnSync(process.execPath, [path.join(REPO, "scripts", "skill-form.mjs"), ...args], {
          encoding: "utf8",
        });
      put(path.join(base, "live"), { "SKILL.md": LIVE, "references/r.md": "r\n", ".DS_Store": "" });
      put(path.join(base, "bundled"), { "SKILL.md": "stale\n", "old.md": "gone\n" });
      expect(cli("hide", path.join(base, "live"), path.join(base, "bundled")).status).toBe(0);
      expect(fs.readdirSync(path.join(base, "bundled"), { recursive: true }).sort()).toEqual([
        "SKILL.md",
        "references",
        "references/r.md",
      ]);
      expect(isHiddenForm(fs.readFileSync(path.join(base, "bundled", "SKILL.md"), "utf8"))).toBe(
        true,
      );
      expect(cli("live", path.join(base, "bundled"), path.join(base, "back")).status).toBe(0);
      expect(fs.readFileSync(path.join(base, "back", "SKILL.md"), "utf8")).toBe(LIVE);
      const bad = cli("hide", path.join(base, "bundled"), path.join(base, "x"));
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("user-invocable");
      expect(cli("nope").status).toBe(2);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the real bundled sets", () => {
  const DEFAULT = [
    "architecture",
    "browser-verify",
    "ci-github-actions",
    "claude-code-config",
    "cleanup",
    "coding-skill-selector",
    "debug-bridge-scaffold",
    "debugging",
    "knowledge-placement",
    "mcp-setup",
    "preferences",
    "skill-manager",
    "task-delegation",
    "web-reading",
    "wf-yaml-authoring",
  ];

  it("the plugin manifest serves both sets: 15 default skills and 16 in the stack pack", () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO, ".claude-plugin", "plugin.json"), "utf8"),
    ) as { skills?: string[] };
    expect(manifest.skills).toEqual(["./templates/skills/", "./templates/skills-stack/"]);
    for (const dir of manifest.skills ?? []) expect(fs.existsSync(path.join(REPO, dir))).toBe(true);
    const stack = [...stackSkillNames(REPO)].sort();
    expect(stack).toHaveLength(16);
    expect([...shippedSkills(REPO).keys()].filter(n => !stack.includes(n)).sort()).toEqual(DEFAULT);
  });

  it("every bundled SKILL.md is hidden: no description, user-invocable: false, its name, and a live form with the description", () => {
    const wrong: string[] = [];
    for (const name of shippedSkills(REPO).keys()) {
      const text = fs.readFileSync(path.join(sourceDir(REPO, name), "SKILL.md"), "utf8");
      const front = text.split("\n---\n")[0];
      if (
        !isHiddenForm(text) ||
        /^description\s*:/m.test(front) ||
        !front.split("\n").includes("user-invocable: false") ||
        !front.split("\n").includes(`name: ${name}`) ||
        !/^description: \S/m.test(liveForm(text))
      )
        wrong.push(name);
    }
    expect(wrong).toEqual([]);
  });

  it("every skill a bundled workflow requires, and every Skill() a shipped text names, resolves to a bundled skill", () => {
    const shipped = new Set(shippedSkills(REPO).keys());
    // Names a text loads only when the user has them: personal skills, a placeholder, an optional tool skill.
    const USERS = new Set([
      "preferences-c",
      "preferences-cpp",
      "preferences-csharp",
      "lint-setup",
      "domain-newdomain",
    ]);
    const missing: string[] = [];
    for (const f of fs.readdirSync(path.join(REPO, "templates")).filter(n => n.endsWith(".yaml"))) {
      const wf = parse(fs.readFileSync(path.join(REPO, "templates", f), "utf8")) as {
        states?: Record<string, { skills?: string[] }>;
      };
      for (const [state, def] of Object.entries(wf.states ?? {})) {
        for (const ref of def.skills ?? []) {
          if (!ref.startsWith("?") && !shipped.has(ref)) missing.push(`${f}/${state}: ${ref}`);
        }
      }
    }
    for (const name of shipped) {
      const dir = sourceDir(REPO, name);
      for (const rel of fs.readdirSync(dir, { recursive: true }).map(String)) {
        if (!rel.endsWith(".md")) continue;
        const text = fs.readFileSync(path.join(dir, rel), "utf8");
        for (const m of text.matchAll(/Skill\("([a-z0-9-]+)"\)/g)) {
          if (!shipped.has(m[1]) && !USERS.has(m[1])) missing.push(`${name}/${rel}: ${m[1]}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("the loader counts a stack skill as present: a workflow may require one", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "wf-skills-loader-"));
    try {
      const bundled = path.join(base, "templates");
      put(path.join(bundled, "skills-stack", "zz-stack-only"), { "SKILL.md": "x\n" });
      const loader = new Loader(bundled, path.join(base, "global"), null);
      const wf = {
        states: { s: { skills: ["zz-stack-only"] } },
      } as unknown as WorkflowDefinition;
      expect(loader.validateSkillReferences(new Map([["w", wf]]))).toEqual([]);
      fs.rmSync(path.join(bundled, "skills-stack"), { recursive: true });
      expect(loader.validateSkillReferences(new Map([["w", wf]]))).toHaveLength(1);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the cpp skills split", () => {
  it("target-hxcpp ships in the stack pack and the generic selector routes cpp and native OpenFL to it, html5 to neither", () => {
    expect([...stackSkillNames(REPO)]).toContain("target-hxcpp");
    const selector = fs.readFileSync(
      path.join(REPO, "templates", "skills", "coding-skill-selector", "SKILL.md"),
      "utf8",
    );
    const lines = selector.split("\n");
    const cpp = lines.find(l => l.includes("`-cpp`"));
    expect(cpp).toContain('Skill("target-hxcpp")');
    expect(cpp).not.toContain("target-openfl-native");
    const openfl = lines.find(l => l.includes("OpenFL/lime on a NATIVE target"));
    expect(openfl).toContain('Skill("target-hxcpp")');
    expect(openfl).toContain('Skill("target-openfl-native")');
    expect(openfl).toContain("html5 only → neither");
    expect(selector).toMatch(/`hxq-write`,\s*`target-hxcpp`,\s*`target-openfl-native`/);
  });

  it("target-openfl-native no longer carries the general hxcpp text and points at target-hxcpp", () => {
    const openfl = fs.readFileSync(
      path.join(REPO, "templates", "skills-stack", "target-openfl-native", "SKILL.md"),
      "utf8",
    );
    expect(openfl).toContain("target-hxcpp");
    expect(openfl.split("\n").length).toBeLessThan(600);
  });
});

describe("the history table of shipped versions", () => {
  // The tracked table is not pinned against the tree: a rebase onto a master that edited the same skill leaves it behind
  // and `scripts/release-tree.sh` regenerates it (src/skills-history-after-master-moves.test.ts).
  it("lists a version for many skills, one `<digest> <skill>` per line", () => {
    expect(loadHistory(REPO).size).toBeGreaterThan(10);
  });

  it("is ordered by digest, so two branches adding a line do not conflict", () => {
    const lines = fs
      .readFileSync(path.join(REPO, "templates", "skills-history.txt"), "utf8")
      .split("\n")
      .filter(l => /^[0-9a-f]{64} /.test(l));
    expect(lines).toEqual([...lines].sort());
    expect(lines.length).toBeGreaterThan(29);
  });
});

/**
 * The markdown headings (ATX, outside a code fence) that one file carries twice, each as
 * `file: "<heading>" at line A and line B`. A paste that lands a copy of a section in the same file shows up here.
 */
function doubledHeadings(file: string, text: string): string[] {
  const first = new Map<string, number>();
  const found: string[] = [];
  let fence: string | undefined;
  text.split("\n").forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === undefined) fence = f[1][0];
      else if (f[1][0] === fence) fence = undefined;
      return;
    }
    if (fence !== undefined || !/^ {0,3}#{1,6}(\s|$)/.test(line)) return;
    const heading = line.trim();
    const seen = first.get(heading);
    if (seen === undefined) first.set(heading, i + 1);
    else found.push(`${file}: "${heading}" at line ${seen} and line ${i + 1}`);
  });
  return found;
}

describe("a shipped skill file carries no heading twice", () => {
  // Pasting a block into a skill once left references/ops.md with a 60-line copy of itself: `## Refactoring ops` twice,
  // 229 -> 289 lines for a one-sentence edit, and no check noticed. No shipped file repeats a heading on purpose, so
  // there is no exemption: a heading that must recur is written with a different text.
  it("holds for every .md file of templates/skills and templates/skills-stack", () => {
    const found: string[] = [];
    let files = 0;
    for (const name of shippedSkills(REPO).keys()) {
      const dir = sourceDir(REPO, name);
      for (const rel of Object.keys(hashTree(dir))) {
        if (!rel.endsWith(".md")) continue;
        files++;
        found.push(
          ...doubledHeadings(`${name}/${rel}`, fs.readFileSync(path.join(dir, rel), "utf8")),
        );
      }
    }
    expect(files).toBeGreaterThan(40);
    expect(found).toEqual([]);
  });

  it("names the file and both lines of the pasted hxq ops.md (fixture: the version of the paste)", () => {
    const text = fs.readFileSync(
      path.join(REPO, "src", "fixtures", "hxq-ops-doubled-section.md"),
      "utf8",
    );
    expect(doubledHeadings("hxq/references/ops.md", text)).toEqual([
      'hxq/references/ops.md: "## Refactoring ops (`hxq <op>` — source MUTATION, not query)" at line 3 and line 63',
    ]);
  });

  it("passes the repaired hxq ops.md, and reads a heading inside a code fence as text", () => {
    const repaired = fs.readFileSync(
      path.join(REPO, "templates", "skills-stack", "hxq", "references", "ops.md"),
      "utf8",
    );
    expect(doubledHeadings("ops.md", repaired)).toEqual([]);
    const fenced = "# A\n\n```sh\n# comment\n```\n\n```sh\n# comment\n```\n";
    expect(doubledHeadings("f.md", fenced)).toEqual([]);
    expect(doubledHeadings("f.md", "# A\ntext\n# A\n")).toEqual([
      'f.md: "# A" at line 1 and line 3',
    ]);
  });
});

describe("the hook and wf-skills on a scratch HOME, built as installed", () => {
  const BUILD = fs.mkdtempSync(path.join(os.tmpdir(), "wf-skills-build-"));
  beforeAll(() => {
    const r = spawnSync(
      process.execPath,
      [path.join(REPO, "node_modules/typescript7/bin/tsc"), "--outDir", path.join(BUILD, "build")],
      { cwd: REPO, encoding: "utf8" },
    );
    if (r.status !== 0) throw new Error(`tsc: ${r.stdout}${r.stderr}`);
    fs.cpSync(path.join(REPO, "scripts"), path.join(BUILD, "scripts"), { recursive: true });
    fs.cpSync(path.join(REPO, "hooks"), path.join(BUILD, "hooks"), { recursive: true });
    fs.copyFileSync(path.join(REPO, "package.json"), path.join(BUILD, "package.json"));
    fs.symlinkSync(path.join(REPO, "node_modules"), path.join(BUILD, "node_modules"));
  });
  afterAll(() => fs.rmSync(BUILD, { recursive: true, force: true }));

  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const PLAIN = "STOP. Call mcp__plugin_workflow_wf__start (no args) first.\n";

  /** A plugin root (the built engine plus the given templates) and a scratch HOME beside it. */
  function install(skills: Record<string, Files>, stack: Record<string, Files> = {}) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-skills-hook-")));
    dirs.push(base);
    const root = path.join(base, "plugin");
    fs.cpSync(BUILD, root, { recursive: true, verbatimSymlinks: true });
    for (const [set, of] of [
      ["skills", skills],
      ["skills-stack", stack],
    ] as const) {
      for (const [name, files] of Object.entries(of))
        put(path.join(root, "templates", set, name), files);
    }
    const home = path.join(base, "home");
    fs.mkdirSync(home);
    const env = {
      ...process.env,
      HOME: home,
      // os.homedir() reads USERPROFILE on Windows
      USERPROFILE: home,
      STATE_DIR: path.join(base, "state"),
      WF_POOL_DIR: path.join(base, "pool"),
      CLAUDE_CONFIG_DIR: path.join(base, "config"),
      CLAUDE_PLUGIN_ROOT: root,
      WORKFLOW_DIR: path.join(base, "workflows"),
    };
    delete env.CLAUDE_SKILLS_DIR;
    delete env.ZED_ENVIRONMENT;
    const hook = (): string => {
      const r = spawnSync(process.execPath, [path.join(root, "hooks", "workflow-start.mjs")], {
        input: `${JSON.stringify({ source: "startup", session_id: "c1", cwd: base })}\n`,
        env,
        encoding: "utf8",
      });
      if (r.status !== 0) throw new Error(`hook exited ${r.status}: ${r.stderr}`);
      return r.stdout;
    };
    const cli = (...args: string[]) =>
      spawnSync(shellPath(), [path.join(root, "scripts", "wf-skills"), ...args], {
        env,
        encoding: "utf8",
      });
    const skillsDir = path.join(home, ".claude", "skills");
    const ctx: SkillsContext = { root, skillsDir, stateDir: env.STATE_DIR, version: "1.0.0" };
    return { base, root, home, skills: skillsDir, env, hook, cli, ctx };
  }

  const tree = (dir: string): string[] =>
    fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : [];

  it("a fresh start copies nothing into ~/.claude/skills, prints only its usual line and links the command", () => {
    const t = install({ a: { "SKILL.md": "a\n" } }, { "lang-x": { "SKILL.md": "x\n" } });
    expect(t.hook()).toBe(PLAIN);
    expect(fs.existsSync(t.skills)).toBe(false);
    expect(fs.existsSync(path.join(t.env.STATE_DIR, MANIFEST_FILE))).toBe(false);
    expect(fs.readlinkSync(path.join(t.env.STATE_DIR, CLI_LINK))).toBe(
      path.join(t.root, "scripts", "wf-skills"),
    );
    const viaLink = spawnSync(
      shellPath(),
      [path.join(t.env.STATE_DIR, CLI_LINK), "list", "--json"],
      {
        env: t.env,
        encoding: "utf8",
      },
    );
    expect(JSON.parse(viaLink.stdout)).toEqual([
      { name: "a", shipped: true, pack: false, installed: false, state: "served" },
      { name: "lang-x", shipped: true, pack: true, installed: false, state: "served" },
    ]);
    expect(t.hook()).toBe(PLAIN);
  });

  it("an earlier release's copies: the start removes the unedited ones, keeps an edited one and learned-*, and says so once, last", () => {
    const t = install({ a: { "SKILL.md": "a\n" }, b: { "SKILL.md": "b\n" } });
    earlierRelease(t.ctx, ["a", "b"]);
    fs.appendFileSync(path.join(t.skills, "b", "SKILL.md"), "mine\n");
    put(path.join(t.skills, "learned-b"), { "SKILL.md": "lessons\n" });
    const out = t.hook();
    expect(out.startsWith(PLAIN)).toBe(true);
    expect(out).toContain("Removed the 1 unedited copy an earlier release made");
    expect(out).toContain(`${path.join(t.root, "scripts", "wf-skills")} diff b`);
    expect(fs.readdirSync(t.skills).sort()).toEqual(["b", "learned-b"]);
    expect(t.hook()).toBe(PLAIN);
  });

  it("a symlinked skills dir: the start deletes nothing there and names what it would remove, once", () => {
    const t = install({ a: { "SKILL.md": "a\n" } });
    const store = path.join(t.base, "store");
    fs.mkdirSync(store);
    earlierRelease({ ...t.ctx, skillsDir: store }, ["a"]);
    fs.mkdirSync(path.dirname(t.skills), { recursive: true });
    fs.symlinkSync(store, t.skills);
    const out = t.hook();
    expect(out).toContain(`Nothing was deleted in ${t.skills}: ${t.skills} is a symlink`);
    expect(out).toContain("load instead of the plugin's: a;");
    expect(fs.readdirSync(store)).toEqual(["a"]);
    expect(t.hook()).toBe(PLAIN);
    const dry = t.cli("migrate", "--dry-run");
    expect(dry.stdout).toContain("refused:");
    expect(dry.stdout).toContain(`would remove ${path.join(t.skills, "a")}`);
    expect(fs.readdirSync(store)).toEqual(["a"]);
  });

  it("an unwritable state dir does not fail the hook: it still prints its usual line", () => {
    const t = install({ a: { "SKILL.md": "a\n" } });
    fs.mkdirSync(t.env.STATE_DIR);
    fs.chmodSync(t.env.STATE_DIR, 0o500);
    try {
      expect(t.hook()).toBe(PLAIN);
    } finally {
      fs.chmodSync(t.env.STATE_DIR, 0o700);
    }
  });

  it("in Zed the hook tells the agent to load ide-zed: the plugin serves it", () => {
    const t = install({ a: { "SKILL.md": "a\n" } }, { "ide-zed": { "SKILL.md": "z\n" } });
    t.env.ZED_ENVIRONMENT = "1";
    const out = t.hook();
    expect(out).toContain("Then load skill ide-zed (Skill tool).");
    expect(out).not.toContain("wf-skills add");
    expect(fs.existsSync(t.skills)).toBe(false);
  });

  it("wf-skills list, diff, update and add", () => {
    const shipped = hiddenForm("---\nname: a\ndescription: Does a\n---\n\n# A\n");
    const t = install({ a: { "SKILL.md": shipped }, b: { "SKILL.md": "b\n" } });
    put(path.join(t.skills, "a"), { "SKILL.md": `${liveForm(shipped)}mine\n` });
    const list = t.cli("list").stdout;
    expect(list).toMatch(/a +default +your copy: it loads instead of the plugin's/);
    expect(list).toMatch(/b +default +served by the plugin/);
    const diff = t.cli("diff", "a").stdout;
    expect(diff).toContain("-mine");
    expect(diff).not.toContain("description");
    expect(t.cli("diff", "b").stdout).toContain("the plugin's version loads");
    const up = t.cli("update", "a", "b");
    expect(up.status).toBe(0);
    expect(fs.readdirSync(t.skills)).toEqual([]);
    const saved = fs.readdirSync(path.join(t.env.STATE_DIR, "skill-backups"));
    expect(saved).toHaveLength(1);
    expect(t.cli("diff", "nope").status).toBe(2);
    const add = t.cli("add", "b");
    expect(add.status).toBe(0);
    expect(add.stdout).toContain("nothing to install");
    expect(fs.readdirSync(t.skills)).toEqual([]);
  });

  it("wf-skills remove --dry-run changes nothing, remove leaves no unedited copy, --state removes the state and pool directories", () => {
    const t = install({ a: { "SKILL.md": "a\n" }, b: { "SKILL.md": "b\n" } });
    earlierRelease(t.ctx, ["a", "b"]);
    fs.writeFileSync(path.join(t.skills, "b", "SKILL.md"), "mine\n");
    put(path.join(t.skills, "own"), { "SKILL.md": "own\n" });
    fs.mkdirSync(t.env.WORKFLOW_DIR);
    fs.mkdirSync(path.join(t.env.WF_POOL_DIR), { recursive: true });
    fs.writeFileSync(path.join(t.env.WF_POOL_DIR, "pool.json"), "{}");
    const snapshot = () => [
      tree(t.skills),
      tree(t.env.STATE_DIR),
      tree(t.env.WF_POOL_DIR),
      tree(t.env.WORKFLOW_DIR),
    ];
    const before = snapshot();

    const dry = t.cli("remove", "--state", "--dry-run");
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain("would remove");
    expect(dry.stdout).toContain(t.env.STATE_DIR);
    expect(dry.stdout).toContain(t.env.WF_POOL_DIR);
    expect(dry.stdout).toContain(`${t.env.WORKFLOW_DIR} (empty)`);
    expect(snapshot()).toEqual(before);

    const plain = t.cli("remove");
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain(`left in place: ${t.env.STATE_DIR}`);
    expect(fs.readdirSync(t.skills).sort()).toEqual(["b", "own"]);
    expect(fs.existsSync(path.join(t.env.STATE_DIR, MANIFEST_FILE))).toBe(false);
    expect(fs.existsSync(t.env.WF_POOL_DIR)).toBe(true);

    const all = t.cli("remove", "--state");
    expect(all.status).toBe(0);
    expect(fs.existsSync(t.env.STATE_DIR)).toBe(false);
    expect(fs.existsSync(t.env.WF_POOL_DIR)).toBe(false);
    expect(fs.existsSync(t.env.WORKFLOW_DIR)).toBe(false);
    expect(fs.readdirSync(t.skills).sort()).toEqual(["b", "own"]);
  });

  it("wf-skills remove --state keeps a workflow directory that holds the user's workflows", () => {
    const t = install({ a: { "SKILL.md": "a\n" } });
    t.hook();
    fs.mkdirSync(t.env.WORKFLOW_DIR);
    fs.writeFileSync(path.join(t.env.WORKFLOW_DIR, "mine.yaml"), "name: mine\n");
    expect(t.cli("remove", "--state").status).toBe(0);
    expect(fs.existsSync(path.join(t.env.WORKFLOW_DIR, "mine.yaml"))).toBe(true);
  });

  it("wf-skills refuses a usage error and a state directory that is the home directory", () => {
    const t = install({ a: { "SKILL.md": "a\n" } });
    t.hook();
    expect(t.cli("frobnicate").status).toBe(2);
    expect(t.cli("sync").status).toBe(2);
    expect(t.cli("remove", "--bogus").status).toBe(2);
    // the scratch HOME stands in for the real one: the child's os.homedir() is this directory
    const r = spawnSync(
      shellPath(),
      [path.join(t.root, "scripts", "wf-skills"), "remove", "--state"],
      {
        env: { ...t.env, STATE_DIR: t.home },
        encoding: "utf8",
      },
    );
    expect(r.status).toBe(2);
    expect(fs.existsSync(t.home)).toBe(true);
  });
});
