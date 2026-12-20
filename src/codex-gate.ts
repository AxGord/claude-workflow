// The engine's PreToolUse gates for a Codex worker (`wf-codex` points Codex's `hooks.PreToolUse` at
// `hooks/codex-gate.mjs`). Codex sends Claude Code's payload shape (`tool_name`, `tool_input`, `cwd`) with
// its own tools: `Bash` (`tool_input.command`) and `apply_patch` (the patch text in `tool_input.command`).
// A Bash call runs every gate a Claude worker's Bash call meets; each file an `apply_patch` adds, updates,
// deletes or moves to runs the gates of a Claude `Write` / `Edit` of that file. Codex has no human to
// ask and runs a rewrite only beside an explicit allow, so an `ask` becomes a deny and a rewrite carries
// `permissionDecision: "allow"`. The agent type (for the read-only gate) is `WF_AGENT_TYPE`.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decideKnowledgeWrite } from "./knowledge-write-gate.js";
import { type HookOutput, poolGateOutput, readOnlyGateOutput } from "./pool-gate-run.js";
import { decideQueueWrite } from "./queue-write-gate.js";
import { findReadOnlyConfig, isReadOnlyAgent } from "./read-only-gate.js";
import { decideTrustWrite } from "./trust-write-gate.js";

/** The env variable `wf-codex --agent-type` sets: the Claude agent type the Codex worker stands for. */
export const CODEX_AGENT_TYPE_ENV = "WF_AGENT_TYPE";

export interface CodexPayload {
  readonly hook_event_name?: string;
  readonly tool_name?: unknown;
  readonly tool_input?: Record<string, unknown>;
  readonly cwd?: unknown;
}

/** One file an `apply_patch` touches: `add` creates it with `content`, `edit` changes, deletes or moves it. */
export interface PatchFile {
  readonly path: string;
  readonly op: "add" | "edit";
  readonly content?: string;
}

/** The files of a Codex patch (`*** Add File:`, `*** Update File:`, `*** Delete File:`, `*** Move to:`). */
export function patchFiles(patch: string): PatchFile[] {
  const files: PatchFile[] = [];
  let adding: { path: string; lines: string[] } | undefined;
  const flush = (): void => {
    if (adding) files.push({ path: adding.path, op: "add", content: adding.lines.join("\n") });
    adding = undefined;
  };
  for (const line of patch.split("\n")) {
    const m = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
    if (m) {
      flush();
      const p = m[2].trim();
      if (m[1] === "Add File") adding = { path: p, lines: [] };
      else files.push({ path: p, op: "edit" });
    } else if (adding && line.startsWith("+")) adding.lines.push(line.slice(1));
    else if (line.startsWith("*** ")) flush();
  }
  flush();
  return files;
}

/** A gate's answer folded into one: a deny (or an ask, which no human answers) wins; else the rewrite and the notes. */
export function mergeOutputs(outs: readonly (HookOutput | undefined)[], notes: readonly string[]) {
  const refusals = outs.filter(
    (o): o is HookOutput => o?.permissionDecision === "deny" || o?.permissionDecision === "ask",
  );
  if (refusals.length > 0)
    return {
      permissionDecision: "deny",
      permissionDecisionReason: refusals
        .map(o =>
          o.permissionDecision === "ask"
            ? `${o.permissionDecisionReason ?? ""} (a call that asks a human is refused: a Codex worker runs unattended)`
            : (o.permissionDecisionReason ?? ""),
        )
        .join("; "),
    };
  const rewrite = outs.find(o => o?.updatedInput !== undefined);
  const out: Record<string, unknown> = {};
  if (rewrite) {
    // Codex applies `updatedInput` only beside an explicit allow.
    out.permissionDecision = "allow";
    out.permissionDecisionReason = rewrite.permissionDecisionReason ?? "rewritten by a gate";
    out.updatedInput = rewrite.updatedInput;
  }
  if (notes.length > 0) out.additionalContext = notes.join("\n");
  return Object.keys(out).length > 0 ? out : undefined;
}

type Stderr = (line: string) => void;

function guardAll<T>(name: string, stderr: Stderr, f: () => T): T | undefined {
  try {
    return f();
  } catch (err) {
    stderr(`${name}: ${(err as Error).message} — the call passes this gate`);
    return undefined;
  }
}

function toolGateOutput(
  payload: CodexPayload,
  env: NodeJS.ProcessEnv,
  stderr: Stderr,
): (HookOutput & { additionalContext?: string }) | undefined {
  const hook = fileURLToPath(new URL("../hooks/tool-gate.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    env,
    encoding: "utf8",
    timeout: 8000,
  });
  if (result.error) throw result.error;
  for (const line of result.stderr.trim().split("\n")) {
    if (line) stderr(line);
  }
  if (result.status !== 0) throw new Error(`hook exited with ${result.signal ?? result.status}`);
  if (result.stdout.trim()) {
    const answer = JSON.parse(result.stdout) as {
      hookSpecificOutput?: HookOutput & { additionalContext?: string };
    };
    return answer.hookSpecificOutput;
  }
}

/** The write gates of one Claude-shaped payload (`Bash`, `Write`, `Edit`). */
function writeGates(payload: CodexPayload & { cwd: string }, stderr: Stderr): HookOutput[] {
  return [
    guardAll("trust-write-gate", stderr, () => decideTrustWrite(payload)),
    guardAll("knowledge-write-gate", stderr, () => decideKnowledgeWrite(payload)),
    guardAll("queue-write-gate", stderr, () => decideQueueWrite(payload)),
  ].filter((o): o is NonNullable<typeof o> => o !== undefined);
}

/** The hook's `hookSpecificOutput` body for a Codex PreToolUse payload, or undefined (the call runs as is). */
export function codexGateOutput(
  payload: CodexPayload,
  env: NodeJS.ProcessEnv,
  stderr: Stderr,
): Record<string, unknown> | undefined {
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();
  const agentType = env[CODEX_AGENT_TYPE_ENV] || undefined;
  const input = payload.tool_input ?? {};
  if (payload.tool_name === "Bash" && typeof input.command === "string") {
    const command = input.command;
    const claude = { ...payload, tool_name: "Bash", tool_input: input, cwd, agent_type: agentType };
    const readOnly =
      agentType !== undefined &&
      guardAll("read-only-gate", stderr, () =>
        isReadOnlyAgent(agentType, findReadOnlyConfig(cwd)?.agents),
      ) === true;
    const pooled = guardAll(readOnly ? "read-only-gate" : "pool-gate", stderr, () =>
      readOnly
        ? readOnlyGateOutput(claude, cwd, env, stderr)
        : poolGateOutput(command, input, cwd, env, stderr),
    );
    const tool = guardAll("tool-gate", stderr, () =>
      toolGateOutput({ ...claude, hook_event_name: "PreToolUse" }, env, stderr),
    );
    return mergeOutputs(
      [pooled, ...writeGates(claude, stderr), tool],
      tool?.additionalContext ? [tool.additionalContext] : [],
    );
  }
  if (payload.tool_name === "apply_patch" && typeof input.command === "string") {
    const outs: HookOutput[] = [];
    for (const f of patchFiles(input.command)) {
      const tool = f.op === "add" ? "Write" : "Edit";
      const toolInput: Record<string, unknown> = {
        file_path: f.path,
        ...(f.content !== undefined ? { content: f.content } : {}),
      };
      const claude = { tool_name: tool, tool_input: toolInput, cwd, agent_type: agentType };
      outs.push(...writeGates(claude, stderr));
      // A read-only agent writes only its report: every patched file is judged as its Write.
      const ro = guardAll("read-only-gate", stderr, () =>
        readOnlyGateOutput({ ...claude, tool_name: "Write" }, cwd, env, stderr),
      );
      if (ro?.permissionDecision === "deny") outs.push(ro);
    }
    return mergeOutputs(outs, []);
  }
  return undefined;
}
