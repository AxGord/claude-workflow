import { describe, expect, it } from "vitest";
import { inScratchRepo } from "./test-git-sign-probe.js";

// A fixture of src/test-git-no-sign.test.ts: red when the suite's setup lets a signing config through.
describe("git commit in a test", () => {
  it("does not sign", () => {
    inScratchRepo(git => {
      git("commit", "-q", "--allow-empty", "-m", "x");
      expect(git("log", "-1", "--format=%s")).toBe("x");
    });
  });
});
