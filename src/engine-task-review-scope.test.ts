import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const workflow = parse(
  readFileSync(resolve(__dirname, "../.claude/workflows/engine-task.yaml"), "utf8"),
) as {
  states: { review: { prompt: string }; review_codex: { context_set: { codex_brief: string } } };
};
const prompts: [string, string][] = [
  ["Claude", workflow.states.review.prompt],
  ["Codex", workflow.states.review_codex.context_set.codex_brief],
];

describe.each(prompts)("engine-task %s review scope", (_name, text) => {
  const prompt = text.replace(/\s+/g, " ");
  it("limits FIXES and files new edge cases as lessons", () => {
    expect(prompt).toContain(
      "FIXES only for a defect in the brief’s own scenario, a regression of existing behavior, or missing README / CHANGELOG / test pins the brief asks for.",
    );
    expect(prompt).toContain(
      "A new edge case in code the change introduced, or a crash, restart or race path the brief does not name, goes in a LESSONS record for a follow-up, never FIXES.",
    );
    expect(prompt).toContain(
      "On re-review, FIXES only for unresolved items from the previous list or a regression the fix round introduced.",
    );
    expect(prompt).toContain("{{context.review_text}}");
    expect(prompt).not.toContain("concurrency, crash and restart paths");
  });
  it("classifies a hook rewrite without allow as FIXES", () => {
    expect(prompt).toContain(
      'a hook that returns updatedInput without permissionDecision "allow" makes auto mode refuse the call — a FIXES item',
    );
  });
});

it("gives a replacement Claude reviewer the baseline for a fix round", () => {
  const prompt = workflow.states.review.prompt.replace(/\s+/g, " ");
  expect(prompt).toContain(
    "Previous review, if any, of commit `{{context.reviewed_sha}}`: {{context.review_text}}",
  );
  expect(prompt).toContain(
    "When there is a previous review, check `git -C {{context.wt}} merge-base --is-ancestor {{context.reviewed_sha}} HEAD`",
  );
});
