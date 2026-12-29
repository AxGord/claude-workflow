#!/usr/bin/env node
// Home-path gate: fails on a line the change ADDS that spells a home directory under a name other than the
// placeholder `me`. The leak scan before a push refuses such a line, and runs only once it is in the history.
// The change is the working tree (committed, uncommitted and untracked files) against the newest commit HEAD
// shares with master or origin/master; a line the tree already had is not judged.
//   node scripts/check-home-paths.mjs   exit 1 on a hit, 2 when git cannot say what was added
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// The push scan's own shape, so that no line it refuses passes here: `/Users/<name>` or `/home/<name>`, not the
// tail of a longer name (`example.com/home/x`), the name ending at `/`, a quote or the line's end. A dot is part
// of the name, so an elided or sentence-ending one is judged with it. A CR before the line's end is that end.
const HOME_PATH = /(?<![A-Za-z0-9_.-])\/(Users|home)\/([A-Za-z0-9_.-]+)(?=\/|["'`]|\r?$)/g;

/** git's stdout; with `mayFail`, null when git answers no. Anything else ends the check: never a silent pass. */
function git(args, mayFail = false) {
  const run = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (run.status === 0) return run.stdout;
  if (mayFail && run.status !== null) return null;
  console.error(`home-paths: git ${args.join(" ")} failed: ${run.error?.message ?? run.stderr}`);
  process.exit(2);
}

function changeBase() {
  const masters = ["refs/heads/master", "refs/remotes/origin/master"].filter(
    (ref) => git(["rev-parse", "--verify", "--quiet", ref], true) !== null,
  );
  const base = masters.length ? git(["merge-base", "HEAD", ...masters], true)?.trim() : undefined;
  if (base) return base;
  console.log("home-paths: no commit shared with master here; only uncommitted lines are judged");
  return "HEAD";
}

/** `[file, line number, text]` of every line the tracked files gained since `base`; a renamed file only its edits. */
function* diffLines(base) {
  const diff = git([
    "diff",
    "--unified=0",
    "--inter-hunk-context=0",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--find-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    base,
    "--",
  ]);
  let file = "";
  let line = 0;
  let inHunk = false;
  for (const text of diff.split("\n")) {
    if (text.startsWith("diff --git ")) inHunk = false;
    else if (text.startsWith("@@ ")) {
      line = Number(/\+(\d+)/.exec(text)[1]);
      inHunk = true;
    } else if (inHunk) {
      if (text.startsWith("+")) yield [file, line++, text.slice(1)];
    } else if (text.startsWith("+++ ")) file = text.slice(4).replace(/\t$/, "").replace(/^("?)b\//, "$1");
  }
}

/** The same for the files git does not track yet, where every line is new. */
function* untrackedLines() {
  for (const file of git(["ls-files", "-z", "--others", "--exclude-standard"]).split("\0")) {
    if (!file) continue;
    const path = join(root, file);
    const stat = lstatSync(path);
    let text;
    // git stores a link as its target.
    if (stat.isSymbolicLink()) text = readlinkSync(path);
    else if (stat.isFile()) {
      const bytes = readFileSync(path);
      if (bytes.subarray(0, 8000).includes(0)) continue; // binary, by git's own rule
      text = bytes.toString("utf8");
    } else continue;
    for (const [i, content] of text.split("\n").entries()) yield [file, i + 1, content];
  }
}

const hits = [];
for (const [file, line, text] of [...diffLines(changeBase()), ...untrackedLines()]) {
  for (const [, parent, name] of text.matchAll(HOME_PATH)) {
    if (name !== "me") hits.push(`${file}:${line}: adds /${parent}/${name}; write /${parent}/me`);
  }
}

if (hits.length) {
  console.error(hits.join("\n"));
  console.error(
    `home-paths: ${hits.length} added home director${hits.length === 1 ? "y" : "ies"} under a name other than me; use /Users/me or /home/me`,
  );
  process.exit(1);
}
console.log("home-paths: no added home directory other than /Users/me and /home/me");
