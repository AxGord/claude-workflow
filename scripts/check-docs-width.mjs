#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const MAX_PROSE_WIDTH = 120;

/** Return the prose-width violations in Markdown content. */
export const docsWidthViolations = (file, content) => {
  let fence = false;
  const violations = [];

  for (const [index, text] of content.split("\n").entries()) {
    if (text.startsWith("```")) {
      fence = !fence;
      continue;
    }
    if (fence || /^(\||\s*<|\[[^\]]+\]: )/.test(text)) continue;
    if (text.length > MAX_PROSE_WIDTH) {
      violations.push({ file, line: index + 1, length: text.length, max: MAX_PROSE_WIDTH });
    }
  }

  return violations;
};

export const formatDocsWidthViolation = ({ file, line, length, max }) =>
  `${file}:${line} is ${length} chars (max ${max})`;

const staged = process.argv[2] === "--staged";
const files = process.argv.slice(staged ? 3 : 2);

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const checked = files.length > 0 ? files : ["README.md"];
  const violations = checked.flatMap(file => {
    const content = staged
      ? execFileSync("git", ["show", `:${file}`], { encoding: "utf8" })
      : fs.readFileSync(file, "utf8");
    return docsWidthViolations(file, content);
  });

  for (const violation of violations) console.log(formatDocsWidthViolation(violation));
  if (violations.length > 0) process.exitCode = 1;
}
