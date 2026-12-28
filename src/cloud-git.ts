// The git calls of the cloud window: what `origin` holds, one named file of a fetched commit, and the status branch of a run
// (`cloud-status.ts`). Nothing here touches a branch of the checkout, its index or its files, or waits for a person; a push
// leaves git's own remote-tracking ref of the status branch.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { plainLine } from "./cloud-launch.js";

const GIT_TIMEOUT_MS = 60_000;
const OUTPUT_MAX_BYTES = 4_000_000;

export interface Ran {
  /** The exit code; -1 when the command did not start, ran out of time or printed too much. */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const execFileAsync = promisify(execFile);

export async function run(
  cmd: string,
  args: readonly string[],
  cwd: string,
  timeout: number,
  more: { readonly env?: NodeJS.ProcessEnv; readonly input?: string } = {},
): Promise<Ran> {
  try {
    const running = execFileAsync(cmd, [...args], {
      cwd,
      timeout,
      maxBuffer: OUTPUT_MAX_BYTES,
      encoding: "utf8",
      windowsHide: true,
      // a remote that wants a password or a host key confirmed fails: nobody is there to type one
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "false",
        SSH_ASKPASS: "false",
        SSH_ASKPASS_REQUIRE: "force",
        ...more.env,
      },
    });
    if (more.input !== undefined) {
      // a command that ended before it read its input says so by its exit code
      running.child.stdin?.on("error", () => {});
      running.child.stdin?.end(more.input);
    }
    const { stdout, stderr } = await running;
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as Error & { code?: unknown; stdout?: string; stderr?: string };
    const code = typeof err.code === "number" ? err.code : -1;
    return { code, stdout: err.stdout ?? "", stderr: err.stderr || (code < 0 ? err.message : "") };
  }
}

export const git = (repo: string, ...args: string[]): Promise<Ran> =>
  run("git", args, repo, GIT_TIMEOUT_MS);

export const refOf = (branch: string): string => `refs/heads/${branch}`;

const FETCH = [
  "fetch",
  "-q",
  "--no-tags",
  "--refmap=",
  "--no-auto-maintenance",
  "--no-write-fetch-head",
  "origin",
];

export const hasCommit = async (repo: string, sha: string): Promise<boolean> =>
  (await git(repo, "cat-file", "-e", `${sha}^{commit}`)).code === 0;

/** `sha`, the tip `ref` has on origin, is in the local object store: no ref of the checkout is written for it. */
export async function haveTip(repo: string, ref: string, sha: string): Promise<boolean> {
  if (await hasCommit(repo, sha)) return true;
  await git(repo, ...FETCH, ref);
  return hasCommit(repo, sha);
}

/** What origin holds of `refs`: each ref it has → its commit. A string is why origin did not answer. */
export async function originHeads(
  repo: string,
  refs: readonly string[],
): Promise<ReadonlyMap<string, string> | string> {
  const r = await git(repo, "ls-remote", "--heads", "origin", ...refs);
  if (r.code !== 0) return plainLine(r.stderr, 200) || "git ls-remote failed";
  const heads = new Map<string, string>();
  for (const row of r.stdout.split("\n")) {
    const m = /^([0-9a-f]{40,64})\t(\S+)$/.exec(row);
    // a pattern of ls-remote also matches a longer ref that ends in it
    if (m !== null && refs.includes(m[2])) heads.set(m[2], m[1]);
  }
  return heads;
}

/** The text of `file` in the commit `sha`, or why there is none to read. */
export async function fileAt(
  repo: string,
  sha: string,
  file: string,
  maxBytes: number,
): Promise<{ readonly text: string } | { readonly why: string }> {
  const size = await git(repo, "cat-file", "-s", `${sha}:${file}`);
  if (size.code !== 0) return { why: `it holds no ${file}` };
  if (Number(size.stdout) > maxBytes) return { why: `${file} is too large` };
  const blob = await git(repo, "cat-file", "blob", `${sha}:${file}`);
  return blob.code === 0 ? { text: blob.stdout } : { why: `${file} is no file` };
}

/** The commit `sha` holds `file` and nothing else: the mark of a branch this engine wrote. */
export const holdsOnly = async (repo: string, sha: string, file: string): Promise<boolean> =>
  (await git(repo, "ls-tree", "--name-only", sha)).stdout.trim() === file;

/** The commits of a status branch carry no person's name. */
const NOBODY = {
  GIT_AUTHOR_NAME: "workflow engine",
  GIT_AUTHOR_EMAIL: "engine@localhost",
  GIT_COMMITTER_NAME: "workflow engine",
  GIT_COMMITTER_EMAIL: "engine@localhost",
};

/** A commit that holds `file` with `text` and nothing else, on `parent` or on nothing; undefined when git refused. */
export async function commitOfFile(
  repo: string,
  file: string,
  text: string,
  parent?: string,
): Promise<string | undefined> {
  const step = async (args: string[], input?: string): Promise<string | undefined> => {
    const r = await run("git", args, repo, GIT_TIMEOUT_MS, { env: NOBODY, input });
    return r.code === 0 ? r.stdout.trim() : undefined;
  };
  const blob = await step(["hash-object", "-w", "--stdin"], text);
  if (blob === undefined) return undefined;
  const tree = await step(["mktree"], `100644 blob ${blob}\t${file}\n`);
  if (tree === undefined) return undefined;
  return step([
    "commit-tree",
    tree,
    "-m",
    "cloud status",
    ...(parent === undefined ? [] : ["-p", parent]),
  ]);
}

/**
 * Puts `ref` of origin on `commit` (null = removes it), only while it stands at `expected` (null = is not there). The project's own
 * pre-push hook is skipped: it judges code, and there is none in this branch.
 */
export async function pushRef(
  repo: string,
  ref: string,
  commit: string | null,
  expected: string | null,
): Promise<boolean> {
  const r = await git(
    repo,
    "push",
    "-q",
    "--no-verify",
    "--no-follow-tags",
    `--force-with-lease=${ref}:${expected ?? ""}`,
    "origin",
    `${commit ?? ""}:${ref}`,
  );
  return r.code === 0;
}
