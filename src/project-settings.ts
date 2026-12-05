// A project's own engine settings: `.claude/workflows/settings.json` at its root (a worktree
// counts as its main checkout, like the queue and the pool's project). Keys: `priority`,
// `memory_write_gate`, `agents` (`max_live`), `codex` (`accounts`: the CODEX_HOME of each account a
// model_table Codex row names).
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { projectRoot } from "./pool.js";
import { CodexAccountSchema, PriorityLevelSchema, type PriorityLevel } from "./types.js";

export const PROJECT_SETTINGS_FILE = "settings.json";

/** How the knowledge write gate answers a new memory file with no `why-memory:` line. */
export const MemoryWriteGateSchema = z.enum(["deny", "ask"]);
export type MemoryWriteGateMode = z.infer<typeof MemoryWriteGateSchema>;

/** The agent cap: the most agents of one session tree that may be live at once. */
const AgentsSettingsSchema = z.strictObject({
  max_live: z.number().int().positive(),
});

/** Codex: each account a model_table row names → its `CODEX_HOME` directory (absolute, or `~/…`). */
const CodexSettingsSchema = z.strictObject({
  accounts: z.record(CodexAccountSchema, z.string().min(1)),
});

const ProjectSettingsSchema = z.strictObject({
  /** The level of a session or a bare `wf-run` in the project that names no priority and has no parent. */
  priority: PriorityLevelSchema.optional(),
  /** Opt-in: absent = the gate is off and the project's memory writes are nobody's business. */
  memory_write_gate: MemoryWriteGateSchema.optional(),
  /** Opt-in: absent = no cap, a spawn is nobody's business. */
  agents: AgentsSettingsSchema.optional(),
  /** Opt-in: absent = no Codex account, and a Codex row's stage cannot run on Codex. */
  codex: CodexSettingsSchema.optional(),
});
type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

/** The settings file of the project `cwd` belongs to. */
export function projectSettingsPath(cwd: string): string {
  return path.join(projectRoot(cwd), ".claude", "workflows", PROJECT_SETTINGS_FILE);
}

/**
 * The project's settings, `{}` when it has no settings file. A file that is not JSON, names an
 * unknown key or a value outside its key's words throws: a silently ignored typo would run every
 * task at the wrong level, or leave a gate off.
 */
function readProjectSettings(cwd: string): ProjectSettings {
  const file = projectSettingsPath(cwd);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file}: ${(err as Error).message}`);
  }
  try {
    return ProjectSettingsSchema.parse(JSON.parse(text));
  } catch (err) {
    const why =
      err instanceof z.ZodError
        ? err.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")
        : (err as Error).message;
    throw new Error(`${file}: ${why}`, { cause: err });
  }
}

/** The project's default priority level, or undefined when the file names none. */
export function projectDefaultPriority(cwd: string): PriorityLevel | undefined {
  return readProjectSettings(cwd).priority;
}

/** The project's `memory_write_gate` mode, or undefined (the gate is off) when the file names none. */
export function projectMemoryWriteGate(cwd: string): MemoryWriteGateMode | undefined {
  return readProjectSettings(cwd).memory_write_gate;
}

/** The project's `agents.max_live`, or undefined (no cap) when the file names none. */
export function projectAgentCap(cwd: string): number | undefined {
  return readProjectSettings(cwd).agents?.max_live;
}

/** The project's Codex accounts (name → `CODEX_HOME` as written), `{}` when the file names none. */
export function projectCodexAccounts(cwd: string): Readonly<Record<string, string>> {
  return readProjectSettings(cwd).codex?.accounts ?? {};
}
