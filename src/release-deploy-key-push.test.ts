// ENG-RELEASE-DEPLOY-KEY: publish run 51672916504 (0.4.0) published npm, then `git push` with the checkout's
// GITHUB_TOKEN was refused by the repository rulesets (GH013), so no `release` branch, no tag, no GitHub release.
// The rulesets let the owner and deploy keys through. This runs the publish job's own steps, as the workflow writes
// them, against a local bare remote that stands for GitHub: its `origin` carries GITHUB_TOKEN and is refused the
// protected refs; a fake `ssh` that is given the deploy key is let through. Only a real run on GitHub proves the
// rulesets themselves, the secret's expressions and which workflows a push starts.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = join(import.meta.dirname, "..");
const KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nfake-deploy-key\n-----END OPENSSH PRIVATE KEY-----";
const VERSION = "1.0.0";
const REPOSITORY = "AxGord/claude-workflow";
// GitHub's published host key fingerprints (ed25519, ecdsa, rsa).
const GITHUB_HOST_KEYS = [
  "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
  "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM",
  "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s",
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Step {
  name?: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Workflow {
  on: { push?: Record<string, unknown> };
  env?: Record<string, string>;
  jobs: { publish: { env?: Record<string, string>; steps: Step[] } };
}

const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const workflow = (name: string): Workflow => parse(read(`.github/workflows/${name}`)) as Workflow;
const publishSteps = (): Step[] => workflow("publish.yml").jobs.publish.steps;

function stepRunning(part: string): Step {
  const step = publishSteps().find(s => s.run?.includes(part));
  expect(step?.run, `the publish job has a step that runs ${part}`).toBeDefined();
  return step as Step;
}

// The `${{ ... }}` expressions the steps under test may use; an unknown one stays and fails the step.
function expand(text: string, values: Record<string, string>): string {
  const all: Record<string, string> = {
    "secrets.RELEASE_DEPLOY_KEY": KEY,
    "steps.version.outputs.version": VERSION,
    "github.repository": REPOSITORY,
    "github.token": "fake-token",
    ...values,
  };
  return text.replace(/\$\{\{\s*([^}]*?)\s*\}\}/g, (raw, name: string) => all[name] ?? raw);
}

// `run:` of a step as the runner starts it: `bash -e`, with the workflow's, the job's and the step's `env:`.
function runStep(
  step: Step,
  opts: { cwd?: string; env: NodeJS.ProcessEnv; values?: Record<string, string> },
) {
  const wf = workflow("publish.yml");
  const stepEnv = Object.fromEntries(
    Object.entries({ ...wf.env, ...wf.jobs.publish.env, ...step.env }).map(([k, v]) => [
      k,
      expand(String(v), opts.values ?? {}),
    ]),
  );
  const r = spawnSync("bash", ["-e", "-c", expand(step.run ?? "", opts.values ?? {})], {
    cwd: opts.cwd,
    env: { ...opts.env, ...stepEnv },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

// A fake ssh: the deploy key opens the bare repository as a deploy key, anything else is refused. It records the
// key's mode and path, its own options and the known_hosts file it was given.
const fakeSsh = (remote: string, seen: string): string => `#!/bin/sh
echo "$*" > "${seen}.args"
key=""
while [ $# -gt 0 ]; do
  case "$1" in
    -i) key=$2; shift 2 ;;
    -o) case "$2" in UserKnownHostsFile=*) cp "\${2#UserKnownHostsFile=}" "${seen}.hosts" ;; esac; shift 2 ;;
    -p|-F) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
[ -f "$key" ] && grep -q fake-deploy-key "$key" || { echo "Permission denied (publickey)." >&2; exit 255; }
{ ls -l "$key" | cut -c1-10; echo "$key"; } > "${seen}"
case "$*" in
  git-receive-pack*) DEPLOY_KEY_AUTH=1 exec git receive-pack "${remote}" ;;
  git-upload-pack*) exec git upload-pack "${remote}" ;;
  *) exit 255 ;;
esac
`;

// The rulesets: \`release\` and \`v*\` are closed to everything but a deploy key.
const RULESETS = `#!/bin/sh
[ "\${DEPLOY_KEY_AUTH:-}" = 1 ] && exit 0
while read -r _old _new ref; do
  case "$ref" in
    refs/heads/release|refs/tags/v*)
      echo "error: GH013: Repository rule violations found for $ref." >&2; exit 1 ;;
  esac
done
`;

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name));

// The runner of a release: a checkout with the master commit, `origin` (the rulesets' remote) and a fake `ssh`.
function runner() {
  const root = mkdtempSync(join(tmpdir(), "wf-deploy-key-"));
  dirs.push(root);
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const bin = join(root, "bin");
  const runnerTemp = join(root, "runner-temp");
  const home = join(root, "home");
  const seen = join(root, "ssh-seen");
  const output = join(root, "github-output");
  for (const d of [bin, runnerTemp, home]) mkdirSync(d);

  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: output,
    GITHUB_REPOSITORY: REPOSITORY,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file:ssh", // the test never reaches the real GitHub over https
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    RETRY_DELAYS: "0",
  };
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    return (r.stdout ?? "").trim();
  };

  git(root, "init", "-q", "--bare", remote);
  git(root, "init", "-q", work);
  git(work, "remote", "add", "origin", remote);
  git(work, "commit", "-q", "--allow-empty", "-m", "release: 1.0.0");
  const sha = git(work, "rev-parse", "HEAD");

  // The job's scripts as they are, but the release tree: its build is not under test.
  cpSync(join(ROOT, "scripts"), join(work, "scripts"), { recursive: true });
  writeFileSync(join(work, "scripts", "release-tree.sh"), `#!/bin/sh\necho ${sha}\n`);
  chmodSync(join(work, "scripts", "release-tree.sh"), 0o755);
  writeFileSync(join(bin, "ssh"), fakeSsh(remote, seen));
  chmodSync(join(bin, "ssh"), 0o755);
  writeFileSync(join(remote, "hooks", "pre-receive"), RULESETS);
  chmodSync(join(remote, "hooks", "pre-receive"), 0o755);

  return {
    remote,
    sha,
    runnerTemp,
    seen,
    ref: (name: string): string =>
      git(root, "--git-dir", remote, "rev-parse", "-q", "--verify", name),
    // The two steps of the job: the release commit, then the push of it.
    release() {
      const commit = runStep(stepRunning("release-tree.sh"), { cwd: work, env });
      expect(commit.status, commit.out).toBe(0);
      const made = /^sha=(.*)$/m.exec(readFileSync(output, "utf8"))?.[1] ?? "";
      expect(made).toBe(sha);
      return runStep(stepRunning("release-push.sh"), {
        cwd: work,
        env,
        values: { "steps.release.outputs.sha": made },
      });
    },
  };
}

/** The key: mode 600 under RUNNER_TEMP while in use, gone after the step, never printed. */
function expectKeyHandled(w: ReturnType<typeof runner>, out: string): void {
  const [mode, keyFile] = readFileSync(w.seen, "utf8").split("\n");
  expect(mode).toBe("-rw-------");
  expect(keyFile?.startsWith(`${w.runnerTemp}/`)).toBe(true);
  expect(existsSync(keyFile ?? "")).toBe(false);
  for (const f of filesUnder(w.runnerTemp)) {
    expect(readFileSync(f, "utf8")).not.toContain("fake-deploy-key");
  }
  expect(out).not.toContain("fake-deploy-key");
}

describe.skipIf(process.platform === "win32")("publish.yml: the release push", () => {
  it("lands the release branch and the tag past the rulesets, with the deploy key", () => {
    const w = runner();
    const r = w.release();
    expect(r.status, r.out).toBe(0);
    expect(w.ref("refs/heads/release")).toBe(w.sha);
    expect(w.ref(`refs/tags/v${VERSION}`)).toBe(w.sha);
    expectKeyHandled(w, r.out);
  }, 90_000);

  it("accepts no host but GitHub's published host keys", () => {
    const w = runner();
    const r = w.release();
    expect(r.status, r.out).toBe(0);
    const args = readFileSync(`${w.seen}.args`, "utf8");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("GlobalKnownHostsFile=/dev/null");
    expect(args).toContain("IdentitiesOnly=yes");
    const hosts = readFileSync(`${w.seen}.hosts`, "utf8").trim().split("\n");
    expect(hosts.every(line => line.startsWith("github.com "))).toBe(true);
    const prints = hosts.map(line => {
      const blob = Buffer.from(line.split(" ")[2] ?? "", "base64");
      return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
    });
    expect(prints).toEqual(GITHUB_HOST_KEYS);
  }, 90_000);

  it("removes the key when the push fails", () => {
    const w = runner();
    writeFileSync(join(w.remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n");
    const r = w.release();
    expect(r.status, r.out).not.toBe(0);
    expect(w.ref("refs/heads/release")).toBe("");
    expectKeyHandled(w, r.out);
  }, 90_000);

  it("fails on an absent or empty secret before anything is published to npm", () => {
    const steps = publishSteps();
    const check = stepRunning("RELEASE_DEPLOY_KEY is absent or empty");
    const publish = stepRunning("npm-publish.sh");
    expect(steps.findIndex(s => s.name === check.name)).toBeGreaterThanOrEqual(0);
    expect(steps.findIndex(s => s.name === check.name)).toBeLessThan(
      steps.findIndex(s => s.name === publish.name),
    );
    expect(check.if).toBe("steps.version.outputs.changed == 'true'");
    expect(publish.if).not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    const env = { PATH: process.env.PATH };
    const has = (value: string) =>
      runStep(check, { env, values: { "secrets.RELEASE_DEPLOY_KEY != ''": value } });
    const absent = has("false");
    expect(absent.status).toBe(1);
    expect(absent.out).toContain("::error::The repository secret RELEASE_DEPLOY_KEY");
    expect(has("true").status).toBe(0);
  });
});

describe("publish.yml: who holds the deploy key, and what its push starts", () => {
  it("gives the key's value to the push step only", () => {
    const text = read(".github/workflows/publish.yml");
    expect(text.match(/\$\{\{\s*secrets\.RELEASE_DEPLOY_KEY\s*\}\}/g)).toHaveLength(1);
    const holders = publishSteps().filter(s =>
      Object.values(s.env ?? {}).includes("${{ secrets.RELEASE_DEPLOY_KEY }}"),
    );
    expect(holders.map(s => s.run?.includes("release-push.sh"))).toEqual([true]);
  });

  it("starts no CI for `release` or a tag, and no second publish or deploy", () => {
    const ci = workflow("ci.yml").on.push;
    expect(ci?.["branches-ignore"]).toContain("release");
    expect(ci).not.toHaveProperty("tags");
    expect(ci).not.toHaveProperty("tags-ignore");
    for (const name of ["publish.yml", "pages.yml"]) {
      const push = workflow(name).on.push;
      expect(push?.branches, name).toEqual(["master"]);
      expect(push, name).not.toHaveProperty("tags");
    }
  });
});
