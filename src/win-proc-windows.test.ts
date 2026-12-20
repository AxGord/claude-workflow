import { afterEach, describe, expect, it, vi } from "vitest";
import { killAttemptMembers } from "./codex-processes.js";
import {
  parseWindowsTable,
  powershellPath,
  readWindowsAttempt,
  readWindowsTable,
  windowsKillTree,
  windowsTableScript,
} from "./host-tools.js";
import { selectOrphans, type ProcRow } from "./orphans.js";
import { isGroupAlive, killProcessGroup, processStart } from "./process.js";

// ENG-WIN-PROC: the Windows form of each process check, run on any OS by naming the platform and handing in
// the process runner. The real PowerShell is exercised on a Windows host by `win-proc-no-ps.test.ts` and the pool tests.

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const TAB = "\t";

describe("the Windows process table", () => {
  it("parses pid, parent, start, cpu (busy cores), cwd and the command line", () => {
    const text = [
      ["4", "0", "2026-12-20T10:00:00.0000000Z", "", "", "System"].join(TAB),
      [
        "812",
        "4",
        "2026-12-20T10:01:02.5000000Z",
        "2.5",
        "C:\\work\\wt\\",
        'node.exe -e "a"\tb',
      ].join(TAB),
      ["813", "4", "", "", "C:\\", "x"].join(TAB),
      "not a row",
      ["5", "1", "", "", ""].join(TAB),
      ["x", "1", "", "", "", "c"].join(TAB),
      "",
    ].join("\r\n");
    expect(parseWindowsTable(text)).toEqual([
      {
        pid: 4,
        ppid: 0,
        start: "2026-12-20T10:00:00.0000000Z",
        cpu: undefined,
        cwd: undefined,
        command: "System",
      },
      {
        pid: 812,
        ppid: 4,
        start: "2026-12-20T10:01:02.5000000Z",
        cpu: 2.5,
        cwd: "C:\\work\\wt",
        command: 'node.exe -e "a"\tb',
      },
      { pid: 813, ppid: 4, start: "", cpu: undefined, cwd: "C:\\", command: "x" },
    ]);
  });

  it("runs the PowerShell of the system with the script encoded, one query, no live counters", () => {
    const calls: { file: string; args: string[] }[] = [];
    const exec = (file: string, args: string[]) => {
      calls.push({ file, args });
      return `7${TAB}1${TAB}2026-12-20T00:00:00.0000000Z${TAB}0.5${TAB}${TAB}x`;
    };
    expect(readWindowsTable(false, exec)).toHaveLength(1);
    expect(readWindowsTable(true, exec)).toHaveLength(1);
    const scripts = calls.map(c => {
      expect(c.file).toBe(powershellPath());
      return Buffer.from(c.args[c.args.indexOf("-EncodedCommand") + 1], "base64").toString(
        "utf16le",
      );
    });
    expect(scripts[0]).toContain("Win32_Process");
    expect(scripts[0]).not.toContain("PerfProc");
    expect(scripts[0]).not.toContain("Add-Type");
    expect(scripts[1]).toContain("Add-Type");
    expect(scripts[1]).toContain(windowsTableScript(true));
  });
});

describe("process checks on a Windows host", () => {
  it("processStart is the creation time PowerShell prints; gone or failing is undefined; no ps is run", () => {
    const seen: string[] = [];
    const exec = (_file: string, args: string[]) => {
      seen.push(
        Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le"),
      );
      return "2026-12-20T10:00:00.0000000Z\r\n";
    };
    expect(processStart(4321, "win32", exec)).toBe("2026-12-20T10:00:00.0000000Z");
    expect(seen[0]).toContain("ProcessId=4321");
    expect(processStart(4321, "win32", () => "")).toBeUndefined();
    expect(
      processStart(4321, "win32", () => {
        throw new Error("powershell is not here");
      }),
    ).toBeUndefined();
  });

  it("a group is its leader: alive while the leader pid is, never a negative-pid signal", () => {
    const kill = vi.spyOn(process, "kill");
    expect(isGroupAlive(process.pid, "win32")).toBe(true);
    expect(isGroupAlive(0x7ffffffe, "win32")).toBe(false);
    expect(kill.mock.calls.every(([pid]) => pid > 0)).toBe(true);
  });

  it("killing a group ends the leader's whole tree with taskkill; the bare pid only when taskkill fails", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    const trees: number[] = [];
    killProcessGroup(4321, "SIGTERM", "win32", pid => (trees.push(pid), true));
    expect(trees).toEqual([4321]);
    expect(kill).not.toHaveBeenCalled();
    killProcessGroup(4321, "SIGKILL", "win32", () => false);
    expect(kill.mock.calls.map(c => c[0])).toEqual([-4321]);
  });

  it("taskkill runs /T /F on the pid, from the system directory", () => {
    const calls: { file: string; args: string[] }[] = [];
    expect(windowsKillTree(99, (file, args) => (calls.push({ file, args }), ""))).toBe(true);
    expect(calls[0]?.file.toLowerCase()).toContain("taskkill.exe");
    expect(calls[0]?.args).toEqual(["/PID", "99", "/T", "/F"]);
    expect(
      windowsKillTree(99, () => {
        throw new Error("no such process");
      }),
    ).toBe(false);
  });

  it("orphans: a backslash path, any case, whole paths only; a sibling sharing the prefix is not the worktree", () => {
    const row = (pid: number, command: string): ProcRow => ({
      pid,
      ppid: 2,
      stat: "",
      command,
    });
    const table = [
      row(10, "node.exe C:\\Work\\wt\\dist\\server.js"),
      row(11, "node.exe c:/work/wt/x.js"),
      row(12, "node.exe C:\\work\\wt-other\\x.js"),
      row(13, "node.exe D:\\C:\\work\\wt\\x.js"),
      row(14, "node.exe other.js"),
    ];
    const found = selectOrphans(
      table,
      new Map([[14, "C:\\WORK\\wt\\sub"]]),
      ["C:\\work\\wt"],
      999,
      true,
    );
    expect(found.map(o => [o.pid, o.by])).toEqual([
      [10, "cmd"],
      [11, "cmd"],
      [14, "cwd"],
    ]);
  });
});

describe("the Codex sweep on Windows", () => {
  const ID = "00000000-0000-4000-8000-000000000000";

  it("reads the environments through PowerShell with the attempt's markers, scrubbed of its own", () => {
    const calls: { script: string; env: NodeJS.ProcessEnv | undefined }[] = [];
    const exec = (_file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      calls.push({
        script: Buffer.from(args[args.indexOf("-EncodedCommand") + 1], "base64").toString(
          "utf16le",
        ),
        env: options.env,
      });
      return `812${TAB}1\r\n900${TAB}2\r\n`;
    };
    vi.stubEnv("WF_CODEX_ATTEMPT", ID);
    expect(readWindowsAttempt(ID, exec)).toEqual([
      { pid: 812, attempt: true, supervisor: false },
      { pid: 900, attempt: false, supervisor: true },
    ]);
    expect(calls[0]?.script).toContain(`'WF_CODEX_ATTEMPT=${ID}','WF_CODEX_SUPERVISOR=${ID}'`);
    expect(calls[0]?.env?.WF_CODEX_ATTEMPT).toBeUndefined();
  });

  it("a drained attempt is empty: nothing is signalled", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(killAttemptMembers(ID, "win32", () => [])).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });

  it("survivors are killed and the attempt is not yet empty; a live supervisor keeps it open", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    expect(
      killAttemptMembers(ID, "win32", () => [
        { pid: 812, attempt: true, supervisor: false },
        { pid: 813, attempt: true, supervisor: false },
      ]),
    ).toBe(false);
    expect(kill.mock.calls).toEqual([
      [812, "SIGKILL"],
      [813, "SIGKILL"],
    ]);
    kill.mockClear();
    expect(
      killAttemptMembers(ID, "win32", () => [{ pid: 900, attempt: false, supervisor: true }]),
    ).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });
});
