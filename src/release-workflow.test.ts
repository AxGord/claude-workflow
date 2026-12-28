// ENG-RELEASE-WORKFLOW: .claude/workflows/release.yaml and scripts/release.mjs, run for real against a throwaway
// checkout with a bare origin, a fake `npm` and a fake `gh`: the refusals before anything is made, the way to the
// user's wait, `stop` there, and a release with a land in the middle of the wait and a red publish run.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine.js";
import { Executor } from "./executor.js";
import { Loader } from "./loader.js";
import { Pool } from "./pool.js";
import { cleanupDir, InMemoryStorage } from "./test-helpers.js";
import { hashContent, TrustStore } from "./trust.js";

const root = resolve(__dirname, "..");
const SUMMARY = `What a user meets since 0.4.0.\n\n- **Releases.** ${"A workflow cuts them. ".repeat(12)}`;

// `gh`, as far as the steps ask it. $FAKE/scenario is the verdict of the publish run; a green one also does what
// publish.yml does to origin: the branch `release` and the tag, one commit above master with build/ in it.
const FAKE_GH = `#!/bin/sh
cd "$FAKE" || exit 9
printf '%s\\n' "$*" >> gh.log
verdict=$(cat scenario 2>/dev/null || echo success)
publish() {
  git -C origin.git rev-parse -q --verify refs/tags/v0.5.0 >/dev/null && return
  export GIT_INDEX_FILE="$FAKE/index" GIT_AUTHOR_NAME=p GIT_AUTHOR_EMAIL=p@x GIT_COMMITTER_NAME=p GIT_COMMITTER_EMAIL=p@x
  git -C origin.git read-tree "$1"
  blob=$(echo built | git -C origin.git hash-object -w --stdin)
  git -C origin.git update-index --add --cacheinfo "100644,$blob,build/index.js"
  built=$(git -C origin.git commit-tree -p "$1" -m build "$(git -C origin.git write-tree)")
  git -C origin.git update-ref refs/heads/release "$built"
  git -C origin.git update-ref refs/tags/v0.5.0 "$built"
}
case "$*" in
  *ci.yml/runs*) echo "1 completed $(cat ci 2>/dev/null || echo success)" ;;
  *publish.yml/runs*)
    sha=\${2#*head_sha=}; sha=\${sha%%&*}
    [ "$verdict" = success ] && publish "$sha"
    status=completed
    [ -f rerunning ] && { status=queued; rm rerunning; }
    echo "{\\"workflow_runs\\":[{\\"id\\":7,\\"status\\":\\"$status\\",\\"conclusion\\":\\"$verdict\\"}]}" ;;
  *runs/7/jobs*) echo '{"jobs":[{"name":"publish","conclusion":"failure","steps":[{"name":"Publish to npm","conclusion":"failure"}]}]}' ;;
  "run rerun"*) echo success > scenario; : > rerunning ;;
  "release view"*) git -C origin.git rev-parse -q --verify refs/tags/v0.5.0 >/dev/null ;;
  *) echo "fake gh: $*" >&2; exit 2 ;;
esac
`;

const FAKE_NPM = `#!/bin/sh
[ -f "$FAKE/npm-down" ] && { echo "npm error network" >&2; exit 1; }
if git -C "$FAKE/origin.git" rev-parse -q --verify refs/tags/v0.5.0 >/dev/null; then echo '["0.4.0","0.5.0"]'; else cat "$FAKE/npm.json"; fi
`;

// All a step may run besides the two fakes. No npm and no gh of the host: a step that misses a fake fails, it
// does not reach the registry or GitHub.
const TOOLS = [
  "awk",
  "cat",
  "date",
  "env",
  "git",
  "grep",
  "mkdir",
  "mv",
  "ps",
  "rm",
  "sh",
  "sleep",
  "tail",
  "tr",
];

function hostTool(name: string): string {
  const found = (process.env["PATH"] ?? "")
    .split(delimiter)
    .map(dir => join(dir, name))
    .find(path => existsSync(path));
  if (!found) throw new Error(`no ${name} on PATH`);
  return found;
}

let fake: string;
let repo: string;
let stderrs: string[];

// Keeps every exec step's stderr: a step may go on past a tool the PATH above lacks.
class RecordingExecutor extends Executor {
  override async execute(...args: Parameters<Executor["execute"]>) {
    const result = await super.execute(...args);
    stderrs.push(result.stderr ?? "");
    return result;
  }
}

// `process.env` is changed key by key and every child gets it by name: replacing the object leaves node 24
// giving a child without `env` the environment from before the replacement.
function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], { env: process.env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
const put = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const read = (file: string): string => readFileSync(join(repo, file), "utf8");
const land = (line: string): void => {
  writeFileSync(
    join(repo, "CHANGELOG.md"),
    read("CHANGELOG.md").replace("## Unreleased\n\n", `## Unreleased\n\n- ${line}\n`),
  );
  git(repo, "commit", "-qam", line);
};

beforeEach(() => {
  // The fixture, the release commit and the merge all run `git commit`: a clean host (check:ci) has no identity.
  for (const who of ["AUTHOR", "COMMITTER"]) {
    vi.stubEnv(`GIT_${who}_NAME`, "t");
    vi.stubEnv(`GIT_${who}_EMAIL`, "t@example.com");
  }
  stderrs = [];
  fake = mkdtempSync(join(tmpdir(), "wf-release-"));
  repo = join(fake, "work", "engine");
  const bin = join(fake, "bin");
  for (const [name, body] of [
    ["gh", FAKE_GH],
    ["npm", FAKE_NPM],
  ] as const) {
    put(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  writeFileSync(join(fake, "npm.json"), '["0.3.0","0.4.0"]');
  const tools = join(fake, "tools");
  mkdirSync(tools);
  // Windows runs none of these tests, and makes no symlink without a privilege.
  if (process.platform !== "win32") {
    symlinkSync(process.execPath, join(tools, "node"));
    for (const name of TOOLS) symlinkSync(hostTool(name), join(tools, name));
  }

  const version = "0.4.0";
  const name = "claude-mcp-workflow";
  const repository = { type: "git", url: "https://github.com/AxGord/claude-workflow.git" };
  put(join(repo, "package.json"), json({ name, version, repository }));
  put(
    join(repo, "package-lock.json"),
    json({ name, version, packages: { "": { name, version } } }),
  );
  put(join(repo, ".claude-plugin/plugin.json"), json({ name: "workflow", version }));
  put(join(repo, ".claude-plugin/marketplace.json"), json({ plugins: [{ version }] }));
  put(
    join(repo, "CHANGELOG.md"),
    "# Changelog\n\n## Unreleased\n\n- first entry\n\n## 0.4.0 - 2026-01-01\n\nold\n",
  );
  put(join(repo, ".gitignore"), ".claude/*\n!.claude/workflows/\nnode_modules\n");
  for (const file of ["release.mjs", "release-notes.sh", "ci-green.sh"]) {
    mkdirSync(join(repo, "scripts"), { recursive: true });
    copyFileSync(join(root, "scripts", file), join(repo, "scripts", file));
  }
  put(join(repo, "scripts/check-leased.sh"), "#!/bin/sh\necho checked\n");
  chmodSync(join(repo, "scripts/check-leased.sh"), 0o755);
  put(
    join(repo, ".claude/workflows/release.yaml"),
    readFileSync(join(root, ".claude/workflows/release.yaml"), "utf8"),
  );
  git(fake, "init", "-q", "--bare", "-b", "master", "origin.git");
  git(repo, "init", "-q", "-b", "master");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", join(fake, "origin.git"));
  git(repo, "push", "-q", "origin", "master");

  vi.stubEnv("PATH", `${bin}${delimiter}${tools}`);
  vi.stubEnv("FAKE", fake);
  vi.stubEnv("RELEASE_POLL", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  cleanupDir(fake);
});

const step = (...args: string[]) =>
  spawnSync(process.execPath, ["scripts/release.mjs", ...args], {
    cwd: repo,
    env: process.env,
    encoding: "utf8",
  });

describe.skipIf(process.platform === "win32")("release.mjs preflight", () => {
  const refused = (version: string, saying: string): void => {
    const r = step("preflight", version);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stderr).toContain(saying);
  };

  it("leaves a step no npm and no gh once the fakes are gone", () => {
    cleanupDir(join(fake, "bin"));
    const r = spawnSync("sh", ["-c", "command -v npm; command -v gh"], {
      env: process.env,
      encoding: "utf8",
    });
    expect(r.error).toBeUndefined();
    expect(r.stdout).toBe("");
  });

  it("passes on a clean master equal to origin, printing its commit and the entries", () => {
    const entries = join(fake, "entries.md");
    const r = step("preflight", "0.5.0", "--entries", entries);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(git(repo, "rev-parse", "HEAD"));
    expect(readFileSync(entries, "utf8")).toBe("- first entry\n");
  });

  it("refuses a version of another form, an old one and one npm has", () => {
    refused("0.5", "not a version of the form 1.2.3");
    refused("0.4.0", "not newer than 0.4.0");
    writeFileSync(join(fake, "npm.json"), '["0.4.0","0.5.0"]');
    refused("0.5.0", "npm already has claude-mcp-workflow@0.5.0");
    writeFileSync(join(fake, "npm-down"), "");
    refused("0.5.0", "npm did not answer");
  });

  it("refuses a version whose tag exists, on origin or here", () => {
    git(repo, "tag", "v0.5.0");
    refused("0.5.0", "the tag v0.5.0 exists here");
    git(repo, "push", "-q", "origin", "v0.5.0");
    refused("0.5.0", "origin already has the tag v0.5.0");
  });

  it("refuses another branch, a dirty tree, and a master that is not origin's", () => {
    git(repo, "checkout", "-qb", "other");
    refused("0.5.0", "check out master");
    git(repo, "checkout", "-q", "master");
    writeFileSync(join(repo, "package.json"), `${read("package.json")}\n`);
    refused("0.5.0", "uncommitted changes");
    git(repo, "checkout", "-q", "package.json");
    land("unpushed");
    refused("0.5.0", "1 ahead of and 0 behind origin/master: push it first");
    git(repo, "push", "-q", "origin", "master");
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    refused("0.5.0", "0 ahead of and 1 behind origin/master: pull it first");
  });

  it("refuses a CHANGELOG with nothing to release", () => {
    writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n\n## Unreleased\n\n## 0.4.0\n\nold\n");
    git(repo, "commit", "-qam", "empty");
    git(repo, "push", "-q", "origin", "master");
    refused("0.5.0", "nothing under `## Unreleased`");
  });

  it("reads a queue line's version from its id and refuses an id without one", () => {
    expect(step("line", "ENG-RELEASE-0-5-0").stdout.trim()).toBe("0.5.0");
    expect(step("line", "ENG-RELEASE").status).toBe(1);
  });

  it("refuses a push once origin moved past the release commit's base", () => {
    const base = git(repo, "rev-parse", "HEAD");
    put(join(fake, "summary.md"), SUMMARY);
    const made = step("commit", "0.5.0", "--base", base, "--summary", join(fake, "summary.md"));
    expect(made.status, made.stderr).toBe(0);
    const commit = String(made.stdout.split("\n")[0]);
    land("someone else");
    git(repo, "push", "-q", "origin", "master");
    const r = step("push", "0.5.0", "--commit", commit, "--base", base);
    expect(r.status).toBe(10);
    expect(r.stderr).toContain("nothing was pushed");
  });

  it("refuses a summary that is too short or brings its own heading", () => {
    const base = git(repo, "rev-parse", "HEAD");
    for (const [text, saying] of [
      ["short", "under 200"],
      [`### Own\n\n${SUMMARY}`, "heading"],
    ] as const) {
      put(join(fake, "summary.md"), text);
      const r = step("commit", "0.5.0", "--base", base, "--summary", join(fake, "summary.md"));
      expect(r.status).toBe(10);
      expect(r.stderr).toContain(saying);
    }
  });
});

describe.skipIf(process.platform === "win32")("release.yaml", () => {
  async function begun() {
    const workflow = join(repo, ".claude/workflows/release.yaml");
    const trust = new TrustStore(join(fake, "trusted.json"));
    trust.add(hashContent(readFileSync(workflow)), workflow);
    const loader = new Loader(
      join(root, "templates"),
      join(fake, "global"),
      dirname(workflow),
      trust,
    );
    const storage = new InMemoryStorage();
    const engine = new Engine(
      storage,
      loader,
      new RecordingExecutor(new Pool(join(fake, "pool")), join(fake, "exec")),
    );
    const { sessionId } = await engine.start("release", undefined, undefined, repo, undefined, {
      version: "0.5.0",
    });
    const at = () => {
      const s = storage.read(sessionId)!;
      // A terminal state pops the last frame.
      return { state: s.stack[s.active_frame]?.current_state ?? "ended", context: s.context };
    };
    await engine.transition(sessionId, "begin");
    return { engine, sessionId, at };
  }
  async function toTheWait() {
    const { engine, sessionId, at } = await begun();
    expect(at().state, JSON.stringify(at().context)).toBe("write");
    await engine.setContext(sessionId, "summary", SUMMARY);
    await engine.transition(sessionId, "written");
    expect(at().state, JSON.stringify(at().context)).toBe("go");
    const answer = async (route: string) => {
      await engine.answer(sessionId, route, route);
      await engine.transition(sessionId, route);
    };
    return { at, answer, move: (route: string) => engine.transition(sessionId, route) };
  }
  const onOrigin = (ref: string): string => git(join(fake, "origin.git"), "rev-parse", ref);

  it("makes nothing while CI is red on master", async () => {
    writeFileSync(join(fake, "ci"), "failure");
    const { at } = await begun();
    expect(at().state, JSON.stringify(at().context)).toBe("refused");
    expect(git(repo, "branch", "--list", "prep-release/*")).toBe("");
  });

  it("waits for the user with nothing on master or origin, and `stop` takes the release commit back", async () => {
    const base = git(repo, "rev-parse", "HEAD");
    vi.stubEnv("WF_SMOKE_RECORD_DIR", join(fake, "records"));
    put(join(fake, "records", base), "PASS, 9 steps, 0 failed\n");
    const { at, answer } = await toTheWait();
    const commit = String(at().context["commit"]);
    expect(onOrigin("master")).toBe(base);
    expect(git(repo, "rev-parse", "master")).toBe(base);
    expect(git(repo, "rev-parse", "prep-release/0.5.0")).toBe(commit);
    for (const file of [
      "package.json",
      "package-lock.json",
      ".claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json",
    ]) {
      const text = git(repo, "show", `${commit}:${file}`);
      expect(text, file).toContain('"version": "0.5.0"');
      expect(text, file).not.toContain("0.4.0");
    }
    const log = git(repo, "show", `${commit}:CHANGELOG.md`);
    expect(log).toMatch(/## Unreleased\n\n## 0\.5\.0 - \d{4}-\d\d-\d\d\n\nWhat a user meets/u);
    expect(log).toMatch(/### Entries\n\n- first entry\n\n## 0\.4\.0/u);
    expect(read(".claude/release-logs/0.5.0/ask.md")).toContain("PASS, 9 steps, 0 failed");

    await answer("stop");
    expect(at().state).toBe("ended");
    expect(git(repo, "branch", "--list", "prep-release/*")).toBe("");
    expect(existsSync(join(fake, "work", ".wt", "engine", "release-0.5.0"))).toBe(false);
    expect(onOrigin("master")).toBe(base);
  });

  it("pushes what was approved, merges it over a land of the wait, and re-runs a red publish", async () => {
    writeFileSync(join(fake, "scenario"), "failure");
    const { at, answer, move } = await toTheWait();
    const commit = String(at().context["commit"]);
    land("landed during the wait");

    await answer("release");
    expect(at().state, JSON.stringify(at().context)).toBe("red");
    expect(onOrigin("master")).toBe(commit);
    const log = read("CHANGELOG.md");
    expect(log).toMatch(/## Unreleased\n\n- landed during the wait\n\n## 0\.5\.0/u);
    expect(log.indexOf("landed during")).toBeLessThan(log.indexOf("## 0.5.0"));
    expect(log.split("landed during")).toHaveLength(2);
    expect(git(repo, "merge-base", "--is-ancestor", commit, "master")).toBe("");
    expect(git(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(at().context["question"]).toContain("0.5.0");

    // A second start of the pushed release goes on at the publish run, with no commit of its own to name.
    const again = await begun();
    expect(again.at().state, JSON.stringify(again.at().context)).toBe("red");

    await move("rerun");
    expect(readFileSync(join(fake, "gh.log"), "utf8")).toContain("run rerun 7 --failed");
    expect(at().state, JSON.stringify(at().context)).toBe("present");
  }, 120_000);

  it("is released once the publish run is green, and a second start only proves it", async () => {
    const { at, answer } = await toTheWait();
    await answer("release");
    expect(at().state, JSON.stringify(at().context)).toBe("present");
    expect(git(repo, "branch", "--list", "prep-release/*")).toBe("");
    const again = await begun();
    expect(again.at().state, JSON.stringify(again.at().context)).toBe("present");
    expect(git(repo, "rev-parse", "master")).toBe(onOrigin("master"));
    // Every step ran by now; bash says `command not found`, dash `not found`.
    expect(stderrs.length).toBeGreaterThan(10);
    expect(stderrs.join("\n")).not.toMatch(/: (command )?not found$/mu);
  }, 120_000);
});
