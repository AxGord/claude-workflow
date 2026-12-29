import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WIN = process.platform === "win32";

// A `claude` started from an exec step inherits WF_OWNER_PID of the outer Claude Code process. This process stands
// for the outer one; the nested one is a real process that runs the real hooks as its children.
const OUTER = process.pid;

const NESTED_HOST = `
const { spawnSync } = require("node:child_process");
const [node, hooks, name, claudePid, ...events] = process.argv.slice(2);
if (name === "claude") process.title = name;
const env = { ...process.env, CLAUDECODE: "1" };
if (claudePid === "set") env.CLAUDE_PID = String(process.pid);
else delete env.CLAUDE_PID;
for (const e of events) {
  const { hook, payload } = JSON.parse(e);
  const script = hooks + "/" + hook + ".mjs";
  const options = { env, input: JSON.stringify(payload) + "\\n", encoding: "utf8" };
  const r = process.platform === "win32"
    ? spawnSync(node, [script], options)
    : spawnSync("/bin/sh", ["-c", '"$0" "$1"', node, script], options);
  if (r.status !== 0) { process.stderr.write(r.stderr); process.exit(1); }
}
`;

/** How the nested process can be told apart: by its name, by the `CLAUDE_PID` it gives its hooks, or both. */
const NESTED = [
  { as: "a process named claude that gives no CLAUDE_PID", name: "claude", claudePid: "unset" },
  { as: "a process of another name that gives its CLAUDE_PID", name: "host", claudePid: "set" },
];

describe("a nested Claude Code and the outer process's state", () => {
  let dir: string;
  let state: string;
  let env: NodeJS.ProcessEnv;

  const start = (session_id: string, extra: object = {}) => ({
    hook: "workflow-start",
    payload: { source: "startup", session_id, ...extra },
  });
  const end = (session_id: string) => ({
    hook: "workflow-cleanup",
    payload: { session_id, reason: "other" },
  });

  const wake = `pickup-wake-outer-conv-${OUTER}`;
  const inState = (name: string) => path.join(state, name);
  const read = (name: string) =>
    fs.existsSync(inState(name)) ? fs.readFileSync(inState(name), "utf8") : null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-nested-"));
    state = path.join(dir, "state");
    fs.mkdirSync(state);
    env = {
      ...process.env,
      HOME: path.join(dir, "home"),
      STATE_DIR: state,
      WF_STATE_DIR: state,
      CLAUDE_CONFIG_DIR: path.join(dir, "config"),
      CLAUDE_PLUGIN_ROOT: ROOT,
      CLAUDE_SKILLS_DIR: "",
      WF_OWNER_PID: String(OUTER),
    };
    const session = (id: string, extra: object) =>
      fs.writeFileSync(
        inState(`${id}.json`),
        JSON.stringify({
          session_id: id,
          stack: [{ workflow: "w", current_state: "s", state_visits: {}, total_transitions: 0 }],
          active_frame: 0,
          started_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          history: [],
          overrides: {},
          context: {},
          claude_session_id: "outer-conv",
          ...extra,
        }),
      );
    session("aaaa1111", { context: { claude_code_pid: OUTER } });
    session("bbbb2222", { parent_session_id: "aaaa1111" });
    fs.writeFileSync(inState(`claude-session-${OUTER}`), "outer-conv\n");
    fs.writeFileSync(inState(`context-epoch-${OUTER}`), "1.1\n");
    fs.writeFileSync(inState(wake), "{}\n");
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function nestedClaude(how: (typeof NESTED)[number], ...events: object[]) {
    const bin = path.join(dir, WIN ? `${how.name}.exe` : how.name);
    // a symlink needs a privilege on Windows, where the image name is the file's own
    if (WIN) fs.copyFileSync(process.execPath, bin);
    else fs.symlinkSync(process.execPath, bin);
    const script = path.join(dir, "nested.cjs");
    fs.writeFileSync(script, NESTED_HOST);
    const r = spawnSync(
      bin,
      [
        script,
        process.execPath,
        path.join(ROOT, "hooks"),
        how.name,
        how.claudePid,
        ...events.map(e => JSON.stringify(e)),
      ],
      { env, encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
  }

  /** The hook run by the owner itself: no other Claude Code between it and this process. */
  function ownerHook(event: { hook: string; payload: object }, more: NodeJS.ProcessEnv = {}) {
    const r = spawnSync(process.execPath, [path.join(ROOT, "hooks", `${event.hook}.mjs`)], {
      env: { ...env, ...more },
      input: JSON.stringify(event.payload) + "\n",
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  }

  const outerState = () => ({
    sessions: ["aaaa1111", "bbbb2222"].map(id => {
      const s = JSON.parse(read(`${id}.json`)!) as {
        suspended_at?: string;
        claude_session_id?: string;
      };
      return { id, suspended: s.suspended_at != null, conversation: s.claude_session_id };
    }),
    marker: read(`claude-session-${OUTER}`),
    epochKept: fs.existsSync(inState(`context-epoch-${OUTER}`)),
    wakeKept: fs.existsSync(inState(wake)),
  });

  const untouched = {
    sessions: [
      { id: "aaaa1111", suspended: false, conversation: "outer-conv" },
      { id: "bbbb2222", suspended: false, conversation: "outer-conv" },
    ],
    marker: "outer-conv\n",
    epochKept: true,
    wakeKept: true,
  };

  const suspendedAs = (conversation: string) => ({
    sessions: [
      { id: "aaaa1111", suspended: true, conversation },
      { id: "bbbb2222", suspended: true, conversation },
    ],
    marker: null,
    epochKept: false,
    wakeKept: false,
  });

  describe.each(NESTED)("$as", how => {
    it("its session end suspends no outer session, removes no outer marker and drops no wake", () => {
      nestedClaude(how, end("nested-conv"));
      expect(outerState()).toEqual(untouched);
      expect(read("pickup-wake.log")).toBeNull();
    });

    it("its session start writes under its own pid and nothing under the outer one", () => {
      nestedClaude(how, start("nested-conv"));
      expect(outerState()).toEqual(untouched);
      expect(read(`context-epoch-${OUTER}`)).toBe("1.1\n");
      const markers = fs
        .readdirSync(state)
        .filter(n => n.startsWith("claude-session-") && n !== `claude-session-${OUTER}`);
      expect(markers.map(read)).toEqual(["nested-conv\n"]);
    });
  });

  it("a session end of another conversation than the recorded one touches nothing", () => {
    ownerHook(end("nested-conv"));
    expect(outerState()).toEqual(untouched);
    expect(read("pickup-wake.log")).toBeNull();
  });

  it("control: the owner's own session end still suspends its sessions", () => {
    ownerHook(end("outer-conv"));
    expect(outerState()).toEqual(suspendedAs("outer-conv"));
  });

  // the wake of the outer conversation moves to the new id with a handover
  const suspended = (conversation: string) => ({
    ...suspendedAs(conversation),
    wakeKept: expect.any(Boolean) as boolean,
  });

  it("the owner's session end suspends after /clear changed its conversation", () => {
    fs.rmSync(inState(wake)); // the fixture's record is no real one: a handover would refuse to move it
    expect(ownerHook(start("cleared-conv", { source: "clear" }))).not.toContain("HANDOVER FAILED");
    expect(read(`claude-session-${OUTER}`)).toBe("cleared-conv\n");
    ownerHook(end("cleared-conv"));
    expect(outerState()).toEqual(suspended("cleared-conv"));
    expect(read(`claude-ids-${OUTER}`)).toBeNull();
  });

  it("the owner's session end suspends after a handover that failed and kept the old marker", () => {
    const out = ownerHook(start("cleared-conv", { source: "clear" }), {
      CLAUDE_PLUGIN_ROOT: path.join(dir, "no-build"),
    });
    expect(out).toContain("WORKFLOW HANDOVER FAILED");
    expect(read(`claude-session-${OUTER}`)).toBe("outer-conv\n");
    ownerHook(end("cleared-conv"));
    expect(outerState()).toEqual(suspended("cleared-conv"));
  });

  it("the owner's session end suspends when it names the id of its resumed transcript", () => {
    const original = "0f0f0f0f-1111-2222-3333-444444444444";
    ownerHook(
      start("outer-conv", {
        source: "compact",
        transcript_path: path.join(dir, `${original}.jsonl`),
      }),
    );
    ownerHook(end(original));
    expect(outerState()).toEqual(suspended(original));
  });
});
