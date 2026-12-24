import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
/**
 * The paths of the tree at `root` that a depth-1 clone of it would hold once the change under check is
 * committed: tracked plus untracked-and-not-ignored, so a check run BEFORE the commit sees a new file.
 */
export function listTreeFiles(root) {
    // plain spawnSync, not test-helpers.ts: tsconfig.json leaves that file out of the build, and an import of it pulls it back in
    const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 1 << 28,
        timeout: 60_000,
    });
    if (listed.status !== 0)
        throw new Error(`git ls-files failed: ${listed.stderr}`);
    return [...new Set(listed.stdout.split("\0").filter(Boolean))];
}
const SKIPPED = new Set(["ENOENT", "EISDIR", "ERR_FS_EISDIR", "ENOTDIR"]);
/**
 * Copies each listed path from `root` into `dest`, one file at a time and never a directory: a scratch
 * file another test removes meanwhile (gone at copy time) or a path that became a directory is skipped,
 * so a concurrent test of the suite can never fail the copy. Returns the paths copied.
 */
export function copyListedFiles(root, dest, rels) {
    const copied = [];
    for (const rel of rels) {
        const from = path.join(root, rel);
        const to = path.join(dest, rel);
        try {
            // the source first: a vanished child must not create the destination directories a new file of the same name needs
            if (fs.lstatSync(from).isDirectory())
                continue;
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.cpSync(from, to, { verbatimSymlinks: true });
            copied.push(rel);
        }
        catch (e) {
            const code = e.code ?? "";
            if (!SKIPPED.has(code))
                throw e;
        }
    }
    return copied;
}
