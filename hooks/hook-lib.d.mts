// Types of the `hook-lib.mjs` exports that `src/` imports: the built gate runs beside `hooks/` in the plugin.
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from "node:child_process";

export function spawnProgram(
  name: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string>;
