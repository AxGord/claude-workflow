import { describe, expect, it } from "vitest";
import { inScratchRepo } from "./test-git-sign-probe.js";

// A fixture of src/test-git-no-sign.test.ts: red when the suite's setup lets a signing config through.
describe("git tag in a test", () => {
  it("does not sign", () => {
    inScratchRepo(git => {
      // unsigned by flag, so only the tag answers for the config
      git("commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x");
      git("tag", "-a", "-m", "v", "v1");
      expect(git("tag", "--list")).toBe("v1");
    });
  });
});
