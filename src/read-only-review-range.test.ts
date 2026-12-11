import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

it("directs both reviewer paths to compare rebased patches from the reviewed tip", () => {
  const workflow = parse(readFileSync(".claude/workflows/engine-task.yaml", "utf8")) as {
    states: {
      review: { prompt: string };
      review_codex: { context_set: { codex_brief: string } };
    };
  };
  const prompt = workflow.states.review.prompt;
  expect(prompt.match(/merge-base --is-ancestor/g)).toHaveLength(2);
  expect(
    prompt.match(
      /range-diff\s+\{\{context.reviewed_sha\}\}\^\.\.\{\{context.reviewed_sha\}\} master\.\.HEAD/g,
    ),
  ).toHaveLength(3);
  expect(prompt).not.toContain("ORIG_HEAD");
  const codex = workflow.states.review_codex.context_set.codex_brief;
  expect(codex).toContain(
    "check `git -C {{context.wt}} merge-base --is-ancestor {{context.reviewed_sha}} HEAD`. If it succeeds, compare `git -C {{context.wt}} diff {{context.reviewed_sha}} HEAD`; otherwise compare `git -C {{context.wt}} range-diff {{context.reviewed_sha}}^..{{context.reviewed_sha}} master..HEAD`",
  );
  expect(codex).not.toContain("ORIG_HEAD");
});
