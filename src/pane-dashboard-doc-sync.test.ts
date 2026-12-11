import { readFile } from "node:fs/promises";
import { createMarkdownRenderer } from "vitepress";
import { describe, expect, it } from "vitest";

describe("dashboard documentation rendered for readers", () => {
  async function renderedPage() {
    const renderer = await createMarkdownRenderer(`${process.cwd()}/docs`);
    const markdown = await readFile("docs/dashboard.md", "utf8");
    return renderer
      .render(markdown)
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ");
  }

  it("does not describe parked lines as part of the pending total", async () => {
    const page = await renderedPage();
    expect(page).not.toContain("pending 315 (next 5 · waiting 294 · parked 16)");
    expect(page).not.toContain("the lines in the Waiting tab and the parked ones add up to it");
  });

  it("does not place parent-run tasks in Waiting", async () => {
    const page = await renderedPage();
    expect(page).not.toContain("tasks (model: — or git-ignored touches) stay in Waiting");
  });
});
