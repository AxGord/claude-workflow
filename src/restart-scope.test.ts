import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { restartLine, serverClosure } from "./restart-scope.js";

const closure = serverClosure(file => readFileSync(file, "utf8"));
describe("land restart scope", () => {
  it("walks the server imports and excludes independent scripts", () => {
    expect(closure.has("src/engine.ts")).toBe(true);
    expect(closure.has("src/restart-scope-cli.ts")).toBe(false);
  });
  it.each([
    ["tests", ["src/engine.test.ts"], false],
    ["pane", ["hooks/plan-pane.tsx", "hooks/pane-view.ts"], false],
    ["hook", ["hooks/session-start.mjs", "build/session-start-hook.js"], false],
    ["server", ["src/engine.ts"], true],
    ["agent", ["agents/driver.md"], true],
    ["template", ["templates/batch.yaml"], true],
    ["mixed", ["src/engine.test.ts", "src/engine.ts", "hooks/pane-view.ts"], true],
  ])("classifies %s", (_name, files, restart) => {
    expect(restartLine(files, closure, false).startsWith("RESTART Claude:")).toBe(restart);
  });
  it("reports only five restart files and checks dependencies", () => {
    expect(restartLine(["package.json"], closure, false)).toMatch(/^no restart needed/);
    expect(restartLine(["package.json"], closure, true)).toBe("RESTART Claude: package.json");
    expect(
      restartLine(
        Array.from({ length: 6 }, (_, i) => `agents/${i}.md`),
        closure,
        false,
      ),
    ).not.toContain("agents/5.md");
  });
});
