// The pool gate as the hook entries run it: config search from the cwd, the decision, and the
// PreToolUse output object. Shared by `pool-gate-hook` and `read-only-gate-hook`, which must emit ONE
// rewrite between them (Claude Code keeps a single `updatedInput`), and by `codex-gate-hook`.
import fs from "node:fs";
import path from "node:path";
import { commandDir, decide, findConfig, rtkRewriter, toolShell } from "./pool-gate.js";
import {
  decideReadOnly,
  findReadOnlyConfig,
  unharmlessSegment,
  type ReadOnlyConfig,
  type ReadOnlyPayload,
} from "./read-only-gate.js";

export interface HookOutput {
  readonly permissionDecision?: string;
  readonly permissionDecisionReason?: string;
  readonly updatedInput?: Record<string, unknown>;
}

/** The pool gate's answer for `command` (undefined = pass). `note` is a stderr line for a pass. */
export function poolGateOutput(
  command: string,
  input: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  stderr: (line: string) => void,
): HookOutput | undefined {
  // The config of the directory the command runs in (a leading `cd`) routes the heavy commands; a
  // directory with none (outside a git repo, or a repo without one) keeps the caller's rules. The
  // session's own project (the payload cwd) keeps its denies even when the target has a config.
  // Each lookup fails alone: a malformed file is ignored with one stderr line and the other still applies.
  const lookup = (dir: string) => {
    try {
      return findConfig(dir);
    } catch (err) {
      stderr(`pool-gate: config ignored — ${(err as Error).message}`);
      return undefined;
    }
  };
  let dir = path.resolve(cwd);
  try {
    dir = commandDir(command, cwd);
  } catch (err) {
    stderr(`pool-gate: command directory ignored — ${(err as Error).message}`);
  }
  const caller = lookup(cwd);
  const found = dir === path.resolve(cwd) ? caller : (lookup(dir) ?? caller);
  // build/pool-gate-hook.js → the plugin root.
  const root = path.resolve(path.dirname(fs.realpathSync(process.argv[1])), "..");
  const wfRun = path.join(root, "scripts", "wf-run");
  const shell = toolShell(env);
  if (caller && caller.file !== found?.file) {
    const denied = decide(command, caller.config, { wfRun, shell, env });
    if (denied.kind === "deny")
      return { permissionDecision: "deny", permissionDecisionReason: denied.reason };
  }
  const decision = decide(command, found?.config, {
    wfRun,
    shell,
    env,
    // Claude Code keeps one PreToolUse rewrite of a command — this one — so RTK's goes inside.
    rewrite: rtkRewriter(cwd, env),
  });
  if (decision.kind === "pass") {
    if (decision.note) stderr(decision.note);
    return undefined;
  }
  if (decision.kind === "deny")
    return { permissionDecision: "deny", permissionDecisionReason: decision.reason };
  return {
    ...(decision.allow ? { permissionDecision: "allow" } : {}),
    permissionDecisionReason: decision.allow
      ? "pool-gate: heavy command runs under wf-run; rtk: allow rules cover every command"
      : "pool-gate: heavy command runs under wf-run",
    updatedInput: { ...input, command: decision.command },
  };
}

/**
 * The read-only gate's answer for a payload (undefined = pass): a call by a read-only agent type that
 * would write is denied; else it runs unchanged — with the project's read-only env exported, and the
 * rewrite explicitly allowed, only when a segment starts with a project reader and every other segment
 * is a harmless default; a rewrite that would carry a file-reading default is denied ("run it in its
 * own call"). The pool gate runs on the env-prefixed command, so a wrapped heavy command still carries
 * the exported variables.
 */
export function readOnlyGateOutput(
  payload: ReadOnlyPayload & { readonly tool_input?: Record<string, unknown> },
  cwd: string,
  env: NodeJS.ProcessEnv,
  stderr: (line: string) => void,
): HookOutput | undefined {
  let config: ReadOnlyConfig | undefined;
  try {
    config = findReadOnlyConfig(cwd);
  } catch (err) {
    stderr(`read-only-gate: config ignored — ${(err as Error).message}`);
  }
  const decision = decideReadOnly(payload, config);
  if (decision.kind === "pass") return undefined;
  if (decision.kind === "deny")
    return { permissionDecision: "deny", permissionDecisionReason: decision.reason };
  // Auto mode refuses a rewritten call that is not allowed, and the allow covers the whole call:
  // a rewrite beside a segment that is not a project reader or a harmless default is denied
  // instead (the env is neither dropped silently nor exported without an allow).
  const original = String(payload.tool_input?.command);
  const input = { ...payload.tool_input, command: decision.command };
  const pooled = poolGateOutput(decision.command, input, cwd, env, stderr);
  if (!pooled && decision.command === original) return undefined;
  const offender = unharmlessSegment(original, config);
  if (offender !== undefined && pooled?.permissionDecision !== "allow")
    return pooled?.permissionDecision === "deny"
      ? pooled
      : {
          permissionDecision: "deny",
          permissionDecisionReason: `read-only: \`${offender}\` in the same call as a project reader or a heavy command cannot be allowed with the env export; run it in its own call`,
        };
  return {
    permissionDecision: "allow",
    permissionDecisionReason: "read-only agent: project read-only env exported",
    updatedInput: input,
    ...pooled,
  };
}
