import { expect, it } from "vitest";
import { decideReadOnly } from "./read-only-gate.js";

it("allows a reviewer to compare rebased commits with git range-diff", () => {
  const command = "git range-diff ORIG_HEAD...HEAD";
  expect(
    decideReadOnly(
      {
        tool_name: "Bash",
        agent_type: "workflow:reviewer",
        tool_input: { command },
      },
      undefined,
    ),
  ).toEqual({ kind: "env", command });
});
