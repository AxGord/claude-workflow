import koffi from "koffi";
import { expect, it, vi } from "vitest";
import { darwinFamily } from "./codex-darwin-family.js";
import { killPid } from "./codex-processes.js";

vi.mock("./codex-processes.js", () => ({ killPid: vi.fn() }));

it.each([
  { scans: "one sweep", helpers: [100001] },
  { scans: "two consecutive sweeps", helpers: [100001, 100002] },
])("finds a detached child when helpers fork and exit during $scans", ({ helpers }) => {
  const child = 100003;
  const owner = 42;
  let members = [helpers[0]];
  const list = (buffer: Int32Array | null) => {
    buffer?.set([process.pid, ...members]);
    return members.length + 1;
  };
  const responsibility = (pid: number) => {
    const helper = helpers.indexOf(pid);
    if (helper !== -1 && members.includes(pid)) {
      // The helper forks a detached child with an empty environment and exits
      // after the PID snapshot, before its responsibility lookup returns.
      members = [helpers[helper + 1] ?? child];
      return 0;
    }
    return pid === process.pid || members.includes(pid) ? owner : 0;
  };
  const info = (pid: number, _flavor: number, _arg: number, buffer: Buffer) => {
    if (pid !== process.pid && !members.includes(pid)) return 0;
    buffer.writeBigUInt64LE(BigInt(pid === process.pid ? owner : pid), 16);
    return buffer.length;
  };
  const load = vi.spyOn(koffi, "load").mockImplementation(
    () =>
      ({
        func: (declaration: string) => {
          if (declaration.includes("proc_listallpids")) return list;
          if (declaration.includes("proc_pidinfo")) return info;
          return responsibility;
        },
      }) as ReturnType<typeof koffi.load>,
  );
  vi.mocked(killPid).mockImplementation(() => {
    members = [];
  });
  try {
    const family = darwinFamily();
    for (let scan = 1; scan <= helpers.length; scan++)
      expect(family.sweep(), `sweep ${scan} must leave cleanup pending`).toBe(false);
    expect(family.sweep()).toBe(false);
    expect(killPid).toHaveBeenCalledExactlyOnceWith(child);
    expect(family.sweep()).toBe(false);
    expect(family.sweep()).toBe(true);
  } finally {
    load.mockRestore();
    vi.mocked(killPid).mockReset();
  }
});
