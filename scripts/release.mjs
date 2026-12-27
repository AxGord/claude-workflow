#!/usr/bin/env node
// The steps of .claude/workflows/release.yaml that a script can answer: one release of this repository.
// The release commit is made in a worktree of its own on `prep-release/<version>`, never on master: until the user
// answers `release`, no push of master can carry it, and `stop` only has to delete that branch.
//
// Usage: node scripts/release.mjs <step> <version> [options]   (run in the main checkout)
//   line <ID>                      the version a queue line's id names (…RELEASE-1-2-3)
//   stand <v>                      0: not pushed yet; 10: pushed; 11: published (10 and 11 print the release commit)
//   preflight <v> [--entries F]    everything that must hold before anything is made; prints the commit of master
//   commit <v> --base SHA --summary F
//                                  the release commit off master; prints its id and worktree (10: summary refused)
//   ready <v> --commit SHA --base SHA --out F
//                                  what the user reads before the answer; prints the question
//   push <v> --commit SHA --base SHA   fast-forward origin/master to the release commit (10: origin moved)
//   sync <v> --commit SHA --base SHA   bring the local master up to the pushed release commit
//   watch <v> --commit SHA         wait for publish.yml (1: red, the failed job and step on stderr)
//   rerun <v> --commit SHA         run the failed jobs again
//   prove <v> --commit SHA         what docs/development.md checks after the push
//   drop <v>                       remove the release worktree and branch
// Env: RELEASE_POLL, RELEASE_START_GRACE, RELEASE_TIMEOUT (seconds; 20, 600, 5400).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const PUBLISH = "publish.yml";
const BODY_LIMIT = 125_000;
const LEAD_MIN = 200;
const SHA = /^[0-9a-f]{40}$/u;
const VERSION_FILES = ["package.json", "package-lock.json", ".claude-plugin/plugin.json", ".claude-plugin/marketplace.json"];

class Refusal extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  return { code: r.status ?? 127, out: (r.stdout ?? "").trim(), raw: r.stdout ?? "", err: (r.stderr ?? r.error?.message ?? "").trim() };
}

function must(cmd, args, opts = {}) {
  const r = run(cmd, args, opts);
  if (r.code !== 0) throw new Refusal(`${cmd} ${args.join(" ")} failed (exit ${r.code}): ${r.err || r.out}`);
  return r.out;
}

const git = (dir, ...args) => must("git", ["-C", dir, ...args]);
const gitTry = (dir, ...args) => run("git", ["-C", dir, ...args]);
const show = (dir, rev, file) => {
  const r = gitTry(dir, "show", `${rev}:${file}`);
  if (r.code !== 0) throw new Refusal(`${file} is not in ${rev}`);
  return r.raw;
};

function context(version) {
  if (!/^\d+\.\d+\.\d+$/u.test(version ?? "")) throw new Refusal(`\`${version ?? ""}\` is not a version of the form 1.2.3`);
  const here = must("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const main = dirname(here);
  const pkg = JSON.parse(readFileSync(join(main, "package.json"), "utf8"));
  const repo = /github\.com[/:]([^/]+\/[^/.]+)/u.exec(pkg.repository?.url ?? "")?.[1];
  if (!repo) throw new Refusal("package.json names no GitHub repository: set repository.url");
  return {
    version,
    main,
    repo,
    name: pkg.name,
    tag: `v${version}`,
    branch: `prep-release/${version}`,
    wt: join(dirname(main), ".wt", basename(main), `release-${version}`),
  };
}

const compare = (a, b) => {
  const [x, y] = [a, b].map(v => v.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

function npmVersions(ctx) {
  const r = run("npm", ["view", ctx.name, "versions", "--json"]);
  if (r.code !== 0) throw new Refusal(`npm did not answer (${r.err.split("\n")[0]}): try again when it does`);
  return [JSON.parse(r.out)].flat();
}

function remoteRef(ctx, ref) {
  const r = gitTry(ctx.main, "ls-remote", "origin", ref);
  if (r.code !== 0) throw new Refusal(`origin did not answer (${r.err.split("\n")[0]}): try again when it does`);
  return r.out.split("\n").find(l => l.endsWith(`\t${ref}`))?.split("\t")[0] ?? "";
}

function fetchMaster(ctx) {
  git(ctx.main, "fetch", "--quiet", "origin", "+refs/heads/master:refs/remotes/origin/master");
  return git(ctx.main, "rev-parse", "refs/remotes/origin/master");
}

const releaseExists = ctx => run("gh", ["release", "view", ctx.tag, "--repo", ctx.repo, "--json", "tagName"]).code === 0;

// The oldest commit of origin/master whose package.json carries the version.
function releaseCommitOnOrigin(ctx) {
  return git(ctx.main, "log", "--reverse", "--format=%H", `-S"version": "${ctx.version}"`, "refs/remotes/origin/master", "--", "package.json")
    .split("\n")[0];
}

function stand(ctx) {
  const origin = fetchMaster(ctx);
  const tagged = remoteRef(ctx, `refs/tags/${ctx.tag}`) !== "";
  const current = JSON.parse(show(ctx.main, origin, "package.json")).version;
  const commit = releaseCommitOnOrigin(ctx);
  if (commit && tagged && releaseExists(ctx)) return { code: 11, out: [commit] };
  if (commit && current === ctx.version) return { code: 10, out: [commit] };
  return { code: 0, out: [] };
}

// The block under `## Unreleased`: where it starts, where the next version's block does, and its text.
function unreleased(log) {
  const head = /^## Unreleased[ \t]*\n/mu.exec(log);
  if (!head) throw new Refusal("CHANGELOG.md has no `## Unreleased` heading: add it above the last version");
  const from = head.index + head[0].length;
  const next = /^## /mu.exec(log.slice(from));
  const to = next ? from + next.index : log.length;
  return { from: head.index, to, text: log.slice(from, to).trim() };
}

function preflight(ctx, opts) {
  const bad = [];
  const check = (fine, line) => {
    if (!fine) bad.push(line);
  };
  const tags = git(ctx.main, "ls-remote", "--tags", "origin")
    .split("\n")
    .map(l => /refs\/tags\/v(\d+\.\d+\.\d+)$/u.exec(l)?.[1])
    .filter(Boolean)
    .sort(compare);
  const last = tags.at(-1);
  const current = JSON.parse(readFileSync(join(ctx.main, "package.json"), "utf8")).version;
  const floor = last && compare(last, current) > 0 ? last : current;
  check(compare(ctx.version, floor) > 0, `${ctx.version} is not newer than ${floor}: pick a higher version`);
  check(!npmVersions(ctx).includes(ctx.version), `npm already has ${ctx.name}@${ctx.version}: pick another version`);
  check(remoteRef(ctx, `refs/tags/${ctx.tag}`) === "", `origin already has the tag ${ctx.tag}: pick another version`);
  check(gitTry(ctx.main, "rev-parse", "--verify", "--quiet", `refs/tags/${ctx.tag}`).code !== 0, `the tag ${ctx.tag} exists here: delete it (git tag -d ${ctx.tag}) or pick another version`);
  const head = gitTry(ctx.main, "symbolic-ref", "--short", "HEAD").out;
  check(head === "master", `${ctx.main} is on ${head || "a detached HEAD"}: check out master`);
  const dirty = git(ctx.main, "status", "--porcelain", "--untracked-files=no");
  check(dirty === "", `${ctx.main} has uncommitted changes: commit or discard them (git status)`);
  const origin = fetchMaster(ctx);
  const local = git(ctx.main, "rev-parse", "refs/heads/master");
  if (local !== origin) {
    const [behind, ahead] = git(ctx.main, "rev-list", "--left-right", "--count", `${origin}...${local}`).split(/\s+/u).map(Number);
    check(false, `master is ${ahead} ahead of and ${behind} behind origin/master: ${behind ? "pull" : "push"} it first`);
  }
  const log = readFileSync(join(ctx.main, "CHANGELOG.md"), "utf8");
  const entries = unreleased(log).text;
  check(entries !== "", "CHANGELOG.md has nothing under `## Unreleased`: there is nothing to release");
  if (bad.length) throw new Refusal(bad.join("\n"));
  if (opts.entries) {
    mkdirSync(dirname(opts.entries), { recursive: true });
    writeFileSync(opts.entries, `${entries}\n`);
  }
  return { code: 0, out: [local] };
}

// Text edits, so each file keeps its own layout; the parsed result proves that only the version fields moved.
function bumped(file, text, version) {
  const before = JSON.parse(text);
  const places = file === "package-lock.json" ? 2 : 1;
  const old = file === ".claude-plugin/marketplace.json" ? before.plugins[0].version : before.version;
  let done = 0;
  const after = text.replaceAll(`"version": "${old}"`, m => (done++ < places ? `"version": "${version}"` : m));
  const want = structuredClone(before);
  if (file === ".claude-plugin/marketplace.json") want.plugins[0].version = version;
  else want.version = version;
  if (file === "package-lock.json") want.packages[""].version = version;
  if (JSON.stringify(JSON.parse(after)) !== JSON.stringify(want))
    throw new Refusal(`${file}: its version is not where this script expects it; set it in scripts/release.mjs`);
  return after;
}

const today = () => new Date().toLocaleDateString("sv-SE");

function released(log, version, summary) {
  const u = unreleased(log);
  const block = `## Unreleased\n\n## ${version} - ${today()}\n\n${summary}\n\n### Entries\n\n${u.text}\n`;
  const rest = log.slice(u.to);
  return `${log.slice(0, u.from)}${block}${rest ? `\n${rest}` : ""}`;
}

function notes(ctx, dir, file) {
  return must("sh", [join(dir, "scripts", "release-notes.sh"), ctx.version, file], { cwd: dir });
}

function commit(ctx, opts) {
  const summary = readFileSync(opts.summary, "utf8").trim();
  const refuse = why => {
    throw new Refusal(`the summary is refused: ${why}`, 10);
  };
  if (/^##/mu.test(summary)) refuse("it holds a heading of level 2 or deeper; write paragraphs and `- ` bullets only");
  if (summary.length < LEAD_MIN) refuse(`it is ${summary.length} characters, under ${LEAD_MIN}`);
  if (existsSync(ctx.wt)) {
    const on = gitTry(ctx.wt, "symbolic-ref", "--short", "HEAD").out;
    if (on !== ctx.branch) throw new Refusal(`${ctx.wt} exists and is not on ${ctx.branch}: move it away`);
    git(ctx.wt, "reset", "--quiet", "--hard", opts.base);
  } else {
    mkdirSync(dirname(ctx.wt), { recursive: true });
    git(ctx.main, "worktree", "prune");
    git(ctx.main, "worktree", "add", "--quiet", "-B", ctx.branch, ctx.wt, opts.base);
  }
  const modules = join(ctx.main, "node_modules");
  if (existsSync(modules) && !existsSync(join(ctx.wt, "node_modules"))) symlinkSync(modules, join(ctx.wt, "node_modules"), "junction");
  for (const file of VERSION_FILES)
    writeFileSync(join(ctx.wt, file), bumped(file, readFileSync(join(ctx.wt, file), "utf8"), ctx.version));
  const changelog = join(ctx.wt, "CHANGELOG.md");
  writeFileSync(changelog, released(readFileSync(changelog, "utf8"), ctx.version, summary));
  const body = notes(ctx, ctx.wt, changelog);
  if (body.startsWith(`Release ${ctx.tag}\n`)) refuse("scripts/release-notes.sh finds no lead for this version");
  if (body.length >= BODY_LIMIT) refuse(`the release body is ${body.length} characters; GitHub takes under ${BODY_LIMIT}`);
  git(ctx.wt, "add", "--", ...VERSION_FILES, "CHANGELOG.md");
  git(ctx.wt, "commit", "--quiet", "-m", `release: ${ctx.version}`);
  return { code: 0, out: [git(ctx.wt, "rev-parse", "HEAD"), ctx.wt] };
}

function smoke(ctx, shas) {
  const dir = process.env.WF_SMOKE_RECORD_DIR || join(ctx.main, ".git", "release-smoke");
  for (const sha of shas) {
    const file = join(dir, sha);
    if (existsSync(file)) return `run on ${sha.slice(0, 8)}: ${readFileSync(file, "utf8").trim()}`;
  }
  return `NOT run on this commit (only you start the VM): scripts/smoke-release-windows.sh --rev ${shas[0].slice(0, 8)}`;
}

function ready(ctx, opts) {
  const tip = gitTry(ctx.main, "rev-parse", "--verify", "--quiet", `refs/heads/${ctx.branch}`).out;
  if (tip !== opts.commit) throw new Refusal(`${ctx.branch} is not at ${opts.commit}: retry, the release commit is made again`);
  const body = notes(ctx, ctx.wt, join(ctx.wt, "CHANGELOG.md"));
  const moved = git(ctx.main, "log", "--format=- %h %s", `${opts.base}..refs/heads/master`);
  const page = [
    `# Release ${ctx.name} ${ctx.version}`,
    "",
    `Commit ${opts.commit} on ${ctx.branch}, on top of master ${opts.base.slice(0, 8)}. \`npm run check\` is green on it.`,
    `Windows release smoke: ${smoke(ctx, [opts.commit, opts.base])}`,
    "",
    "`release` pushes this commit to origin/master, and that push IS the release: publish.yml waits for CI, publishes",
    `to npm, pushes the branch \`release\` and the tag ${ctx.tag}, and makes the GitHub release with the notes below.`,
    "`text` rewrites the summary, in your words. `stop` deletes the commit; nothing was pushed.",
    "Until the answer the commit is on no branch that is pushed, so lands and pushes of master are safe.",
    ...(moved ? ["", "Landed on master since this began, NOT in the release (merged over it afterwards):", moved] : []),
    "",
    "## Release notes",
    "",
    body,
    "",
  ].join("\n");
  writeFileSync(opts.out, page);
  return { code: 0, out: [`Release ${ctx.version} (${opts.commit.slice(0, 8)}) to npm and GitHub?`] };
}

function push(ctx, opts) {
  const origin = fetchMaster(ctx);
  if (gitTry(ctx.main, "merge-base", "--is-ancestor", opts.commit, origin).code === 0) return { code: 0, out: ["already pushed"] };
  if (origin !== opts.base)
    throw new Refusal(`origin/master moved to ${origin.slice(0, 8)} since this release began: nothing was pushed; retry, the commit is made again on top and you are asked again`, 10);
  git(ctx.main, "push", "--quiet", "origin", `${opts.commit}:refs/heads/master`);
  return { code: 0, out: [`pushed ${opts.commit.slice(0, 8)} to origin/master`] };
}

const entryBlocks = text => text.split(/^(?=- )/mu).map(b => b.trim()).filter(Boolean);

// The merge of the pushed release commit into a master that landed more meanwhile. `merge=union` would put the new
// entries into the released block, so CHANGELOG.md is the release's with them under the new `## Unreleased`.
function mergedChangelog(ctx, opts, local) {
  const known = new Set(entryBlocks(unreleased(show(ctx.main, opts.base, "CHANGELOG.md")).text));
  const fresh = entryBlocks(unreleased(show(ctx.main, local, "CHANGELOG.md")).text).filter(b => !known.has(b));
  const log = show(ctx.main, opts.commit, "CHANGELOG.md");
  return fresh.length ? log.replace("## Unreleased\n", `## Unreleased\n\n${fresh.join("\n\n")}\n`) : log;
}

function sync(ctx, opts) {
  const byHand = `merge ${opts.commit.slice(0, 8)} into master by hand (git merge ${opts.commit})`;
  const head = gitTry(ctx.main, "symbolic-ref", "--short", "HEAD").out;
  if (head !== "master") throw new Refusal(`${ctx.main} is not on master: ${byHand}`);
  if (git(ctx.main, "status", "--porcelain", "--untracked-files=no") !== "")
    throw new Refusal(`${ctx.main} has uncommitted changes: ${byHand}`);
  const local = git(ctx.main, "rev-parse", "HEAD");
  if (gitTry(ctx.main, "merge-base", "--is-ancestor", opts.commit, local).code === 0) return { code: 0, out: ["master has it"] };
  if (gitTry(ctx.main, "merge-base", "--is-ancestor", local, opts.commit).code === 0) {
    git(ctx.main, "merge", "--quiet", "--ff-only", opts.commit);
    return { code: 0, out: ["master fast-forwarded"] };
  }
  const tmp = mkdtempSync(join(tmpdir(), "wf-release-merge-"));
  const at = join(tmp, "tree");
  try {
    git(ctx.main, "worktree", "add", "--quiet", "--detach", at, local);
    gitTry(at, "merge", "--no-commit", "--no-ff", opts.commit);
    writeFileSync(join(at, "CHANGELOG.md"), mergedChangelog(ctx, opts, local));
    git(at, "add", "CHANGELOG.md");
    if (git(at, "diff", "--name-only", "--diff-filter=U") !== "") throw new Refusal(`the merge conflicts: ${byHand}`);
    git(at, "commit", "--quiet", "-m", `merge: release ${ctx.version}`);
    git(ctx.main, "merge", "--quiet", "--ff-only", git(at, "rev-parse", "HEAD"));
  } finally {
    gitTry(ctx.main, "worktree", "remove", "--force", at);
    rmSync(tmp, { recursive: true, force: true });
  }
  return { code: 0, out: ["master merged the release commit"] };
}

const seconds = (name, fallback) => Number(process.env[name] ?? fallback);
const pause = () => new Promise(done => setTimeout(done, seconds("RELEASE_POLL", 20) * 1000));

function api(path) {
  return JSON.parse(must("gh", ["api", path]));
}

const publishRun = (ctx, sha) =>
  api(`repos/${ctx.repo}/actions/workflows/${PUBLISH}/runs?head_sha=${sha}&per_page=20`).workflow_runs[0];

function failures(ctx, id) {
  return api(`repos/${ctx.repo}/actions/runs/${id}/jobs?per_page=50`)
    .jobs.filter(j => !["success", "skipped"].includes(j.conclusion))
    .map(j => ({ job: j.name, step: (j.steps ?? []).find(s => s.conclusion === "failure")?.name ?? "(no step)" }));
}

async function watch(ctx, opts) {
  const start = Date.now();
  const waited = () => (Date.now() - start) / 1000;
  for (;;) {
    const found = publishRun(ctx, opts.commit);
    if (found?.status === "completed") {
      if (found.conclusion === "success") return { code: 0, out: [`publish.yml run ${found.id} is green`] };
      const red = failures(ctx, found.id).map(f => `job ${f.job}, step ${f.step}`);
      throw new Refusal(`publish.yml run ${found.id} ended ${found.conclusion}: ${red.join("; ")}\nA re-run is safe: every step of it may run again (route \`rerun\`).`);
    }
    if (!found && waited() >= seconds("RELEASE_START_GRACE", 600))
      throw new Refusal(`no publish.yml run for ${opts.commit}: route \`rerun\` starts one`);
    if (waited() >= seconds("RELEASE_TIMEOUT", 5400)) throw new Refusal(`publish.yml run ${found?.id} did not end: route \`rerun\` waits again`);
    await pause();
  }
}

async function rerun(ctx, opts) {
  const found = publishRun(ctx, opts.commit);
  if (!found) {
    if (fetchMaster(ctx) !== opts.commit)
      throw new Refusal(`no publish.yml run for ${opts.commit} and origin/master has moved: run it from a branch at that commit`);
    must("gh", ["workflow", "run", PUBLISH, "--repo", ctx.repo, "--ref", "master"]);
    return { code: 0, out: ["publish.yml dispatched"] };
  }
  if (found.status !== "completed") return { code: 0, out: [`run ${found.id} is still going`] };
  if (found.conclusion === "success") return { code: 0, out: [`run ${found.id} is green already`] };
  // The publish gate reads CI's verdict, so a red CI is run again first; the gate waits for it.
  if (failures(ctx, found.id).some(f => f.job === "ci-green")) {
    const ci = api(`repos/${ctx.repo}/actions/workflows/ci.yml/runs?head_sha=${opts.commit}&event=push&per_page=20`).workflow_runs[0];
    if (ci?.status === "completed" && ci.conclusion !== "success") must("gh", ["run", "rerun", String(ci.id), "--failed", "--repo", ctx.repo]);
  }
  must("gh", ["run", "rerun", String(found.id), "--failed", "--repo", ctx.repo]);
  // GitHub shows the old verdict for a moment; returning then would read the same red again.
  const start = Date.now();
  while (publishRun(ctx, opts.commit).status === "completed" && (Date.now() - start) / 1000 < 120) await pause();
  return { code: 0, out: [`run ${found.id} re-run`] };
}

function prove(ctx, opts) {
  const bad = [];
  if (!remoteRef(ctx, "refs/heads/release")) bad.push("origin has no branch `release`");
  if (!remoteRef(ctx, `refs/tags/${ctx.tag}`)) bad.push(`origin has no tag ${ctx.tag}`);
  else {
    git(ctx.main, "fetch", "--quiet", "--no-tags", "origin", `refs/tags/${ctx.tag}`);
    if (gitTry(ctx.main, "cat-file", "-e", "FETCH_HEAD:build/index.js").code !== 0) bad.push(`${ctx.tag} holds no build/index.js`);
    if (gitTry(ctx.main, "merge-base", "--is-ancestor", opts.commit, "FETCH_HEAD").code !== 0) bad.push(`${ctx.tag} is not built on ${opts.commit}`);
  }
  if (!npmVersions(ctx).includes(ctx.version)) bad.push(`npm does not show ${ctx.name}@${ctx.version} yet: retry in a few minutes`);
  if (!releaseExists(ctx)) bad.push(`there is no GitHub release ${ctx.tag}`);
  if (bad.length) throw new Refusal(bad.join("\n"));
  return { code: 0, out: [`https://github.com/${ctx.repo}/releases/tag/${ctx.tag} — npm, branch release, tag and build/ are in place`] };
}

function drop(ctx) {
  if (existsSync(ctx.wt) && gitTry(ctx.wt, "symbolic-ref", "--short", "HEAD").out === ctx.branch)
    git(ctx.main, "worktree", "remove", "--force", ctx.wt);
  git(ctx.main, "worktree", "prune");
  if (gitTry(ctx.main, "rev-parse", "--verify", "--quiet", `refs/heads/${ctx.branch}`).code === 0)
    git(ctx.main, "branch", "--quiet", "-D", ctx.branch);
  return { code: 0, out: [`${ctx.branch} removed`] };
}

const STEPS = { stand, preflight, commit, ready, push, sync, watch, rerun, prove, drop };

async function main([step, subject, ...rest]) {
  if (step === "line") {
    const m = /RELEASE-(\d+)-(\d+)-(\d+)$/u.exec(subject ?? "");
    if (!m) throw new Refusal(`the line \`${subject ?? ""}\` names no version: its id ends in RELEASE-1-2-3`);
    return { code: 0, out: [m.slice(1).join(".")] };
  }
  const fn = STEPS[step];
  if (!fn) throw new Refusal(`unknown step ${step ?? ""} (see the head of scripts/release.mjs)`, 2);
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) opts[rest[i].replace(/^--/u, "")] = rest[i + 1];
  const ctx = context(subject);
  // A later start of a pushed release has no commit of its own to name: origin does. Its base is the commit's parent.
  if (["sync", "watch", "rerun", "prove"].includes(step) && !SHA.test(opts.commit ?? "")) {
    fetchMaster(ctx);
    opts.commit = releaseCommitOnOrigin(ctx);
    if (!SHA.test(opts.commit)) throw new Refusal(`origin/master holds no release commit of ${ctx.version}`);
  }
  if (step === "sync" && !SHA.test(opts.base ?? "")) opts.base = git(ctx.main, "rev-parse", `${opts.commit}^`);
  return fn(ctx, opts);
}

try {
  const { code, out } = await main(process.argv.slice(2));
  if (out.length) console.log(out.join("\n"));
  process.exitCode = code;
} catch (error) {
  console.error(error instanceof Refusal ? error.message : (error.stack ?? String(error)));
  process.exitCode = error.code && Number.isInteger(error.code) ? error.code : 1;
}
