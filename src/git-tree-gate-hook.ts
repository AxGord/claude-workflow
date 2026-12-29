#!/usr/bin/env node
// Hook entry of the git tree gate (`hooks/git-tree-gate.mjs` → build/git-tree-gate-hook.js), three events on one
// payload reader: SessionStart notes when the session began and what its tree held, PreToolUse(Write|Edit|…)
// notes the file the session is about to change, PreToolUse(Bash) prints a `deny` or a warning for a git call
// (`git-tree-gate.ts`), or nothing. It only decides, never rewrites the call. Any error is one stderr line and
// the call passes.
import fs from "node:fs";
import path from "node:path";
import { decideGitTree, type GitTreePayload } from "./git-tree-gate.js";
import { recordEdit, recordStart } from "./git-tree-session.js";
import { resolveIn } from "./path-canon.js";
import { TOOL_PATH } from "./trust-write-gate.js";

interface Payload extends GitTreePayload {
  readonly hook_event_name?: unknown;
}

function main(): void {
  const payload = JSON.parse(fs.readFileSync(0, "utf8")) as Payload;
  const session = typeof payload.session_id === "string" ? payload.session_id : "";
  const cwd = path.resolve(payload.cwd ?? process.cwd());
  if (payload.hook_event_name === "SessionStart") {
    if (session) recordStart(process.env, session, cwd);
    return;
  }
  const tool = typeof payload.tool_name === "string" ? payload.tool_name : "";
  if (Object.hasOwn(TOOL_PATH, tool)) {
    const file = payload.tool_input?.[TOOL_PATH[tool]];
    if (session && typeof file === "string") recordEdit(process.env, session, resolveIn(cwd, file));
    return;
  }
  const out = decideGitTree(payload);
  if (!out) return;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...out } }) + "\n",
  );
}

try {
  main();
} catch (err) {
  process.stderr.write(`git-tree-gate: ${(err as Error).message} — the call passes as is\n`);
}
