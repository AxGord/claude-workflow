import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The plugin-cli mode runs the real `claude` binary (install commands and two `-p` runs against a loopback stand-in
// for the model): only where the binary is on PATH.
const HAS_CLAUDE = spawnSync("claude", ["--version"], { stdio: "ignore" }).status === 0;

// ENG-WIN-RELEASE: the node driver of the fresh-install smoke (scripts/smoke-fresh-mcp.mjs) walks an installed plugin
// tree with no jq and no sh on PATH: a project master.yaml with `extends: entry`, the SessionStart hook, a session
// suspended by the SessionEnd hook and resumed by a new server, and the trust gate's ask / deny. Each mode runs here
// against a release tree (the HEAD commit's, what the `release` branch carries) and must report PASS; with the code it
// walks removed it must report FAIL, so a green step is a measurement.
const ROOT = join(import.meta.dirname, "..");
const DRIVER = join(ROOT, "scripts", "smoke-fresh-mcp.mjs");
// It waits on a release-tree build, which a loaded host slows several-fold.
const RELEASE_BUILD_MS = 360_000;

describe.skipIf(process.platform === "win32")("the fresh-install smoke's node-side modes", () => {
  const scratch = mkdtempSync(join(tmpdir(), "wf-smoke-modes-"));
  const plugin = join(scratch, "plugin");

  beforeAll(() => {
    execFileSync("sh", [join(ROOT, "scripts", "release-tree.sh"), "--dir", plugin], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    symlinkSync(join(ROOT, "node_modules"), join(plugin, "node_modules"));
  }, RELEASE_BUILD_MS);
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  /** The `STEP <name> <PASS|FAIL> <reason>` lines of one driver mode, on a clean environment. */
  function drive(
    mode: string,
    searchPath = process.env["PATH"] ?? "",
  ): { name: string; verdict: string; reason: string }[] {
    const home = mkdtempSync(join(scratch, "home-"));
    const project = mkdtempSync(join(scratch, "project-"));
    const r = spawnSync(
      process.execPath,
      [DRIVER, mode, plugin, project, home, String(40_000 + Math.floor(Math.random() * 20_000))],
      {
        env: { PATH: searchPath, HOME: home, TMPDIR: tmpdir() },
        encoding: "utf8",
        timeout: 300_000,
      },
    );
    expect(r.status, r.stderr).toBe(0);
    return r.stdout
      .split("\n")
      .filter(l => l.startsWith("STEP "))
      .map(l => {
        const [, name = "", verdict = "", ...reason] = l.split(" ");
        return { name, verdict, reason: reason.join(" ") };
      });
  }

  /** Run `mode` with `file` of the plugin tree changed by `change` (its original text is restored after). */
  function without(file: string, change: (text: string) => string, mode: string) {
    const path = join(plugin, file);
    const original = readFileSync(path, "utf8");
    const changed = change(original);
    expect(changed, `${file} was not changed: the pin cuts nothing`).not.toBe(original);
    writeFileSync(path, changed);
    try {
      return drive(mode);
    } finally {
      writeFileSync(path, original);
    }
  }

  it("entry-master: a project master.yaml with `extends: entry` overrides the bundled entry workflow", () => {
    const steps = drive("entry-master");
    expect(steps.map(s => [s.name, s.verdict])).toEqual([["master-yaml-extends-entry", "PASS"]]);
  });

  it("entry-master fails once the old workflow name is no longer an alias of entry", () => {
    const steps = without(
      "build/entry-alias.js",
      t => t.replace("if (name !== LEGACY_ENTRY_WORKFLOW)", "if (true)"),
      "entry-master",
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]?.verdict).toBe("FAIL");
  });

  it("lifecycle: SessionStart fires, SessionEnd suspends a session and a new server resumes it", () => {
    const steps = drive("lifecycle");
    expect(steps.map(s => [s.name, s.verdict])).toEqual([
      ["hook-session-start", "PASS"],
      ["pause-resume", "PASS"],
    ]);
  });

  it("lifecycle fails when the SessionEnd hook suspends nothing", () => {
    const steps = without("hooks/workflow-cleanup.mjs", () => "// removed\n", "lifecycle");
    expect(steps.find(s => s.name === "pause-resume")?.verdict).toBe("FAIL");
    expect(steps.find(s => s.name === "pause-resume")?.reason).toContain("did not suspend");
  });

  it("trust-gate: a write into the global workflows directory is asked under trust_gate: ask and denied by default", () => {
    const steps = drive("trust-gate");
    expect(steps.map(s => [s.name, s.verdict])).toEqual([["trust-gate-path-forms", "PASS"]]);
  });

  it("plugin-cli fails, naming the missing binary, where claude is not installed", () => {
    // PATH holds node only; HOME (a temp directory) has no ~/.local/bin/claude
    const steps = drive("plugin-cli", dirname(process.execPath));
    expect(steps.map(s => s.verdict)).toEqual(["FAIL", "FAIL", "FAIL", "FAIL"]);
    expect(steps[0]?.reason).toContain("claude is not installed");
    expect(steps[1]?.reason).toContain("did not complete");
  });

  // Claude Code itself, started against a loopback stand-in for the model: no credentials, no model call.
  describe.skipIf(!HAS_CLAUDE)("with the claude CLI", () => {
    const names = [
      "plugin-cli-install",
      "plugin-skills-no-copy",
      "plugin-skill-bare-name",
      "plugin-skill-absent-disabled",
    ];
    const verdicts = (steps: { name: string; verdict: string }[]) =>
      steps.map(s => [s.name, s.verdict]);

    it("plugin-cli: the plugin installs into one project; Skill(wf-yaml-authoring) loads there and is unknown in another", () => {
      const steps = drive("plugin-cli");
      expect(verdicts(steps), JSON.stringify(steps)).toEqual(names.map(n => [n, "PASS"]));
      expect(steps[2]?.reason).toContain("Launching skill: wf-yaml-authoring");
      expect(steps[3]?.reason).toContain("Unknown skill");
    }, 400_000);

    it("plugin-cli fails when a bundled skill declares another name than its directory", () => {
      const steps = without(
        "templates/skills/wf-yaml-authoring/SKILL.md",
        t => t.replace(/^name:\s*wf-yaml-authoring\s*$/m, "name: namespaced-wf-yaml-authoring"),
        "plugin-cli",
      );
      expect(steps.find(s => s.name === "plugin-skills-no-copy")?.verdict).toBe("FAIL");
    }, 400_000);

    it("plugin-cli fails in the runtime check when the plugin lists no skill directory", () => {
      const steps = without(
        ".claude-plugin/plugin.json",
        t => t.replace(/"skills":\s*\[[^\]]*\]/, '"skills": []'),
        "plugin-cli",
      );
      expect(steps.find(s => s.name === "plugin-skill-bare-name")?.verdict).toBe("FAIL");
    }, 400_000);
  });

  it("trust-gate fails when the gate stops deciding", () => {
    const gate = join(plugin, "build", "trust-write-gate-hook.js");
    renameSync(gate, `${gate}.off`);
    try {
      const steps = drive("trust-gate");
      expect(steps).toHaveLength(1);
      expect(steps[0]?.verdict).toBe("FAIL");
    } finally {
      renameSync(`${gate}.off`, gate);
    }
  });
});
