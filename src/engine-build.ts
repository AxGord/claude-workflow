/**
 * Which engine code a server process runs. Every server wants the dashboard port and the first one
 * keeps it, so a reader of that port must be able to tell an older process's answers from its own.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface EngineBuild {
  /** The package version. */
  readonly version: string;
  /** Newest mtime (ms) of the engine's own modules when the process started: tells builds of one version apart. */
  readonly built: number;
  readonly pid: number;
  /** When the process started, ISO. */
  readonly started: string;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function newestModule(dir: string): number {
  let newest = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!/\.[jt]s$/.test(name) || /\.(test|d)\.ts$/.test(name)) continue;
    newest = Math.max(newest, Math.floor(fs.statSync(path.join(dir, name)).mtimeMs));
  }
  return newest;
}

let self: EngineBuild | undefined;

/** This process's build, read once: a rebuild on disk does not change the code already loaded. */
export function thisEngine(): EngineBuild {
  if (self) return self;
  const manifest = JSON.parse(
    fs.readFileSync(path.join(MODULE_DIR, "..", "package.json"), "utf8"),
  ) as { version: string };
  self = {
    version: manifest.version,
    built: newestModule(MODULE_DIR),
    pid: process.pid,
    started: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  };
  return self;
}

/** `value` as a build, undefined when it is not one (an answer of a server that knows none). */
export function parseEngineBuild(value: unknown): EngineBuild | undefined {
  const b = value as Partial<EngineBuild> | null | undefined;
  return typeof b?.version === "string" &&
    typeof b.built === "number" &&
    typeof b.pid === "number" &&
    typeof b.started === "string"
    ? { version: b.version, built: b.built, pid: b.pid, started: b.started }
    : undefined;
}

/** Whether `a` runs older code than `b`: by version, then by build time. */
export function isOlderBuild(a: EngineBuild, b: EngineBuild): boolean {
  const byVersion = a.version.localeCompare(b.version, "en", { numeric: true });
  return byVersion !== 0 ? byVersion < 0 : a.built < b.built;
}
