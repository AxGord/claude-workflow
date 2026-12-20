import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { wfTrustCommand } from "./trust.js";
import { decideTrustWrite } from "./trust-write-gate.js";

// ENG-TRUST-GATE-DENY-AGENTS: an agent never writes the trust record or the global workflows
// directory, so the gate declines (`deny`) with a reason that says what to do instead; a project
// that wants the old prompt sets `trust_gate: ask`.
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-trust-deny-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const HOME = path.join(scratch, "home");
const STATE = path.join(HOME, ".claude", "workflow-state");
const GLOBAL = path.join(HOME, ".claude", "workflows");
const TRUST = path.join(STATE, "trusted-workflows.json");
const env = { HOME, STATE_DIR: STATE, WORKFLOW_DIR: GLOBAL } as NodeJS.ProcessEnv;
fs.mkdirSync(STATE, { recursive: true });
fs.mkdirSync(GLOBAL, { recursive: true });
const project = (name: string, settings?: string): string => {
  const dir = path.join(scratch, name);
  fs.mkdirSync(path.join(dir, ".claude", "workflows"), { recursive: true });
  if (settings !== undefined)
    fs.writeFileSync(path.join(dir, ".claude", "workflows", "settings.yaml"), settings);
  return dir;
};
const DEFAULT = project("default");
const ASKING = project("asking", "trust_gate: ask\n");
const DENYING = project("denying", "trust_gate: deny\n");
const BAD = project("bad", "trust_gate: maybe\n");

const heredoc = `python3 - <<'EOF'\nopen('${TRUST}', 'w').write('{}')\nEOF`;
const decide = (command: string, cwd: string) =>
  decideTrustWrite({ tool_name: "Bash", cwd, tool_input: { command } }, env);

describe("trust gate: deny by default", () => {
  it("a heredoc-interpreter write to the trust file is denied with what to do instead", () => {
    const d = decide(heredoc, DEFAULT);
    expect(d?.permissionDecision).toBe("deny");
    const reason = d?.permissionDecisionReason ?? "";
    expect(reason).toContain(
      "if you are editing a file that only MENTIONS that path, use the Edit/Write tool on that file (no interpreter script, no heredoc)",
    );
    expect(reason).toContain(
      `never write the trust record: the user runs \`${wfTrustCommand()} <project>\` in a terminal`,
    );
  });

  it("the global workflows directory is denied the same way", () => {
    const d = decideTrustWrite(
      { tool_name: "Write", cwd: DEFAULT, tool_input: { file_path: path.join(GLOBAL, "a.yaml") } },
      env,
    );
    expect(d?.permissionDecision).toBe("deny");
    expect(d?.permissionDecisionReason).toContain("use the Edit/Write tool on that file");
  });

  it("`trust_gate: deny` is the default spelled out", () => {
    expect(decide(heredoc, DENYING)?.permissionDecision).toBe("deny");
  });

  it("`trust_gate: ask` restores the question", () => {
    const d = decide(heredoc, ASKING);
    expect(d?.permissionDecision).toBe("ask");
    expect(d?.permissionDecisionReason).toContain("confirm only if you asked for it");
  });

  it("a read is no decision in either mode", () => {
    for (const cwd of [DEFAULT, ASKING]) expect(decide(`cat ${TRUST}`, cwd)).toBeUndefined();
  });

  it("an unreadable setting keeps the gate closed (deny)", () => {
    expect(decide(heredoc, BAD)?.permissionDecision).toBe("deny");
  });
});
