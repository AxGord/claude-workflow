// ENG-WIN-TEST-RUNNER: scripts/test-windows.sh runs a worker's vitest files on the Windows VM from its own worktree.
// The pieces that need no VM run for real here: the change detection (a fake `ssh` keeps a local directory as the VM's
// tree and answers the script's few remote commands, running the shipped apply.mjs on what the script uploaded), the
// unreachable path (a fake host that refuses) and the exit-code pass-through. A real run on the VM proves only that
// cmd, tar and node there accept the command lines the fake ssh can only match by their shape.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { barePath } from "./test-posix-shell.js";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "test-windows.sh");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The VM's side of the conversation, by the shape of the command: the reachability probe, the state read (manifest,
// then the lock and build hashes, each behind its marker as cmd's `echo` prints it, with a trailing space), the
// upload (an archive on stdin, then the shipped apply.mjs) and the run (logged, its hashes recorded when it
// succeeds, its exit code scripted).
const FAKE_SSH = `#!/bin/sh
for a; do cmd=$a; done
printf '%s\\n' "$cmd" >> "$FAKE/ssh.log"
if [ -f "$FAKE/down" ]; then echo "ssh: connect to host fake port 22: Connection refused" >&2; exit 255; fi
r=$FAKE/remote
case $cmd in
  'echo wf-win-ok') echo wf-win-ok ;;
  '(type '*)
    { cat "$r/.wf-sync/manifest" 2>/dev/null | sed 's/$/\\r/'
      printf '@@lock \\r\\n'; cat "$r/.wf-sync/lock-hash" 2>/dev/null
      printf '@@build \\r\\n'; cat "$r/.wf-sync/build-hash" 2>/dev/null
      printf '@@end \\r\\n'; } ;;
  *'tar -xf -'*)
    mkdir -p "$r" && cd "$r" && tar -xzf - 2>/dev/null && node .wf-sync/apply.mjs && echo "UPLOAD" >> "$FAKE/events" ;;
  *vitest*)
    printf '%s\\n' "$cmd" >> "$FAKE/run.log"
    # The chain is walked in the order the script wrote it, one step at a time: a hash is written when its own step is reached,
    # a step named in FAKE_FAIL_STEP ends the run there, and vitest ends it with FAKE_RUN_EXIT. A hash written after
    # vitest in the command is therefore never reached by a failing run.
    printf '%s\\n' "$cmd" | sed 's/ && /\\
/g' > "$FAKE/steps"
    while IFS= read -r step; do
      case $step in
        *'>.wf-sync\\lock-hash echo '*) k=lock ;;
        *'>.wf-sync\\build-hash echo '*) k=build ;;
        *vitest.mjs*) exit "\${FAKE_RUN_EXIT:-0}" ;;
        *) continue ;;
      esac
      [ "$FAKE_FAIL_STEP" = "$k" ] && exit 1
      h=\${step##*echo }
      printf '%s \\n' "$h" > "$r/.wf-sync/$k-hash"
    done < "$FAKE/steps"
    exit 0 ;;
  *) echo "fake ssh: unexpected command: $cmd" >&2; exit 97 ;;
esac
`;

// wf-run: takes the options up to `--` and runs the rest, noting which locks were asked for.
const FAKE_WF_RUN = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE/wf-run.log"
while [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`;

interface Fixture {
  readonly fake: string;
  readonly tree: string;
  readonly env: Record<string, string>;
  run(
    args: string[],
    extra?: Record<string, string>,
  ): { status: number | null; stdout: string; stderr: string };
  write(file: string, text: string): void;
  remove(file: string): void;
  runLog(): string[];
  readonly remote: string;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "wf-test-windows-"));
  dirs.push(root);
  const fake = join(root, "fake");
  const bin = join(root, "bin");
  const tree = join(root, "my-worktree");
  mkdirSync(join(fake, "remote"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(tree);
  writeFileSync(join(bin, "ssh"), FAKE_SSH);
  chmodSync(join(bin, "ssh"), 0o755);
  writeFileSync(join(bin, "fake-wf-run"), FAKE_WF_RUN);
  chmodSync(join(bin, "fake-wf-run"), 0o755);
  const env: Record<string, string> = {
    PATH: [bin, process.env.PATH ?? barePath()].join(delimiter),
    HOME: root,
    TMPDIR: root,
    FAKE: fake,
    WF_RUN: join(bin, "fake-wf-run"),
    WF_WIN_HOST: "fake-host",
    WF_WIN_CONNECT_TIMEOUT: "2",
  };
  const git = (...a: string[]) => {
    const r = spawnSync("git", a, { cwd: tree, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  };
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), text);
  };
  git("init", "-q");
  write(".gitignore", "build/\nnode_modules\n");
  write("package.json", '{"name":"x"}\n');
  write("package-lock.json", '{"lockfileVersion":3}\n');
  write("src/a.ts", "export const a = 1;\n");
  write("src/b.test.ts", "// b\n");
  write("docs/readme.md", "docs\n");
  git("add", ".");
  return {
    fake,
    tree,
    env,
    remote: join(fake, "remote"),
    write,
    remove: file => rmSync(join(tree, file)),
    run: (args, extra = {}) => {
      const r = spawnSync("sh", [SCRIPT, ...args], {
        cwd: tree,
        env: { ...env, ...extra },
        encoding: "utf8",
        timeout: 60_000,
      });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    runLog: () => {
      const f = join(fake, "run.log");
      return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n") : [];
    },
  };
}

describe("scripts/test-windows.sh", () => {
  it("an unreachable VM exits non-zero with one clear line and runs nothing", () => {
    const fx = fixture();
    writeFileSync(join(fx.fake, "down"), "");
    const r = fx.run(["src/b.test.ts"]);
    expect(r.status).toBe(69);
    expect(r.stderr.trim().split("\n")).toEqual([
      "test-windows: Windows VM unreachable — start it in VMware Fusion",
    ]);
    expect(r.stdout).toBe("");
    expect(existsSync(join(fx.fake, "wf-run.log"))).toBe(false);
    expect(fx.runLog()).toEqual([]);
  });

  it("a real unreachable host (a closed port, the real ssh) exits 69 with the same line", () => {
    const fx = fixture();
    const noFake = {
      WF_WIN_SSH: "ssh -p 1 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null",
    };
    const r = fx.run(["src/b.test.ts"], {
      ...noFake,
      PATH: process.env.PATH ?? barePath(),
      WF_WIN_HOST: "wf@127.0.0.1",
    });
    expect(r.status).toBe(69);
    expect(r.stderr.trim()).toBe(
      "test-windows: Windows VM unreachable — start it in VMware Fusion",
    );
  });

  it("a vitest exit of 255 is not mistaken for an unreachable VM", () => {
    const fx = fixture();
    const first = fx.run(["src/b.test.ts"], { FAKE_RUN_EXIT: "255" });
    expect(first.status).toBe(255);
    expect(first.stderr).not.toContain("unreachable");
  });

  it("passes vitest's exit code through, 0 and non-zero, and the output with it", () => {
    const fx = fixture();
    expect(fx.run(["src/b.test.ts"]).status).toBe(0);
    for (const code of ["1", "7"])
      expect(fx.run(["src/b.test.ts"], { FAKE_RUN_EXIT: code }).status).toBe(Number(code));
  });

  it("holds the VM's one slot through wf-run under a named lock", () => {
    const fx = fixture();
    fx.run(["src/b.test.ts"]);
    const log = readFileSync(join(fx.fake, "wf-run.log"), "utf8");
    expect(log).toMatch(/--lock windows-vm\b/);
    expect(log).toMatch(/--label test-windows\b/);
    expect(fx.run(["src/b.test.ts"], { WF_WIN_LOCK: "other-vm" }).status).toBe(0);
    expect(readFileSync(join(fx.fake, "wf-run.log"), "utf8")).toMatch(/--lock other-vm\b/);
  });

  it("sends the whole tree once, then nothing; a changed file travels alone; a deleted one is removed", () => {
    const fx = fixture();
    fx.write("untracked.txt", "new\n");
    fx.write("build/out.js", "ignored\n");
    const first = fx.run(["src/b.test.ts"]);
    expect(first.status).toBe(0);
    expect(first.stderr).toContain("sync: 7 changed, 0 deleted");
    for (const f of [
      "src/a.ts",
      "src/b.test.ts",
      "package.json",
      "untracked.txt",
      "docs/readme.md",
    ])
      expect(existsSync(join(fx.remote, f)), f).toBe(true);
    expect(existsSync(join(fx.remote, "build/out.js"))).toBe(false);

    const second = fx.run(["src/b.test.ts"]);
    expect(second.stderr).toContain("sync: nothing changed");

    fx.write("src/a.ts", "export const a = 2; // uncommitted\n");
    const third = fx.run(["src/b.test.ts"]);
    expect(third.stderr).toContain("sync: 1 changed, 0 deleted");
    expect(readFileSync(join(fx.remote, "src/a.ts"), "utf8")).toContain("uncommitted");

    fx.remove("docs/readme.md");
    const fourth = fx.run(["src/b.test.ts"]);
    expect(fourth.stderr).toContain("sync: 0 changed, 1 deleted");
    expect(existsSync(join(fx.remote, "docs/readme.md"))).toBe(false);
    expect(existsSync(join(fx.remote, "src/a.ts"))).toBe(true);
  });

  it("runs npm ci only when the lockfile changed and builds only when the sources changed", () => {
    const fx = fixture();
    const last = (): string => fx.runLog().at(-1) ?? "";
    const steps = (): string[] => ["npm ci", "npm run build"].filter(step => last().includes(step));
    expect(fx.run(["src/b.test.ts"]).status).toBe(0);
    expect(steps()).toEqual(["npm ci", "npm run build"]);

    expect(fx.run(["src/b.test.ts"]).status).toBe(0);
    expect(steps()).toEqual([]);

    fx.write("docs/readme.md", "docs changed\n");
    fx.run(["src/b.test.ts"]);
    expect(steps()).toEqual([]);

    // package.json alone: neither step (the install follows the lockfile, the build the sources).
    fx.write("package.json", '{"name":"x","description":"changed"}\n');
    fx.run(["src/b.test.ts"]);
    expect(steps()).toEqual([]);

    fx.write("src/a.ts", "export const a = 3;\n");
    fx.run(["src/b.test.ts"]);
    expect(steps()).toEqual(["npm run build"]);

    fx.write("tsconfig.json", '{"compilerOptions":{}}\n');
    fx.run(["src/b.test.ts"]);
    expect(steps()).toEqual(["npm run build"]);

    // the lockfile alone: an install, no build.
    fx.write("package-lock.json", '{"lockfileVersion":3,"changed":true}\n');
    fx.run(["src/b.test.ts"]);
    expect(steps()).toEqual(["npm ci"]);
  });

  it("records each step right after it succeeds: a failed vitest keeps both, a failed build keeps the install's, a failed install records nothing", () => {
    const fx = fixture();
    const last = (): string => fx.runLog().at(-1) ?? "";
    expect(fx.run(["src/b.test.ts"], { FAKE_RUN_EXIT: "1" }).status).toBe(1);
    expect(fx.run(["src/b.test.ts"]).status).toBe(0);
    expect(last()).not.toContain("npm ci");
    expect(last()).not.toContain("npm run build");

    fx.write("package-lock.json", '{"lockfileVersion":3,"again":true}\n');
    fx.write("src/a.ts", "export const a = 4;\n");
    expect(fx.run(["src/b.test.ts"], { FAKE_FAIL_STEP: "lock" }).status).toBe(1);
    // the failed install recorded nothing: the next run installs again, and its failed build keeps the install's hash.
    expect(fx.run(["src/b.test.ts"], { FAKE_FAIL_STEP: "build" }).status).toBe(1);
    expect(last()).toContain("npm ci");
    expect(fx.run(["src/b.test.ts"]).status).toBe(0);
    expect(last()).not.toContain("npm ci");
    expect(last()).toContain("npm run build");
  });

  it("hands the given args to vitest, each quoted, after `run`", () => {
    const fx = fixture();
    fx.run(["src/b.test.ts", "-t", "a name", "--maxWorkers", "1"]);
    expect(fx.runLog().at(-1)).toContain(
      'node node_modules\\vitest\\vitest.mjs run "src/b.test.ts" "-t" "a name" "--maxWorkers" "1"',
    );
  });

  it("refuses no args and an argument cmd cannot carry, before touching the VM", () => {
    const fx = fixture();
    for (const args of [[], ["a%PATH%"], ['a"b'], ["dir\\"]]) {
      const r = fx.run(args);
      expect(r.status, JSON.stringify(args)).toBe(64);
    }
    expect(existsSync(join(fx.fake, "ssh.log"))).toBe(false);
  });
});
