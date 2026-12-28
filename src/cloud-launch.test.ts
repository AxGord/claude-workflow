// ENG-CLOUD-LAUNCH-AND-COLLECT: the start of one cloud session, against a stand-in `claude` in a real pseudo-terminal. The
// client gets a terminal, the brief as one argument and nothing typed; its link, its question or its refusal is the answer,
// and no process of it stays.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  asksPerson,
  briefRefusal,
  launchCloudSession,
  plainLine,
  sessionLinkIn,
} from "./cloud-launch.js";
import { cleanupDir } from "./test-helpers.js";

const ID = "session_01AbCdEfGhJkMnPqRsTuVwXy";
const LINK = `https://claude.ai/code/${ID}`;
/** The client's own words, as its terminal shows them. */
const CREATED = `Created cloud session: X\r\nView: ${LINK}?from=cli&m=0\r\nResume with: claude --teleport ${ID}\r\n`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) cleanupDir(d);
});

/** A stand-in `claude` first on PATH that runs `script` (sh); `seen` is a directory it may write to (`$SEEN`). */
function client(script: string) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-cloud-launch-")));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, "claude"), `#!/bin/sh\necho $$ > "$SEEN/pid"\n${script}\n`, {
    mode: 0o755,
  });
  const env = {
    ...process.env,
    PATH: `${dir}${path.delimiter}${process.env.PATH}`,
    SEEN: dir,
    CLAUDE_CODE_SESSION_ID: "mine",
  };
  const seen = (name: string): string => fs.readFileSync(path.join(dir, name), "utf8");
  const launch = (brief: string, timeoutMs = 30_000) =>
    launchCloudSession(
      { cwd: dir, brief, name: "LINE-1", model: "haiku", permissionMode: "auto" },
      { env, timeoutMs },
    );
  return { launch, seen };
}
/** The process is gone, or will be in a moment: the group was sent its signal. */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  return false;
}

describe.skipIf(process.platform === "win32")("launchCloudSession", () => {
  it("gives the client a terminal and the brief as one argument, and answers the session's link", async () => {
    const { launch, seen } = client(
      [
        '[ -t 0 ] && [ -t 1 ] && echo yes > "$SEEN/tty"',
        'printf "%s|" "$@" > "$SEEN/args"',
        'printf "%s" "${CLAUDE_CODE_SESSION_ID-unset} ${WF_CLOUD_BRIEF-unset}" > "$SEEN/env"',
        `printf '${CREATED.replaceAll("\r\n", "\\n")}'`,
      ].join("\n"),
    );
    const brief = "do 'it' \"now\" $(touch pwned) `id`\nsecond line \\ end";
    expect(await launch(brief)).toEqual({ kind: "started", link: LINK });
    expect(seen("tty")).toBe("yes\n");
    expect(seen("args")).toBe(
      `--permission-mode|auto|--model|haiku|--name|LINE-1|--cloud|${brief}|`,
    );
    expect(seen("env")).toBe("unset unset");
    expect(await gone(Number(seen("pid")))).toBe(true);
  });

  it("answers no question: the client is ended and the question comes back", async () => {
    const { launch, seen } = client(
      [
        'printf "\\033[1mDo you trust the files in this folder?\\033[0m\\n ❯ 1. Yes\\n   2. No\\n"',
        'read -r answer; printf "%s" "$answer" > "$SEEN/answered"',
        `printf '${CREATED.replaceAll("\r\n", "\\n")}'`,
      ].join("\n"),
    );
    const r = await launch("do it");
    expect(r).toEqual({
      kind: "asks",
      text: expect.stringContaining(
        "Do you trust the files in this folder? ❯ 1. Yes 2. No",
      ) as string,
    });
    expect(() => seen("answered")).toThrow(/ENOENT/);
    expect(await gone(Number(seen("pid")))).toBe(true);
  });

  it("a client that ends with no session is refused, one that says nothing is silent", async () => {
    const bad = await client('echo "Not signed in"; exit 1').launch("do it");
    expect(bad).toEqual({
      kind: "refused",
      text: expect.stringContaining("Not signed in") as string,
    });
    expect((bad as { text: string }).text).not.toContain("wf-cloud-ended");
    const mute = client("echo working; sleep 300");
    expect(await mute.launch("do it", 1500)).toMatchObject({ kind: "silent" });
    expect(await gone(Number(mute.seen("pid")))).toBe(true);
  });
});

describe("the client's screen", () => {
  it("the link is the whole id of the created session, never one the brief names", () => {
    expect(sessionLinkIn(CREATED, "")).toBe(LINK);
    expect(sessionLinkIn(`View: https://claude.ai/code/${ID.slice(0, 20)}`, "")).toBeUndefined();
    expect(sessionLinkIn(`> read ${ID} first\r\n`, `read ${ID} first`)).toBeUndefined();
  });

  it("a question is known by its menu, its yes/no or its words", () => {
    for (const q of ["Continue? (y/n)", "Enter to confirm · Esc to cancel", "❯\u001b[1C1. Upload"])
      expect(asksPerson(q)).toBe(true);
    expect(asksPerson(CREATED)).toBe(false);
  });

  it("its text becomes one plain line", () => {
    expect(plainLine("a\u0007\r\n\u202eb\t c", 99)).toBe("a b c");
    expect(plainLine("abcdef", 4)).toBe("abc…");
  });

  it("a brief that the client would read as something else is refused", () => {
    expect(briefRefusal("do it")).toBeNull();
    for (const b of [" \n", "--help me", ID, LINK, "x".repeat(130_000)])
      expect(briefRefusal(b)).not.toBeNull();
  });
});
