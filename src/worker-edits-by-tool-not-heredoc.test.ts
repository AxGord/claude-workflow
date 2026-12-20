import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { expandRules } from "./brief-rules.js";
import { decideTrustWrite } from "./trust-write-gate.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const flat = (p: string) => expandRules(read(p)).replace(/\s+/g, " ");

// A source edit through an interpreter heredoc whose CODE merely mentions the trust record's file name.
// The word is assembled so this file itself never names it.
const KEY = ["trusted", "workflows"].join("-");
const HEREDOC_EDIT = [
  "python3 - <<'PYEOF'",
  "import pathlib",
  'p = pathlib.Path("hooks/some-hook.mjs")',
  "s = p.read_text()",
  `s = s.replace("${KEY}", "${KEY}.json")`,
  "p.write_text(s)",
  "PYEOF",
].join("\n");

const EDIT_RULE =
  /Edit and create files ONLY with the Edit\/Write tools; never through an interpreter script, `sed -i` or a heredoc redirect/;
const EXCEPTION = /the log, pid and marker files of the Waits procedure are the one exception/;

describe("a worker edits files by tool, never by an interpreter heredoc", () => {
  it("the symptom: the trust gate refuses a worktree edit that only mentions the record, and says to use the Edit/Write tool", () => {
    const out = decideTrustWrite({
      tool_name: "Bash",
      cwd: ROOT,
      tool_input: { command: HEREDOC_EDIT },
    });
    // An `ask` would stall a background agent (nobody answers it): the gate declines instead.
    expect(out?.permissionDecision).toBe("deny");
    expect(out?.permissionDecisionReason).toContain("use the Edit/Write tool on that file");
  });

  // The briefs that tell an agent that writes files how to edit them.
  const BRIEFS = [
    {
      file: "templates/batch-task.yaml",
      from: "You are the worker of task",
      to: "You review task",
    },
    {
      file: ".claude/workflows/engine-task.yaml",
      from: "You are the worker of engine slice",
      to: "context_set `worker_agent`",
    },
  ];
  for (const { file, from, to } of BRIEFS) {
    it(`${file}: the "${from}" brief says edit and create files only with Edit/Write`, () => {
      const text = flat(file);
      const start = text.indexOf(from);
      const end = text.indexOf(to, start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const brief = text.slice(start, end);
      expect(brief).toMatch(
        /Edit and create files ONLY with the Edit\/Write tools; never through an interpreter script, `sed -i` or a heredoc redirect/,
      );
      expect(brief).toMatch(/a hook `ask` stalls a background agent/);
      // The same prompts tell the worker to create wait logs and markers with shell redirects.
      expect(brief).toMatch(EXCEPTION);
    });
  }

  // The Claude rerun of a Codex round gets the Codex brief, which carries no editing rule: the fallback prompt adds it.
  const FALLBACKS = [
    {
      file: "templates/batch-task.yaml",
      from: "batch_codex_work_claude:",
      to: "batch_codex_review_claude:",
      rules: 1,
    },
    {
      file: ".claude/workflows/engine-task.yaml",
      from: " work_claude:",
      to: " gate_fix_claude:",
      rules: 2,
    },
  ];
  for (const { file, from, to, rules } of FALLBACKS) {
    it(`${file}: the Claude fallback of a Codex worker round (${from.trim()}) carries the editing rule`, () => {
      const text = flat(file);
      const start = text.indexOf(from);
      const end = text.indexOf(to, start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const prompts = text.slice(start, end);
      const rule = new RegExp(
        `${EDIT_RULE.source}[^:]*: a hook \`ask\` stalls a background agent`,
        "g",
      );
      expect(prompts.match(rule)?.length).toBe(rules);
      expect(prompts).toMatch(EXCEPTION);
    });
  }

  it("docs/worker-guide.md says the same", () => {
    const text = flat("docs/worker-guide.md");
    expect(text).toMatch(
      /Edit and create files ONLY with the Edit\/Write tools; never through an interpreter script, `sed -i` or a heredoc redirect/,
    );
    expect(text).toMatch(/a hook `ask` stalls a background agent/);
    expect(text).toMatch(/Wait-procedure logs and markers are the exception/);
  });
});
