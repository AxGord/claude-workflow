#!/usr/bin/env node
// The two forms of a bundled skill's SKILL.md. The plugin serves its skills itself, HIDDEN: no `description`
// (so Claude Code leaves the skill out of the model's skill listing) and `user-invocable: false` (out of the
// / menu), while `Skill("<name>")` still loads it by its bare name. The LIVE form, the one a maintainer edits in
// ~/.claude/skills and the one an older release copied there, carries the description instead.
//
//   hidden: the `description: <text>` line of the frontmatter becomes `user-invocable: false` in its place, and
//           <text> becomes the first paragraph of the body, so what it said still reaches the model.
//   live:   the exact inverse. A text that is not in the hidden form is its own live form.
//
//   node scripts/skill-form.mjs hide <live skill dir> <bundled skill dir>   take a live copy into the bundle
//   node scripts/skill-form.mjs live <bundled skill dir> <out dir>          the live form of a bundled skill
// Each copies the whole skill directory (the destination is replaced, a Finder .DS_Store skipped) and rewrites
// only SKILL.md. Source and destination may be the same directory. Exit 0 done, 1 a text that cannot take the
// form (said on stderr), 2 usage. Only node built-ins: scripts/check-skill-sync.sh runs it without a build.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HIDDEN_KEY = "user-invocable: false";

/** The frontmatter lines and the body after its closing `---` line, or null when the text has none. */
function split(text) {
  if (!text.startsWith("---\n")) return null;
  const close = text.indexOf("\n---\n", 3);
  if (close < 0) return null;
  return { lines: text.slice(4, close).split("\n"), body: text.slice(close + 5) };
}

const join = (lines, body) => `---\n${lines.join("\n")}\n---\n${body}`;

/** The hidden form of a live SKILL.md; throws on a text it cannot invert (no or multi-line description, already hidden). */
export function hiddenForm(text) {
  const fm = split(text);
  if (!fm) throw new Error("no frontmatter");
  if (fm.lines.some(l => /^user-invocable\s*:/.test(l)))
    throw new Error("the frontmatter already sets user-invocable");
  const at = fm.lines.findIndex(l => /^description\s*:/.test(l));
  if (at < 0) throw new Error("no description line");
  const value = /^description: (\S.*)$/.exec(fm.lines[at])?.[1];
  if (value === undefined || /^[|>]/.test(value) || /^\s/.test(fm.lines[at + 1] ?? ""))
    throw new Error("the description is not a one-line value");
  const lines = [...fm.lines];
  lines[at] = HIDDEN_KEY;
  return join(lines, `\n${value}\n${fm.body}`);
}

/** The live form of a bundled SKILL.md: the inverse of `hiddenForm`; a text not in the hidden form is returned as it is. */
export function liveForm(text) {
  const fm = split(text);
  if (!fm || fm.lines.some(l => /^description\s*:/.test(l))) return text;
  const at = fm.lines.indexOf(HIDDEN_KEY);
  const m = /^\n([^\n]+)\n/.exec(fm.body);
  if (at < 0 || !m || !m[1].trim()) return text;
  const lines = [...fm.lines];
  lines[at] = `description: ${m[1]}`;
  return join(lines, fm.body.slice(m[0].length));
}

/** Whether `text` is in the hidden form: a live form exists and hides back to exactly this text. */
export function isHiddenForm(text) {
  const live = liveForm(text);
  if (live === text) return false;
  try {
    return hiddenForm(live) === text;
  } catch {
    return false;
  }
}

/** Copy the skill directory `src` to `dst` (replaced whole; may be `src` itself) with SKILL.md in `form`. */
export function copySkill(src, dst, form) {
  const skill = path.join(src, "SKILL.md");
  const text = fs.readFileSync(skill, "utf8");
  const out = form === "hide" ? hiddenForm(text) : liveForm(text);
  if (path.resolve(src) !== path.resolve(dst)) {
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true, filter: from => path.basename(from) !== ".DS_Store" });
  }
  fs.writeFileSync(path.join(dst, "SKILL.md"), out);
}

/** Run as a command (node resolves the main module's links, so the path compares by its real path). */
const isMain = (() => {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const [form, src, dst] = process.argv.slice(2);
  if (!["hide", "live"].includes(form) || !src || !dst) {
    console.error("usage: skill-form.mjs hide|live <skill dir> <destination dir>");
    process.exit(2);
  }
  try {
    copySkill(src, dst, form);
  } catch (err) {
    console.error(`skill-form: ${path.join(src, "SKILL.md")}: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
