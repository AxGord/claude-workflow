// The body of the fixtures src/test-git-sign-probe-*.test.ts, which src/test-git-no-sign.test.ts runs
// under a global git config that signs with a failing gpg: a scratch repository that names only its own
// identity, as a test that commits does.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Run `body` with a `git` bound to a fresh repository, and remove the repository afterwards. */
export function inScratchRepo(body: (git: (...args: string[]) => string) => void): void {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "wf-signprobe-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: repo,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 30_000,
    }).trim();
  try {
    git("init", "-q");
    body(git);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}
