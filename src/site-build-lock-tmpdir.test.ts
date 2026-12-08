import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const helperUrl = new URL("./site-browser-helpers.ts", import.meta.url).href;

function resolveLock(tmpdir: string): string {
  return execFileSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "--eval",
      `import { BUILD_LOCK_PATH } from ${JSON.stringify(helperUrl)};
       process.stdout.write(BUILD_LOCK_PATH);`,
    ],
    { encoding: "utf8", env: { ...process.env, TMPDIR: tmpdir, TEMP: tmpdir } },
  );
}

it("uses the same docs build lock in processes with different temporary directories", () => {
  const first = resolveLock(path.join(os.tmpdir(), "first-worker"));
  const second = resolveLock(path.join(os.tmpdir(), "second-worker"));
  expect(first).toBe(second);
});
