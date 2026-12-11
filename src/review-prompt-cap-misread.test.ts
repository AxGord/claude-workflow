import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { render } from "./template.js";

const workflowPath = fileURLToPath(
  new URL("../.claude/workflows/engine-task.yaml", import.meta.url),
);

describe("engine-task first review prompt", () => {
  it.each(["review", "parent_review"])(
    "%s directs the executor before explaining the fourth-visit cap",
    state => {
      const workflow = YAML.parse(fs.readFileSync(workflowPath, "utf8")) as {
        states: Record<string, { prompt: string }>;
      };
      const prompt = render(workflow.states[state].prompt, {
        context: { branch: "repro", review_model: "haiku" },
        visits: { review: 1 },
      });
      expect(prompt).toMatch(
        /^Executor first: `review_model` is `haiku`[^\n]*ONE `transition` `codex`[^\n]*Otherwise spawn or SendMessage the reviewer as directed below\./,
      );
      expect(prompt).toMatch(/only[\s\S]{0,100}FIXES[\s\S]{0,100}visit 4/i);
      expect(prompt).toMatch(/visits? 1\s*[-–]\s*3[\s\S]{0,100}never[\s\S]{0,100}cap/i);
    },
  );
});
