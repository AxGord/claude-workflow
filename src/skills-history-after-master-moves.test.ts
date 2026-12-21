// ENG-SKILLS-HISTORY-STALE-AFTER-MASTER-MOVES: two parallel lines that edit the SAME bundled skill each merge cleanly onto
// the other, but the merged skill is a version neither line recorded, so a tracked templates/skills-history.txt pinned per
// tree went red after every master move. The release tree and the npm package regenerate the table from git history,
// so no gate needs the tracked one current and no earlier release's version is lost.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { hashTree, loadHistory, shippedSkills, treeDigest } from "./skills.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TABLE = path.join("templates", "skills-history.txt");

describe("templates/skills-history.txt after master moves", () => {
  let tmp = "";
  const outs: string[] = [];
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const o of outs.splice(0)) fs.rmSync(o, { recursive: true, force: true });
  });

  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: tmp,
      encoding: "utf8",
    });
  const copy = (rel: string): void => {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.copyFileSync(path.join(REPO, rel), path.join(tmp, rel));
  };
  const skillFile = (skill: string, file = "SKILL.md"): string =>
    path.join(tmp, "templates", "skills", skill, file);
  const write = (skill: string, text: string, file = "SKILL.md"): void => {
    fs.mkdirSync(path.dirname(skillFile(skill, file)), { recursive: true });
    fs.writeFileSync(skillFile(skill, file), text);
  };
  const body = (): string => Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n") + "\n";
  const history = (): void => {
    execFileSync("node", ["scripts/skills-history.mjs"], { cwd: tmp, stdio: "pipe" });
  };
  const digestOf = (skill: string): string => treeDigest(hashTree(path.dirname(skillFile(skill))));
  const release = (rev = "HEAD"): string => {
    const out = path.join(os.tmpdir(), `${path.basename(tmp)}-release-${outs.length}`);
    outs.push(out);
    execFileSync("sh", ["scripts/release-tree.sh", "--dir", out, "--rev", rev], {
      cwd: tmp,
      stdio: "pipe",
    });
    return out;
  };
  const missingFrom = (root: string): string[] => {
    const hist = loadHistory(root);
    return [...shippedSkills(root)]
      .filter(([name, files]) => hist.get(name)?.has(treeDigest(files)) !== true)
      .map(([name]) => name);
  };
  /** src/skills.test.ts's history block run against a tree: the gate a land runs. Restoring a per-tree digest assertion there turns it red. */
  const gate = (root: string): void => {
    const r = spawnSync(
      process.execPath,
      [
        path.join(REPO, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "src/skills.test.ts",
        "-t",
        "history table of shipped versions",
        "--maxWorkers",
        "1",
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        env: { ...process.env, WF_HISTORY_ROOT: root, WF_THREADS: "" },
      },
    );
    expect(r.stdout + r.stderr).toMatch(/2 passed/);
    expect(r.status).toBe(0);
  };
  /**
   * A repo of its own on master: the real release, history and skill-form scripts, the real tracked table (so the new
   * digests land far apart in it as they do in the repo), a one-module source tree tsc builds (`types: ["node"]`:
   * no other source file pulls the node types in), and the named skills.
   */
  const scaffold = (skills: readonly string[]): void => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-hist-")));
    for (const f of ["release-tree.sh", "skills-history.mjs", "skill-form.mjs", "skill-form.d.mts"])
      copy(`scripts/${f}`);
    for (const f of ["package.json", "src/skills.ts", TABLE]) copy(f);
    fs.writeFileSync(path.join(tmp, "src", "index.ts"), "export {};\n");
    fs.writeFileSync(
      path.join(tmp, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "Node16",
          moduleResolution: "Node16",
          outDir: "build",
          rootDir: "src",
          strict: true,
          skipLibCheck: true,
          types: ["node"],
        },
        include: ["src/**/*"],
      }),
    );
    fs.symlinkSync(path.join(REPO, "node_modules"), path.join(tmp, "node_modules"));
    // history() needs build/skills.js
    fs.symlinkSync(path.join(REPO, "build"), path.join(tmp, "build"));
    fs.writeFileSync(path.join(tmp, ".gitignore"), "node_modules\nbuild\n");
    for (const s of skills) write(s, body());
    git("init", "-q", "-b", "master");
    git("add", "-A");
    git("commit", "-qm", "base");
  };

  // `recorded`: each line also ran `npm run skills:history` (the old rule); not recorded: the lines never touch the table.
  it.each([true, false])(
    "the release tree holds every shipped skill version after a line editing one skill file is rebased onto a master that edited another file of the same skill (lines recorded: %s)",
    recorded => {
      scaffold(["alpha"]);
      const maybeHistory = (): void => {
        if (recorded) history();
      };
      // Line A edits the top of SKILL.md.
      git("checkout", "-qb", "line-a");
      write("alpha", `line A\n${body()}`);
      maybeHistory();
      git("commit", "-qam", "A");

      // Line B, parallel, adds another file to the same skill; it lands first.
      git("checkout", "-q", "master");
      git("checkout", "-qb", "line-b");
      write("alpha", "extra\n", "extra.md");
      maybeHistory();
      git("add", "-A");
      git("commit", "-qm", "B");
      git("checkout", "-q", "master");
      git("merge", "-q", "--ff-only", "line-b");

      // The land rebases A onto the moved master; the rebase applies cleanly.
      git("checkout", "-q", "line-a");
      git("rebase", "master");
      // The merged skill is a version no line recorded: the tracked table is behind, as it always was after a master move.
      expect(missingFrom(tmp)).toEqual(["alpha"]);
      gate(tmp);

      // The release regenerates the table from the commit's history.
      const out = release();
      expect(missingFrom(out)).toEqual([]);
      // and keeps what the tracked table held.
      const tracked = fs
        .readFileSync(path.join(tmp, TABLE), "utf8")
        .split("\n")
        .filter(l => /^[0-9a-f]{64} /.test(l));
      const released = new Set(fs.readFileSync(path.join(out, TABLE), "utf8").split("\n"));
      expect(tracked.filter(l => !released.has(l))).toEqual([]);
    },
    120_000,
  );

  // The two lines edit different skills and never touch the tracked table: whichever lands first, the other's rebase leaves
  // the table as master has it and the release is complete.
  it.each([
    ["line-a", "line-b"],
    ["line-b", "line-a"],
  ])(
    "two lines editing different bundled skills land %s first, %s second, with the tracked table unchanged and a complete release",
    (first, second) => {
      scaffold(["alpha", "beta"]);
      const base = fs.readFileSync(path.join(tmp, TABLE), "utf8");
      const edit: Record<string, () => void> = {
        "line-a": () => write("alpha", `line A\n${body()}`),
        "line-b": () => write("beta", `line B\n${body()}`),
      };
      for (const line of ["line-a", "line-b"]) {
        git("checkout", "-q", "master");
        git("checkout", "-qb", line);
        edit[line]?.();
        git("commit", "-qam", line);
      }
      git("checkout", "-q", "master");
      git("merge", "-q", "--ff-only", first);
      git("checkout", "-q", second);
      git("rebase", "master");
      git("checkout", "-q", "master");
      git("merge", "-q", "--ff-only", second);

      expect(fs.readFileSync(path.join(tmp, TABLE), "utf8")).toBe(base);
      gate(tmp);
      expect(missingFrom(release())).toEqual([]);
    },
    120_000,
  );

  it("a version an earlier release shipped stays in the next release's table although master never recorded it", () => {
    scaffold(["alpha"]);
    write("alpha", `release A\n${body()}`);
    git("commit", "-qam", "A");
    const shippedByA = digestOf("alpha");
    expect(missingFrom(release())).toEqual([]);
    write("alpha", `release B\n${body()}`);
    git("commit", "-qam", "B");
    const out = release();
    const lines = new Set(fs.readFileSync(path.join(out, TABLE), "utf8").split("\n"));
    expect(lines.has(`${shippedByA} alpha`)).toBe(true);
    expect(lines.has(`${digestOf("alpha")} alpha`)).toBe(true);
    // the tracked table never listed A's version: only the git history carries it
    expect(fs.readFileSync(path.join(tmp, TABLE), "utf8")).not.toContain(shippedByA);
  }, 120_000);

  it("a release of a revision whose own generator predates the history flags still gets the complete table", () => {
    scaffold(["alpha"]);
    // The generator as that revision committed it: it knows no `--root` or `--git-root` and would fail in an archive.
    fs.writeFileSync(path.join(tmp, "scripts", "skills-history.mjs"), "process.exit(3);\n");
    git("commit", "-qam", "old generator");
    // The checkout being released from carries the current generator (the next commit restores it too).
    copy("scripts/skills-history.mjs");
    write("alpha", `later\n${body()}`);
    git("commit", "-qam", "later");
    const old = release("HEAD^");
    expect(missingFrom(old)).toEqual([]);
    expect(fs.readFileSync(path.join(old, TABLE), "utf8")).toContain(" alpha");
  }, 120_000);

  it("the release commit carries the regenerated table", () => {
    scaffold(["beta"]);
    fs.writeFileSync(path.join(tmp, TABLE), `${"a".repeat(64)} old-skill\n`);
    git("commit", "-qam", "table");
    const commit = execFileSync(
      "sh",
      ["scripts/release-tree.sh", "--commit", "--rev", "HEAD", "--message", "m"],
      {
        cwd: tmp,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const table = git("show", `${commit}:${TABLE.split(path.sep).join("/")}`);
    expect(table).toMatch(/^[0-9a-f]{64} beta$/m);
    expect(table).toContain(`${"a".repeat(64)} old-skill`);
  }, 120_000);

  it("publish.yml records the skill versions from git history before the npm package is made, and the table it writes holds them", () => {
    const wf = parse(
      fs.readFileSync(path.join(REPO, ".github", "workflows", "publish.yml"), "utf8"),
    ) as {
      jobs: { publish: { steps: { name?: string; run?: string }[] } };
    };
    const steps = wf.jobs.publish.steps;
    const record = steps.findIndex(s => s.name === "Record the bundled skill versions");
    const publish = steps.findIndex(s => s.run?.includes("npm publish") === true);
    expect(record).toBeGreaterThan(-1);
    expect(record).toBeLessThan(publish);
    const cmd = steps[record]?.run ?? "";
    expect(cmd).toContain("scripts/skills-history.mjs --from-git");

    scaffold(["alpha"]);
    write("alpha", `release A\n${body()}`);
    git("commit", "-qam", "A");
    const old = digestOf("alpha");
    write("alpha", `release B\n${body()}`);
    git("commit", "-qam", "B");
    execFileSync("sh", ["-c", cmd], { cwd: tmp, stdio: "pipe" });
    // The package is made from the checked-out `templates/`: the table inside the archive is what npm users get.
    const dest = path.join(tmp, "..", `${path.basename(tmp)}-pack`);
    outs.push(dest);
    fs.mkdirSync(dest);
    const packed = JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dest], {
        cwd: tmp,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        shell: process.platform === "win32",
      }),
    ) as { filename: string }[];
    const archive = execFileSync(
      "tar",
      ["-xzOf", path.join(dest, packed[0]?.filename ?? ""), "package/templates/skills-history.txt"],
      {
        encoding: "utf8",
      },
    );
    const lines = new Set(archive.split("\n"));
    expect(lines.has(`${old} alpha`)).toBe(true);
    expect(lines.has(`${digestOf("alpha")} alpha`)).toBe(true);
  }, 120_000);
});
