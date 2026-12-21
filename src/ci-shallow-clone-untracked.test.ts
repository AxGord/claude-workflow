import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_SUITE = path.join(ROOT, "src", "ci-shallow-clone-tests.test.ts");
const REAL_COPY = path.join(ROOT, "src", "test-shallow-copy.ts");

const run = (cwd: string, cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env) =>
  spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 150_000 });

// ENG-SHALLOW-COPY-UNTRACKED-NEW-FILES: the depth-1 snapshot a check takes BEFORE committing must hold
// an untracked, not-ignored new file that a copied test imports. The scenario is built in a scratch repo
// (the real suite file, its two helpers stubbed, a one-line test that imports a file nobody has added yet)
// and the real suite is run there: the symptom is the inner "passes in a depth-1 clone" test failing red.
describe("the depth-1 snapshot of a tree that holds an untracked new file", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("copies the untracked new file a copied test imports", () => {
    const host = fs.mkdtempSync(path.join(os.tmpdir(), "wf-untracked-host-"));
    dirs.push(host);
    const w = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(host, rel)), { recursive: true });
      fs.writeFileSync(path.join(host, rel), text);
    };
    w(".gitignore", "node_modules\ndocs/.vitepress/.temp\n");
    w(
      "src/test-helpers.ts",
      `import { spawnSync } from "node:child_process";
export function spawnChild(cmd: string, args: string[], options: any) {
  const r = spawnSync(cmd, args, { ...options, encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
`,
    );
    w(
      "src/test-posix-shell.ts",
      `import path from "node:path";
export function vitestEntry(root: string): string {
  return path.join(root, "node_modules", "vitest", "vitest.mjs");
}
`,
    );
    w(
      "vitest.config.ts",
      `import { defineConfig } from "vitest/config";
export default defineConfig({ test: { include: ["src/**/*.test.ts"] } });
`,
    );
    w("package.json", '{ "type": "module" }\n');
    // stands in for skill-rename-workflow-authoring.test.ts: it imports a module added in the same change
    w(
      "src/skill-rename-workflow-authoring.test.ts",
      `import { it, expect } from "vitest";
import { added } from "./brand-new-module.js";
it("imports the new module", () => { expect(added).toBe(1); });
`,
    );
    fs.copyFileSync(REAL_SUITE, path.join(host, "src", "ci-shallow-clone-tests.test.ts"));
    fs.copyFileSync(REAL_COPY, path.join(host, "src", "test-shallow-copy.ts"));
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(host, "node_modules"));

    const g = (...a: string[]) =>
      run(host, "git", [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "commit.gpgsign=false",
        ...a,
      ]);
    expect(g("init", "-q").status).toBe(0);
    expect(g("add", "-A").status).toBe(0);
    expect(g("commit", "-q", "-m", "base").status).toBe(0);
    // the change under check: a new file, not yet committed and not ignored
    w("src/brand-new-module.ts", "export const added = 1;\n");
    const st = g("status", "--porcelain", "-uall");
    expect(st.stdout).toContain("?? src/brand-new-module.ts");

    const r = run(
      host,
      process.execPath,
      [
        path.join(host, "node_modules", "vitest", "vitest.mjs"),
        "run",
        "--maxWorkers=1",
        "src/ci-shallow-clone-tests.test.ts",
        "-t",
        "passes in a depth-1 clone",
      ],
      { ...process.env, CI: "1" },
    );
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    // the inner run in the snapshot must find ./brand-new-module.js
    expect(out, out).not.toMatch(/Failed to resolve import|Cannot find module|brand-new-module/);
    expect(r.status, out).toBe(0);
  }, 170_000);
});
