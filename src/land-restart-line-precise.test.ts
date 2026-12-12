import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { expect, it } from "vitest";

it("does not request a restart for the pane-only b9b75de land", () => {
  const workflow = parse(readFileSync(".claude/workflows/engine-task.yaml", "utf8")) as {
    states: { project_land: { command: string } };
  };
  const command: string = workflow.states.project_land.command;
  const end = command.indexOf('\necho "landed ');
  const start = command.lastIndexOf('rm -f "$mark"\n', end);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const decision = command.slice(start + 'rm -f "$mark"\n'.length, end);
  const output = execFileSync("sh", ["-c", decision], {
    env: { ...process.env, from: "b9b75de^", merged: "b9b75de" },
    encoding: "utf8",
  });
  expect(output).toMatch(/^no restart needed \(/);
});
