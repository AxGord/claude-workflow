// ENG-CODEX-IMAGE-JUDGE: a Codex run may carry images (`--image`), and `wf-codex judge` is a shadow look at
// screenshots that writes MATCH, MISMATCH or SKIPPED and exits 0 whatever Codex did.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseCodexArgs,
  parseJudgeArgs,
  parseVerdict,
  runCodex,
  runJudge,
  type JudgeOptions,
} from "./codex-cli.js";
import { publishCodexLaunch } from "./codex-processes.js";
import { CODEX_PREAMBLE, codexExecArgs } from "./codex.js";
import { runCommand } from "./pool-command.js";
import { isolatePoolDir } from "./test-helpers.js";

vi.mock("./pool-command.js", { spy: true });

const dirs: string[] = [];
let restorePool = (): void => {};
let ownerWas: string | undefined;
beforeEach(() => {
  restorePool = isolatePoolDir().restore;
  ownerWas = process.env.WF_OWNER_PID;
  process.env.WF_OWNER_PID = String(process.pid);
});
afterEach(() => {
  vi.restoreAllMocks();
  restorePool();
  if (ownerWas === undefined) delete process.env.WF_OWNER_PID;
  else process.env.WF_OWNER_PID = ownerWas;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Scratch {
  readonly dir: string;
  readonly repo: string;
  readonly png: string;
  readonly brief: string;
  readonly out: string;
}

/** A throwaway project whose `codex` settings are `codex`, with one image and one brief file. */
function scratch(codex: object = {}): Scratch {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-codex-judge-test-")));
  dirs.push(dir);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".claude", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(dir, "home1"));
  fs.mkdirSync(path.join(dir, "home2"));
  fs.writeFileSync(
    path.join(repo, ".claude", "workflows", "settings.yaml"),
    JSON.stringify({ codex }),
  );
  const png = path.join(dir, "shot.png");
  fs.writeFileSync(png, "not really a png");
  const brief = path.join(dir, "brief.txt");
  fs.writeFileSync(brief, "The page shows a red button.\n");
  return { dir, repo, png, brief, out: path.join(dir, "verdict.txt") };
}

interface Launch {
  readonly args: string[];
  readonly input: string;
  readonly account: string;
}

/** Stub the Codex launch: `reply` answers each launch with an exit code and the final message it writes. */
function stubCodex(
  reply: (n: number) => { code: number; message?: string; error?: string },
): Launch[] {
  const launches: Launch[] = [];
  vi.mocked(runCommand).mockImplementation(
    (_cmd, argv, _options, _threads, _attach, _quiet, io) => {
      publishCodexLaunch(io!.env);
      const args = argv.slice(2);
      const { code, message, error } = reply(launches.length);
      launches.push({ args, input: io!.input, account: io!.env.CODEX_HOME ?? "" });
      const last = args[args.indexOf("-o") + 1];
      if (message !== undefined) fs.writeFileSync(last, message);
      if (error !== undefined)
        io!.stdout(Buffer.from(JSON.stringify({ type: "turn.failed", error: { message: error } })));
      return Promise.resolve({ code });
    },
  );
  return launches;
}

function judgeOptions(s: Scratch, extra: Partial<JudgeOptions> = {}): JudgeOptions {
  return {
    images: [s.png],
    brief: s.brief,
    out: s.out,
    cwd: s.repo,
    accounts: ["w1"],
    waitTimeoutSec: 5,
    attemptTimeoutSec: 5,
    ...extra,
  };
}

/** A project whose accounts map to temp homes, so no run touches a real Codex home. */
function projectOf(s: Scratch, extra: object = {}): string {
  const codex = {
    accounts: { w1: path.join(s.dir, "home1"), w2: path.join(s.dir, "home2") },
    default_account: ["w1", "w2"],
    ...extra,
  };
  fs.writeFileSync(
    path.join(s.repo, ".claude", "workflows", "settings.yaml"),
    JSON.stringify({ codex }),
  );
  return s.repo;
}

describe("images on a Codex run", () => {
  const spec = {
    model: "codex:m",
    effort: "high",
    cwd: "/w",
    addDirs: [],
    pluginRoot: "/p",
    mcpEnv: {},
    toolTimeoutSec: 60,
  };

  it("`codexExecArgs` passes each image as its own `--image`, each followed by a flag, and none by default", () => {
    expect(codexExecArgs(spec)).not.toContain("--image");
    const args = codexExecArgs({ ...spec, images: ["/a.png", "/b.png"] });
    const at = args.flatMap((a, i) => (a === "--image" ? [i] : []));
    expect(at.map(i => args[i + 1])).toEqual(["/a.png", "/b.png"]);
    for (const i of at) expect(args[i + 2].startsWith("-")).toBe(true);
    expect(args.at(-1)).toBe("-");
  });

  it("`--image` must be an absolute path to an existing file, else a named error", () => {
    const s = scratch();
    const run = (image: string) =>
      parseCodexArgs(
        [
          "--account",
          "w1",
          "--model",
          "codex:m",
          "--effort",
          "high",
          "--prompt",
          "x",
          "--image",
          image,
        ],
        s.repo,
      );
    expect(run(s.png).images).toEqual([s.png]);
    expect(() => run("shot.png")).toThrow(/--image "shot.png": not an absolute path/);
    expect(() => run(path.join(s.dir, "gone.png"))).toThrow(/gone\.png": no such file/);
    expect(() => run(s.dir)).toThrow(/not a file/);
  });

  it("a run passes its images to Codex and keeps the stage preamble", async () => {
    const s = scratch();
    const repo = projectOf(s);
    const launches = stubCodex(() => ({ code: 0 }));
    const code = await runCodex(
      parseCodexArgs(
        [
          "--account",
          "w1",
          "--model",
          "codex:m",
          "--effort",
          "high",
          "--prompt",
          "look",
          "--image",
          s.png,
        ],
        repo,
      ),
    );
    expect(code).toBe(0);
    const { args, input } = launches[0];
    expect(args[args.indexOf("--image") + 1]).toBe(s.png);
    expect(input).toBe(`${CODEX_PREAMBLE}look`);
  });
});

describe("parseVerdict", () => {
  it("takes MATCH or MISMATCH from the first non-empty line, markdown marks aside, and keeps the reasons", () => {
    expect(parseVerdict("MATCH\nAll there.")).toEqual({ verdict: "MATCH", reasons: "All there." });
    expect(parseVerdict("\n**MISMATCH**: the button is blue\nmore")).toEqual({
      verdict: "MISMATCH",
      reasons: "the button is blue\nmore",
    });
    expect(parseVerdict("MISMATCH")).toEqual({ verdict: "MISMATCH", reasons: "" });
  });

  it("refuses an answer whose first line is not a verdict, or only mentions one later", () => {
    expect(parseVerdict("")).toBeUndefined();
    expect(parseVerdict("Looks fine.\nMATCH")).toBeUndefined();
    expect(parseVerdict("MATCHING the brief")).toBeUndefined();
  });
});

describe("parseJudgeArgs", () => {
  it("needs --images, --brief and --out, and splits the images on a comma", () => {
    const o = parseJudgeArgs(["--images", "/a.png, /b.png,", "--brief", "b", "--out", "o"], "/cwd");
    expect(o.images).toEqual(["/a.png", "/b.png"]);
    expect(o.brief).toBe(path.resolve("/cwd", "b"));
    expect(o.out).toBe(path.resolve("/cwd", "o"));
    expect(o.waitTimeoutSec).toBeGreaterThan(0);
    expect(() => parseJudgeArgs(["--images", "/a.png", "--brief", "b"], "/cwd")).toThrow(
      /requires --out/,
    );
    expect(() =>
      parseJudgeArgs(["--images", "/a.png", "--brief", "b", "--out", "o", "--x"], "/cwd"),
    ).toThrow(/unknown argument --x/);
  });
});

describe("wf-codex judge", () => {
  it("writes the verdict first, then the reasons, and exits 0; the brief is the whole prompt", async () => {
    const s = scratch();
    const repo = projectOf(s);
    const launches = stubCodex(() => ({ code: 0, message: "MATCH\nThe red button is there.\n" }));
    const code = await runJudge(judgeOptions(s, { cwd: repo }));
    expect(code).toBe(0);
    expect(fs.readFileSync(s.out, "utf8")).toBe("MATCH\nThe red button is there.\n");
    const { args, input } = launches[0];
    expect(args[args.indexOf("--image") + 1]).toBe(s.png);
    expect(input).toContain("The page shows a red button.");
    expect(input).toContain(s.png);
    expect(input).not.toContain(CODEX_PREAMBLE);
  });

  it("writes MISMATCH the same way", async () => {
    const s = scratch();
    const repo = projectOf(s);
    stubCodex(() => ({ code: 0, message: "MISMATCH\nThe button is blue.\n" }));
    expect(await runJudge(judgeOptions(s, { cwd: repo }))).toBe(0);
    expect(fs.readFileSync(s.out, "utf8")).toBe("MISMATCH\nThe button is blue.\n");
  });

  it("takes the account chain of codex.default_account when the call names none", async () => {
    const s = scratch();
    const repo = projectOf(s);
    const launches = stubCodex(() => ({ code: 0, message: "MATCH\n" }));
    await runJudge(judgeOptions(s, { cwd: repo, accounts: undefined }));
    expect(fs.readFileSync(s.out, "utf8")).toBe("MATCH\n");
    expect([path.join(s.dir, "home1"), path.join(s.dir, "home2")]).toContain(launches[0].account);
  });

  it("an answer that does not start with a verdict is SKIPPED, with the answer", async () => {
    const s = scratch();
    const repo = projectOf(s);
    stubCodex(() => ({ code: 0, message: "I think it looks fine.\n" }));
    expect(await runJudge(judgeOptions(s, { cwd: repo }))).toBe(0);
    const text = fs.readFileSync(s.out, "utf8");
    expect(text.startsWith("SKIPPED: ")).toBe(true);
    expect(text).toContain("I think it looks fine.");
  });

  it("a limit on every account is SKIPPED with exit 0, even when the project waits on a limit", async () => {
    const s = scratch();
    const repo = projectOf(s, { on_failure: "wait" });
    const launches = stubCodex(() => ({
      code: 1,
      error: "You've hit your usage limit. Try again at 9:05 PM.",
    }));
    expect(await runJudge(judgeOptions(s, { cwd: repo, accounts: ["w1", "w2"] }))).toBe(0);
    expect(fs.readFileSync(s.out, "utf8")).toMatch(
      /^SKIPPED: every Codex account is at its usage limit/,
    );
    expect(launches).toHaveLength(2);
  });

  it("a Codex failure is SKIPPED with its reason and exit 0, one attempt even when the project waits", async () => {
    const s = scratch();
    const repo = projectOf(s, { on_failure: "wait" });
    const launches = stubCodex(() => ({ code: 1, error: "boom" }));
    expect(await runJudge(judgeOptions(s, { cwd: repo }))).toBe(0);
    expect(fs.readFileSync(s.out, "utf8")).toMatch(/^SKIPPED: Codex exited 1: boom\n$/);
    expect(launches).toHaveLength(1);
  });

  it("a missing image, a missing brief or no account is SKIPPED before Codex starts", async () => {
    const s = scratch();
    const repo = projectOf(s);
    const launches = stubCodex(() => ({ code: 0, message: "MATCH\n" }));
    await runJudge(judgeOptions(s, { cwd: repo, images: [path.join(s.dir, "gone.png")] }));
    expect(fs.readFileSync(s.out, "utf8")).toMatch(
      /^SKIPPED: --images ".*gone\.png": no such file\n$/,
    );
    await runJudge(judgeOptions(s, { cwd: repo, brief: path.join(s.dir, "gone.txt") }));
    expect(fs.readFileSync(s.out, "utf8")).toMatch(/^SKIPPED: .*gone\.txt/);
    const bare = scratch({});
    await runJudge(judgeOptions(bare, { accounts: undefined }));
    expect(fs.readFileSync(bare.out, "utf8")).toMatch(/^SKIPPED: no Codex account/);
    expect(launches).toHaveLength(0);
  });
});
