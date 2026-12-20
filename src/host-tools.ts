// How the engine reads the process table on Windows, which has neither `ps` nor `lsof`: the PowerShell that
// every Windows ships (`Win32_Process`, plus the working directory and environment from a process's own
// memory), no install. macOS and Linux keep their `ps` and `lsof` calls where they were. A reading is a fresh call.
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import path from "node:path";

export type ExecFile = (
  file: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string;

/** One process as Windows reports it. `cpu`: busy cores (1 = one core), undefined for a process with no start time. */
export interface WinProc {
  readonly pid: number;
  readonly ppid: number;
  /** ISO time of the process's creation, UTC: the identity of a pid across reuse. */
  readonly start: string;
  readonly cpu: number | undefined;
  /** The process's current directory, when it was asked for and the process lets this user read it. */
  readonly cwd: string | undefined;
  readonly command: string;
}

const WIN_TIMEOUT_MS = 20_000;

/** The Windows PowerShell that ships with the system: a fixed path, never a PATH lookup. */
export function powershellPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot ?? env.windir ?? "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Run `script` in PowerShell and return its stdout. The script travels encoded: no quoting of a command line. */
export function runPowershell(
  script: string,
  exec: ExecFile = execFileSync,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const encoded = Buffer.from(
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8\n${script}`,
    "utf16le",
  );
  return exec(
    powershellPath(),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded.toString("base64")],
    {
      encoding: "utf8",
      timeout: WIN_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env,
    },
  );
}

/**
 * A process's current directory and environment are in its own memory (the PEB's process parameters), which
 * the same user may read: no tool is needed, only these calls. The offsets are those of a 64-bit process.
 */
const READER_CS = [
  "using System; using System.Runtime.InteropServices; using System.Text;",
  "public static class WfProc {",
  '  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);',
  '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
  '  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);',
  '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, byte[] info, int len, out int ret);',
  "  static byte[] Read(IntPtr h, long addr, int n) {",
  "    var b = new byte[n]; IntPtr got;",
  "    if (!ReadProcessMemory(h, (IntPtr)addr, b, (IntPtr)n, out got) || (long)got != n) return null;",
  "    return b;",
  "  }",
  "  static long Params(IntPtr h) {",
  "    var pbi = new byte[48]; int ret;",
  "    if (NtQueryInformationProcess(h, 0, pbi, 48, out ret) != 0) return 0;",
  "    long peb = BitConverter.ToInt64(pbi, 8);",
  "    if (peb == 0) return 0;",
  "    var p = Read(h, peb + 0x20, 8);",
  "    return p == null ? 0 : BitConverter.ToInt64(p, 0);",
  "  }",
  "  public static string Cwd(int pid) {",
  '    IntPtr h = OpenProcess(0x0410, false, pid); if (h == IntPtr.Zero) return "";',
  "    try {",
  '      long pp = Params(h); if (pp == 0) return "";',
  '      var us = Read(h, pp + 0x38, 16); if (us == null) return "";',
  "      int len = BitConverter.ToUInt16(us, 0); long buf = BitConverter.ToInt64(us, 8);",
  '      if (len == 0 || len > 65534 || buf == 0) return "";',
  '      var s = Read(h, buf, len); return s == null ? "" : Encoding.Unicode.GetString(s);',
  "    } finally { CloseHandle(h); }",
  "  }",
  "  public static int EnvHas(int pid, string[] needles) {",
  "    IntPtr h = OpenProcess(0x0410, false, pid); if (h == IntPtr.Zero) return 0;",
  "    try {",
  "      long pp = Params(h); if (pp == 0) return 0;",
  "      var e = Read(h, pp + 0x80, 8); var z = Read(h, pp + 0x3F0, 8); if (e == null || z == null) return 0;",
  "      long size = BitConverter.ToInt64(z, 0), at = BitConverter.ToInt64(e, 0);",
  "      if (size <= 0 || size > (1 << 22) || at == 0) return 0;",
  "      var b = Read(h, at, (int)size); if (b == null) return 0;",
  '      string text = "\\0" + Encoding.Unicode.GetString(b); int mask = 0;',
  '      for (int i = 0; i < needles.Length; i++) if (text.Contains("\\0" + needles[i] + "\\0")) mask |= 1 << i;',
  "      return mask;",
  "    } finally { CloseHandle(h); }",
  "  }",
  "}",
].join("\n");

/** PowerShell that compiles `READER_CS`; its failure (a locked-down host) is the caller's to handle. */
const ADD_READER = `Add-Type -TypeDefinition @'\n${READER_CS}\n'@`;

/**
 * The PowerShell that prints one tab-separated line per process: pid, ppid, start, cpu, cwd, command line. `cpu`
 * is the lifetime average in cores (CPU seconds over seconds since the process started), the figure Linux's `ps`
 * gives; the live counters (`Win32_PerfFormattedData`) cost several seconds a reading. `cwd` is read only when
 * asked for (it compiles the reader) and is empty for a process this user cannot open.
 */
export function windowsTableScript(withCwd = false): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$now=Get-Date",
    withCwd ? `try { ${ADD_READER}; $cwdOk=$true } catch { $cwdOk=$false }` : "$cwdOk=$false",
    "Get-CimInstance Win32_Process | ForEach-Object {",
    "  $c = if ($_.CommandLine) { $_.CommandLine -replace '[\\r\\n\\t]+',' ' } else { $_.Name }",
    "  $s=''; $u=''",
    "  if ($_.CreationDate) {",
    "    $s = $_.CreationDate.ToUniversalTime().ToString('o')",
    "    $age = [math]::Max(($now - $_.CreationDate).TotalSeconds, 0.001)",
    "    $u = ((([double]$_.KernelModeTime + [double]$_.UserModeTime) / 1e7) / $age).ToString([cultureinfo]::InvariantCulture)",
    "  }",
    "  $w = if ($cwdOk -and $_.ProcessId -gt 4) { [WfProc]::Cwd([int]$_.ProcessId) -replace '[\\r\\n\\t]+',' ' } else { '' }",
    "  @($_.ProcessId,$_.ParentProcessId,$s,$u,$w,$c) -join [string][char]9",
    "}",
  ].join("\n");
}

/** The lines `windowsTableScript` prints. A line that is not six fields with a numeric pid and ppid is dropped. */
export function parseWindowsTable(text: string): WinProc[] {
  const rows: WinProc[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.split("\t");
    if (f.length < 6) continue;
    const pid = Number(f[0]);
    const ppid = Number(f[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid) || f[0] === "" || f[1] === "") continue;
    const cores = f[3] === "" ? undefined : Number(f[3]);
    // a current directory ends in a backslash; the drive root's own `C:\` keeps it
    const cwd = (f[4] ?? "").replace(/(?<=[^:\\])\\$/, "");
    rows.push({
      pid,
      ppid,
      start: f[2] ?? "",
      cpu: cores !== undefined && Number.isFinite(cores) ? cores : undefined,
      cwd: cwd === "" ? undefined : cwd,
      command: f.slice(5).join("\t"),
    });
  }
  return rows;
}

/** Every process of this Windows machine. Throws when PowerShell cannot be run. */
export function readWindowsTable(withCwd = false, exec: ExecFile = execFileSync): WinProc[] {
  return parseWindowsTable(runPowershell(windowsTableScript(withCwd), exec));
}

/** The creation time of `pid` (ISO, UTC), undefined when it is gone or PowerShell fails. */
export function windowsProcessStart(
  pid: number,
  exec: ExecFile = execFileSync,
): string | undefined {
  try {
    const out = runPowershell(
      `$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'\nif ($p -and $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }`,
      exec,
    ).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

/** Kill `pid` and every process it started (`taskkill /T /F`): Windows has no process group to signal. */
export function windowsKillTree(pid: number, exec: ExecFile = execFileSync): boolean {
  const root = process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows";
  try {
    exec(path.win32.join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** A process of a Codex attempt, as its environment names it. */
export interface AttemptMember {
  readonly pid: number;
  /** Its environment carries `WF_CODEX_ATTEMPT=<id>`. */
  readonly attempt: boolean;
  /** Its environment carries `WF_CODEX_SUPERVISOR=<id>`. */
  readonly supervisor: boolean;
}

/** The PowerShell that prints `pid<TAB>mask` for each process whose environment holds one of `needles`. */
export function windowsEnvironmentScript(needles: readonly string[]): string {
  const list = needles.map(n => `'${n}'`).join(",");
  return [
    "$ErrorActionPreference='Stop'",
    ADD_READER,
    `$needles=[string[]]@(${list})`,
    "[Diagnostics.Process]::GetProcesses() | ForEach-Object {",
    "  $m=[WfProc]::EnvHas($_.Id,$needles)",
    "  if ($m -ne 0) { @($_.Id,$m) -join [string][char]9 }",
    "}",
  ].join("\n");
}

/** The members of Codex attempt `id` on this Windows machine. Throws when PowerShell or the reader cannot run. */
export function readWindowsAttempt(id: string, exec: ExecFile = execFileSync): AttemptMember[] {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("invalid Codex attempt id");
  // the scanner's own environment must not carry the marker it looks for
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of [
    "WF_CODEX_ATTEMPT",
    "WF_CODEX_SUPERVISOR",
    "WF_CODEX_SUPERVISOR_PARENT",
    "WF_CODEX_SUPERVISOR_POOL",
  ])
    delete env[k];
  const out = runPowershell(
    windowsEnvironmentScript([`WF_CODEX_ATTEMPT=${id}`, `WF_CODEX_SUPERVISOR=${id}`]),
    exec,
    env,
  );
  const members: AttemptMember[] = [];
  for (const line of out.split(/\r?\n/)) {
    const [pid, mask] = line.split("\t").map(Number);
    if (Number.isInteger(pid) && Number.isInteger(mask) && mask > 0)
      members.push({ pid, attempt: (mask & 1) !== 0, supervisor: (mask & 2) !== 0 });
  }
  return members;
}
