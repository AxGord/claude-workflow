// The one path canonicaliser of every gate that compares a path with a guarded place (the trust write
// gate, the knowledge and queue write gates, the read-only gate). On Windows one file has many
// spellings: `C:\Users\x`, `C:/Users/x`, `c:\users\x` (NTFS folds case) and `/c/Users/x`, the form
// Git Bash gives a shell command (and a `HOME` it exports). The spellings meet here, so a gate
// compares one form and a spelling no gate knew cannot pass unasked. On any other OS every function
// is the plain POSIX one.
import fs from "node:fs";
import path from "node:path";

/** Read on every call, never cached: a test (or a host) can change it. */
const onWindows = (): boolean => process.platform === "win32";

/** `/c/Users/x`, `\c\Users\x` and `/cygdrive/c/x` as `C:\Users\x`; every other text unchanged (Windows only). */
export function msysToWindows(p: string): string {
  if (!onWindows()) return p;
  const m = /^[\\/](?:cygdrive[\\/])?([A-Za-z])(?=[\\/]|$)(.*)$/s.exec(p);
  return m === null ? p : `${m[1].toUpperCase()}:${m[2] === "" ? "\\" : m[2]}`;
}

/** `p` resolved against `cwd`, the MSYS spelling of either one read as the drive path it names. */
export function resolveIn(cwd: string, p: string): string {
  return path.resolve(msysToWindows(cwd), msysToWindows(p));
}

/** The path as the filesystem sees it: absolute, with the nearest existing ancestor's symlinks resolved. */
export function canon(p: string): string {
  const abs = path.resolve(msysToWindows(p));
  // `native` on Windows: it returns the case the disk has and expands 8.3 short names.
  const real = onWindows() ? fs.realpathSync.native : fs.realpathSync;
  let head = abs;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(real(head), ...rest);
    } catch {
      const up = path.dirname(head);
      if (up === head) return abs;
      rest.unshift(path.basename(head));
      head = up;
    }
  }
}

/** The text compared: lower-cased on Windows (NTFS folds case) and with `/` for `\`; the identity elsewhere. */
export function fold(text: string): string {
  return onWindows() ? text.toLowerCase().replace(/\\/g, "/") : text;
}

/** `/`-separated, as a place compares: `path.sep` of the host after `fold`. */
function sepOf(): string {
  return onWindows() ? "/" : path.sep;
}

/** Whether the canonical `c` is `root` or below it. */
export function isWithin(c: string, root: string): boolean {
  const a = fold(c);
  const b = fold(root);
  return a === b || a.startsWith(b.endsWith("/") ? b : b + sepOf());
}

/** The part of the canonical `c` below `root`, in the case `c` was written (undefined when it is not below). */
export function below(c: string, root: string): string | undefined {
  if (!isWithin(c, root) || samePath(c, root)) return undefined;
  return path.relative(root, c);
}

/** Whether two canonical paths are the same file. */
export function samePath(a: string, b: string): boolean {
  return fold(a) === fold(b);
}

/** A path segment name compared as the host's filesystem does (`.claude`, `batch`). */
export function sameName(a: string, b: string): boolean {
  return fold(a) === fold(b);
}

/** `C:\Users\x` as `/c/Users/x` (Windows only; the identity elsewhere and for a path with no drive). */
export function msysForm(p: string): string {
  if (!onWindows()) return p;
  const m = /^([A-Za-z]):(.*)$/s.exec(p);
  return m === null ? p : `/${m[1].toLowerCase()}${m[2].replace(/\\/g, "/")}`;
}
