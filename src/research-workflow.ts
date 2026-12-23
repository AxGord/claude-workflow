// Which workflow a project's `kind: research` lines run when neither the line nor the queue header names one.
import fs from "node:fs";
import path from "node:path";
import { isProjectSettingsFile, parseWorkflowSource } from "./model-table-source.js";

/** The name of the bundled research flow, and of a project's own one. */
export const RESEARCH_WORKFLOW = "research-task";

const EXTENSIONS = [".yaml", ".yml"];

/** `name` → the `extends:` of each workflow file of `dir` (a file that does not parse is skipped: the loader reports it). */
function extendsOf(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const file of files) {
    if (!EXTENSIONS.includes(path.extname(file)) || isProjectSettingsFile(file)) continue;
    try {
      const wf = parseWorkflowSource(fs.readFileSync(path.join(dir, file), "utf-8")) as {
        name?: unknown;
        extends?: unknown;
      } | null;
      if (typeof wf?.name === "string" && typeof wf.extends === "string")
        out.set(wf.name, wf.extends);
    } catch {
      continue;
    }
  }
  return out;
}

/**
 * The research workflows of the project at `root`: its `.claude/workflows/research-task.yaml` (or `.yml`) alone when
 * it has one, else every file there that extends the bundled `research-task`, directly or through another of them.
 */
export function researchWorkflows(root: string): string[] {
  const dir = path.join(root, ".claude", "workflows");
  if (EXTENSIONS.some(ext => fs.existsSync(path.join(dir, `${RESEARCH_WORKFLOW}${ext}`))))
    return [RESEARCH_WORKFLOW];
  const parents = extendsOf(dir);
  return [...parents.keys()]
    .filter(name => {
      const seen = new Set<string>();
      for (let at: string | undefined = name; at !== undefined && !seen.has(at); ) {
        seen.add(at);
        at = parents.get(at);
        if (at === RESEARCH_WORKFLOW) return true;
      }
      return false;
    })
    .sort();
}
