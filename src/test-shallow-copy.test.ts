import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnChild } from "./test-helpers.js";
import { copyListedFiles, listTreeFiles } from "./test-shallow-copy.js";

// ENG-SHALLOW-COPY-UNTRACKED-NEW-FILES: the snapshot of the depth-1 CI test copies tracked and untracked
// new files, file by file, and survives a path that vanishes or turns into a directory mid-copy.
describe("the depth-1 snapshot file list and copy", () => {
  const dirs: string[] = [];
  const scratch = (prefix: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  const write = (root: string, rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const git = (cwd: string, ...a: string[]) =>
    spawnChild(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a],
      { cwd, timeout: 60_000 },
    );

  it("lists an untracked new file beside the tracked ones and leaves an ignored one out", () => {
    const repo = scratch("wf-shallow-list-");
    write(repo, ".gitignore", "ignored.txt\n");
    write(repo, "tracked.txt", "a");
    expect(git(repo, "init", "-q").status).toBe(0);
    expect(git(repo, "add", "-A").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "base").status).toBe(0);
    write(repo, "src/new-file.ts", "b");
    write(repo, "ignored.txt", "c");

    const listed = listTreeFiles(repo);
    expect(listed).toContain("tracked.txt");
    expect(listed).toContain("src/new-file.ts");
    expect(listed).not.toContain("ignored.txt");

    const dest = scratch("wf-shallow-dest-");
    const copied = copyListedFiles(repo, dest, listed);
    expect(copied).toContain("src/new-file.ts");
    expect(fs.readFileSync(path.join(dest, "src", "new-file.ts"), "utf8")).toBe("b");
  });

  it("skips a listed path that is gone at copy time and one that became a directory, without error", () => {
    const root = scratch("wf-shallow-race-");
    write(root, "kept.txt", "k");
    write(root, "was-a-file/inner.txt", "inner"); // listed as a file, a directory by now
    const dest = scratch("wf-shallow-race-dest-");

    const copied = copyListedFiles(root, dest, ["vanished.txt", "was-a-file", "kept.txt"]);

    expect(copied).toEqual(["kept.txt"]);
    expect(fs.existsSync(path.join(dest, "vanished.txt"))).toBe(false);
    // a directory is never copied: nothing under it reaches the snapshot
    expect(fs.existsSync(path.join(dest, "was-a-file", "inner.txt"))).toBe(false);
  });

  it("keeps a new file that replaced a directory and skips the tracked child that vanished with it, in either order", () => {
    const root = scratch("wf-shallow-swap-");
    write(root, "src/feature", "now a file"); // src/feature/old.ts is still tracked, gone from the tree
    for (const order of [
      ["src/feature/old.ts", "src/feature"],
      ["src/feature", "src/feature/old.ts"],
    ]) {
      const dest = scratch("wf-shallow-swap-dest-");
      expect(copyListedFiles(root, dest, order)).toEqual(["src/feature"]);
      expect(fs.readFileSync(path.join(dest, "src", "feature"), "utf8")).toBe("now a file");
    }
  });

  it("still fails on an error that is not a vanished path", () => {
    const root = scratch("wf-shallow-err-");
    write(root, "a.txt", "a");
    const dest = scratch("wf-shallow-err-dest-");
    write(dest, "a.txt/blocker", "x"); // a.txt is a directory in the destination: the copy cannot land
    expect(() => copyListedFiles(root, dest, ["a.txt"])).toThrow();
  });
});
