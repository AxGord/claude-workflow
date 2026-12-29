// The engine's static check refuses a home directory a change adds under any name but the placeholder,
// so the leak scan before a push never meets one that is already in the history. `npm run check:static` is
// run for real, with the package's own script line, in a throwaway repository whose `master` is the base of
// the change; the other steps of the check are stubbed.
//
// Every home path below is assembled at run time: a literal one here would itself be a line the check refuses.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = (name: string) => ["", "home", name].join("/");
const macHome = (name: string) => ["", "Users", name].join("/");

const OLD = "docs/old-home.md";
const oldLine = `An old fixture: ${home("u")}`;
const oldLines = [oldLine, "one", "two", "three", "four"];

let dir: string;

function git(...args: string[]): string {
  const config = [
    "user.name=probe",
    "user.email=probe@example.com",
    "commit.gpgsign=false",
    "core.autocrlf=false",
  ];
  return execFileSync("git", [...config.flatMap(c => ["-c", c]), ...args], {
    cwd: dir,
    encoding: "utf8",
  });
}

function put(file: string, lines: string[]): void {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), lines.map(l => `${l}\n`).join(""));
}

function commitOn(branch: string, files: Record<string, string[]>): void {
  git("checkout", "-q", "-b", branch, "master");
  for (const [file, lines] of Object.entries(files)) put(file, lines);
  git("add", "-A");
  git("commit", "-q", "-m", branch);
}

function checkStatic(): { status: number | null; output: string } {
  const run = spawnSync("npm", ["run", "check:static"], {
    cwd: dir,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "wf-home-path-"));
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const stub = "node -e 0";
  put("package.json", [
    JSON.stringify({ scripts: { ...scripts, "format:check": stub, lint: stub, scan: stub } }),
  ]);
  // An empty file stands for the compiler of the `tsc --noEmit` step: nothing is compiled anywhere.
  put("node_modules/typescript7/bin/tsc", []);
  put(".gitignore", ["node_modules"]);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(
    join(root, "scripts", "check-home-paths.mjs"),
    join(dir, "scripts", "check-home-paths.mjs"),
  );
  put(OLD, oldLines);
  git("init", "-q", "-b", "master");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("tag", "base");
}, 60_000);

afterEach(() => {
  git("reset", "-q", "--hard");
  git("clean", "-q", "-f", "-d");
  git("checkout", "-q", "-B", "master", "base");
});

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("npm run check:static on the home directories a change adds", () => {
  it("passes the placeholder name, an old line that only moved and a longer name", () => {
    commitOn("eng/allowed", {
      [OLD]: [`A new line: ${home("me")}`, `Another: "${macHome("me")}/dir"`, ...oldLines],
      "docs/url.md": [
        `See https://example.com${home("x")}/ for more.`,
        `A sentence ends at ${home("me")}. Next one.`,
        `A placeholder: ${macHome("<name>")}`,
      ],
    });
    const { status, output } = checkStatic();
    expect(status, output).toBe(0);
  }, 60_000);

  it("fails on any other name, naming the file, the line and the placeholder to use", () => {
    const pad = Array.from({ length: 6 }, (_, i) => `# pad ${i}`);
    const added: Record<string, string> = {
      "src/probe.ts": `export const probeHome = "${home("u")}";`,
      "scripts/probe.sh": `# ${macHome("someone")}/work`,
      "hooks/probe.sh": `# cd ${home("some.one")}`,
      "templates/probe.yaml": `# '${macHome("some-one_2")}'`,
      "docs/probe page.md": `A home: ${home("u")}/x`,
      // A dot is part of the name, as in the push scan.
      "docs/elided.md": `An elided path: ${macHome("...")}`,
      "docs/ticked.md": `A \`${macHome("...")}\` path`,
      "docs/quoted.md": `A "${home("...")}" path`,
      "docs/stop.md": `It ends the line: ${home("me")}.`,
      "docs/crlf.md": `A home: ${home("u")}\r`,
    };
    commitOn(
      "eng/refused",
      Object.fromEntries(Object.entries(added).map(([file, line]) => [file, [...pad, line]])),
    );
    const { status, output } = checkStatic();
    expect(status, output).not.toBe(0);
    for (const file of Object.keys(added)) expect(output).toContain(`${file}:7:`);
    expect(output).toContain(home("me"));
    expect(output).toContain(macHome("me"));
  }, 60_000);

  it("judges an edit not committed yet and a file git does not track yet", () => {
    put(OLD, [...oldLines, home("edited")]);
    put("docs/new.md", ["first", home("untracked")]);
    const { status, output } = checkStatic();
    expect(status, output).not.toBe(0);
    expect(output).toContain(`${OLD}:6:`);
    expect(output).toContain("docs/new.md:2:");
  }, 60_000);

  it("does not judge the old lines of a renamed file", () => {
    git("checkout", "-q", "-b", "eng/renamed");
    renameSync(join(dir, OLD), join(dir, "docs/renamed.md"));
    git("add", "-A");
    git("commit", "-q", "-m", "rename");
    const { status, output } = checkStatic();
    expect(status, output).toBe(0);
  }, 60_000);

  it("takes origin/master as the base of a checkout that has no master", () => {
    commitOn("eng/cloud", { "docs/cloud.md": [home("cloud")] });
    git("update-ref", "refs/remotes/origin/master", "base");
    git("branch", "-q", "-D", "master");
    const { status, output } = checkStatic();
    git("update-ref", "-d", "refs/remotes/origin/master");
    expect(status, output).not.toBe(0);
    expect(output).toContain("docs/cloud.md:1:");
  }, 60_000);
});
