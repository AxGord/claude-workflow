import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = readFileSync(join(__dirname, "..", "scripts", "check-skill-sync.sh"), "utf8");
const form = readFileSync(join(__dirname, "..", "scripts", "skill-form.mjs"), "utf8");
const LIVE = "---\nname: h\ndescription: Does h\n---\n\n# H\n";
const HIDDEN = "---\nname: h\nuser-invocable: false\n---\n\nDoes h\n\n# H\n";

let tmp: string;
let repo: string;
let live: string;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
    },
  );

const write = (dir: string, text: string): void => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), text);
};

const run = (cwd: string): { code: number; out: string } => {
  const r = spawnSync("sh", [join(cwd, "scripts", "check-skill-sync.sh")], {
    env: { PATH: process.env.PATH, HOME: tmp, CLAUDE_SKILLS_DIR: live },
    encoding: "utf8",
  });
  return { code: r.status ?? -1, out: r.stdout + r.stderr };
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  repo = join(tmp, "repo");
  live = join(tmp, "live");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  writeFileSync(join(repo, "scripts", "check-skill-sync.sh"), script);
  writeFileSync(join(repo, "scripts", "skill-form.mjs"), form);
  write(join(repo, "templates", "skills", "a"), "v1\n");
  write(join(live, "a"), "v1\n");
  git(repo, "init", "-q", "-b", "master");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
});

afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("check-skill-sync.sh", () => {
  it("passes when bundled equals live", () => {
    expect(run(repo).code).toBe(0);
  });

  it("fails on drift in the main checkout", () => {
    write(join(repo, "templates", "skills", "a"), "v2\n");
    const r = run(repo);
    expect(r.code).toBe(1);
    expect(r.out).toContain("DRIFT: a");
  });

  describe("task worktree on an eng/* branch", () => {
    let wt: string;
    beforeEach(() => {
      wt = join(tmp, "wt");
      git(repo, "worktree", "add", "-q", wt, "-b", "eng/x", "master");
    });

    it("accepts a bundled skill ahead of live (live equals master)", () => {
      write(join(wt, "templates", "skills", "a"), "v2\n");
      const r = run(wt);
      expect(r.code).toBe(0);
      expect(r.out).toContain("ahead of live");
    });

    it("still fails when live is ahead of master's bundled", () => {
      write(join(live, "a"), "v3\n");
      write(join(wt, "templates", "skills", "a"), "v2\n");
      expect(run(wt).code).toBe(1);
    });

    it("still fails when live is ahead and the branch is untouched", () => {
      write(join(live, "a"), "v3\n");
      expect(run(wt).code).toBe(1);
    });
  });

  it("a stack skill (templates/skills-stack) is checked against live like a default one", () => {
    write(join(repo, "templates", "skills-stack", "s"), "s1\n");
    write(join(live, "s"), "s1\n");
    expect(run(repo).code).toBe(0);
    write(join(repo, "templates", "skills-stack", "s"), "s2\n");
    const r = run(repo);
    expect(r.code).toBe(1);
    expect(r.out).toContain("DRIFT: s");
    // the way back names the set the skill sits in, not templates/skills
    expect(r.out).toContain('templates/skills-stack/s"');
    expect(r.out).not.toContain('templates/skills/s"');
  });

  it("a hidden bundled SKILL.md is compared in the live form: equal to a live copy with its description, drift on any other change", () => {
    write(join(repo, "templates", "skills", "h"), HIDDEN);
    write(join(live, "h"), LIVE);
    expect(run(repo).code).toBe(0);
    write(join(live, "h"), LIVE.replace("Does h", "Does h now"));
    const r = run(repo);
    expect(r.code).toBe(1);
    expect(r.out).toContain("DRIFT: h");
    expect(r.out).toContain(`skill-form.mjs" hide "${join(live, "h")}"`);
    // the way back the script prints, run: the bundled side takes the live text in the hidden form
    execFileSync("node", [
      join(repo, "scripts", "skill-form.mjs"),
      "hide",
      join(live, "h"),
      join(repo, "templates", "skills", "h"),
    ]);
    expect(readFileSync(join(repo, "templates", "skills", "h", "SKILL.md"), "utf8")).toBe(
      HIDDEN.replace("Does h", "Does h now"),
    );
    expect(run(repo).code).toBe(0);
  });

  it("a branch that hides a bundled skill is not drift in a task worktree: live equals master's copy in the live form", () => {
    write(join(repo, "templates", "skills", "h"), LIVE);
    write(join(live, "h"), LIVE);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "h");
    const wt = join(tmp, "wt4");
    git(repo, "worktree", "add", "-q", wt, "-b", "eng/hide", "master");
    write(join(wt, "templates", "skills", "h"), HIDDEN.replace("# H", "# H, edited"));
    const r = run(wt);
    expect(r.code).toBe(0);
    expect(r.out).toContain("h is ahead of live");
  });

  it("a skill moved from the default set to the pack is not drift in a task worktree", () => {
    const wt = join(tmp, "wt3");
    git(repo, "worktree", "add", "-q", wt, "-b", "eng/move", "master");
    mkdirSync(join(wt, "templates", "skills-stack"), { recursive: true });
    git(wt, "mv", "templates/skills/a", "templates/skills-stack/a");
    expect(run(wt).code).toBe(0);
  });

  it("does not relax on a linked worktree of another branch name", () => {
    const wt = join(tmp, "wt2");
    git(repo, "worktree", "add", "-q", wt, "-b", "feature/x", "master");
    write(join(wt, "templates", "skills", "a"), "v2\n");
    expect(run(wt).code).toBe(1);
  });
});

describe("sync-live-skills.sh", () => {
  const sync = readFileSync(join(__dirname, "..", "scripts", "sync-live-skills.sh"), "utf8");
  let before: string;

  const land = (): { code: number; out: string } => {
    const merged = git(repo, "rev-parse", "HEAD").trim();
    const r = spawnSync("sh", [join(repo, "scripts", "sync-live-skills.sh"), before, merged], {
      env: { PATH: process.env.PATH, HOME: tmp, CLAUDE_SKILLS_DIR: live },
      encoding: "utf8",
    });
    return { code: r.status ?? -1, out: r.stdout + r.stderr };
  };
  const commit = (): void => {
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "change");
  };
  const read = (dir: string): string => readFileSync(join(dir, "SKILL.md"), "utf8");

  beforeEach(() => {
    writeFileSync(join(repo, "scripts", "sync-live-skills.sh"), sync);
    writeFileSync(join(repo, "scripts", "skill-form.mjs"), form);
    write(join(repo, "templates", "skills", "b"), "b1\n");
    write(join(live, "b"), "b1\n");
    commit();
    before = git(repo, "rev-parse", "HEAD").trim();
  });

  it("syncs a changed skill, names it, leaves an unchanged one", () => {
    write(join(repo, "templates", "skills", "a"), "v2\n");
    commit();
    const r = land();
    expect(r.code).toBe(0);
    expect(r.out).toContain("synced live skill: a");
    expect(r.out).not.toContain("skill: b");
    expect(read(join(live, "a"))).toBe("v2\n");
    expect(read(join(live, "b"))).toBe("b1\n");
  });

  it("syncs a skill moved into the stack pack with a change, from its new place, against its old pre-merge copy", () => {
    mkdirSync(join(repo, "templates", "skills-stack"), { recursive: true });
    git(repo, "mv", "templates/skills/b", "templates/skills-stack/b");
    write(join(repo, "templates", "skills-stack", "b"), "b2\n");
    commit();
    const r = land();
    expect(r.out).toContain("synced live skill: b");
    expect(read(join(live, "b"))).toBe("b2\n");
  });

  it("writes a hidden bundled skill into live in the live form, against its pre-merge copy in the live form", () => {
    write(join(repo, "templates", "skills", "h"), LIVE);
    write(join(live, "h"), LIVE);
    commit();
    before = git(repo, "rev-parse", "HEAD").trim();
    write(join(repo, "templates", "skills", "h"), HIDDEN.replace("# H", "# H, edited"));
    commit();
    const r = land();
    expect(r.out).toContain("synced live skill: h");
    expect(read(join(live, "h"))).toBe(LIVE.replace("# H", "# H, edited"));
  });

  it("skips a skill listed in .skillsyncignore", () => {
    writeFileSync(join(repo, ".skillsyncignore"), "a\n");
    write(join(repo, "templates", "skills", "a"), "v2\n");
    commit();
    const r = land();
    expect(r.out).not.toContain("synced");
    expect(read(join(live, "a"))).toBe("v1\n");
  });

  it("does not overwrite a live copy edited since the pre-merge state", () => {
    write(join(live, "a"), "mine\n");
    write(join(repo, "templates", "skills", "a"), "v2\n");
    commit();
    const r = land();
    expect(r.code).toBe(0);
    expect(r.out).toContain("WARNING");
    expect(r.out).toContain(`skill-form.mjs" live "${join(repo, "templates", "skills", "a")}"`);
    expect(r.out).toContain(".skillsyncignore");
    expect(read(join(live, "a"))).toBe("mine\n");
  });

  it("does not delete the live copy of a skill the merge deleted", () => {
    git(repo, "rm", "-rq", "templates/skills/a");
    commit();
    const r = land();
    expect(r.code).toBe(0);
    expect(read(join(live, "a"))).toBe("v1\n");
  });

  it("does nothing without a live skills dir", () => {
    write(join(repo, "templates", "skills", "a"), "v2\n");
    commit();
    rmSync(live, { recursive: true, force: true });
    const r = land();
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
  });
});
