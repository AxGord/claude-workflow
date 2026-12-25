// A queue line's `touches:` entry, and the Markdown section it may name: `docs/testing.md § The slice gate`.
// Pure: the queue reads the files and git, this module reads entries, headings and diff hunks.
//
// The section split: a heading is an ATX (`## T`) or setext (`T` over `===` / `---`) one outside front matter,
// code fences and HTML comments, and its section runs to the next heading of the same or a higher level.

export interface Touch {
  readonly path: string;
  /** The Markdown heading the entry claims; absent = the whole file or directory. */
  readonly heading?: string;
  /** The entry named a section of a file that is no Markdown one: the whole file is claimed. */
  readonly sectionIgnored?: true;
}

/** One heading's lines, 1-based and inclusive, subsections included. */
export interface Section {
  readonly title: string;
  readonly level: number;
  readonly start: number;
  readonly end: number;
}

const MARKDOWN_RE = /\.(?:md|markdown|mdx)$/i;
export const isMarkdown = (file: string): boolean => MARKDOWN_RE.test(file);

export function stripParens(s: string): string {
  let prev: string;
  do {
    prev = s;
    s = s.replace(/\([^()]*\)/g, " ");
  } while (s !== prev);
  return s;
}

/** Where the entry's section starts: its first `§` outside parentheses, else -1. */
function sectionMark(entry: string): number {
  let depth = 0;
  for (let i = 0; i < entry.length; i++) {
    if (entry[i] === "(") depth++;
    else if (entry[i] === ")" && depth > 0) depth--;
    else if (entry[i] === "§" && depth === 0) return i;
  }
  return -1;
}

/** A declared entry as the pick reads it: the path is its first word (parentheses are prose), the section what follows `§`. */
export function parseTouch(entry: string): Touch | null {
  const at = sectionMark(entry);
  const head = stripParens(at < 0 ? entry : entry.slice(0, at))
    .trim()
    .split(/\s+/)[0];
  const file = (head ?? "").replace(/^\.\//, "").replace(/\/+$/, "");
  if (file === "" || file === "—" || file === "-") return null;
  const heading = at < 0 ? "" : entry.slice(at + 1).trim();
  if (heading === "") return { path: file };
  return isMarkdown(file) ? { path: file, heading } : { path: file, sectionIgnored: true };
}

/** An `outside_touches:` entry, as the engine wrote it: a path, which may hold spaces, or `<file>.md § <heading>`. */
export function parseOutside(entry: string): Touch {
  const at = entry.indexOf(" § ");
  const file = entry.slice(0, at);
  return at > 0 && isMarkdown(file)
    ? { path: file, heading: entry.slice(at + 3) }
    : { path: entry };
}

export const touchLabel = (t: Touch): string =>
  t.heading === undefined ? t.path : `${t.path} § ${t.heading}`;

const ATX_RE = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** A list item, quote, table row or HTML line: no setext heading starts in its block. */
const BLOCK_RE = /^ {0,3}(?:[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>|\||<)/;

const cleanTitle = (s: string): string =>
  s
    .trim()
    .replace(/(^|[ \t]+)#+$/, "")
    .replace(/[ \t]*\{#[^}]*\}$/, "")
    .trim();

/** The line after the front matter the text opens with, else 0. */
function frontMatterEnd(lines: readonly string[]): number {
  if (lines[0]?.trimEnd() !== "---") return 0;
  const close = lines.findIndex((l, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(l));
  return close + 1;
}

/** Every heading's section of a Markdown text, in the order the headings stand. */
export function markdownSections(text: string): Section[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const heads: { title: string; level: number; start: number }[] = [];
  let fence: string | null = null;
  let comment = false;
  let block = false;
  /** Index of the open paragraph's first line. */
  let para: number | null = null;
  for (let i = frontMatterEnd(lines); i < lines.length; i++) {
    const line = lines[i] ?? "";
    const marker = FENCE_RE.exec(line);
    if (fence !== null) {
      if (marker?.[1]?.startsWith(fence) && marker[2]?.trim() === "") fence = null;
      continue;
    }
    if (comment) {
      comment = !line.includes("-->");
      continue;
    }
    if (marker !== null && !(marker[1]?.startsWith("`") && marker[2]?.includes("`"))) {
      fence = marker[1] ?? "";
      para = null;
      block = false;
      continue;
    }
    if (/^ {0,3}<!--/.test(line) && !line.includes("-->")) {
      comment = true;
      para = null;
      continue;
    }
    const atx = ATX_RE.exec(line);
    if (atx !== null) {
      heads.push({ title: cleanTitle(atx[2] ?? ""), level: atx[1]?.length ?? 1, start: i + 1 });
      para = null;
      block = false;
      continue;
    }
    const under = SETEXT_RE.exec(line);
    if (under !== null && para !== null) {
      const title = lines
        .slice(para, i)
        .map(l => l.trim())
        .join(" ");
      const level = under[1]?.startsWith("=") ? 1 : 2;
      heads.push({ title: cleanTitle(title), level, start: para + 1 });
      para = null;
      continue;
    }
    if (line.trim() === "" || under !== null) {
      para = null;
      block = false;
    } else if (BLOCK_RE.test(line)) {
      para = null;
      block = true;
    } else if (para === null && !block && !/^(?: {4}|\t)/.test(line)) para = i;
  }
  return heads.map((h, k) => {
    const next = heads.slice(k + 1).find(n => n.level <= h.level);
    return { ...h, end: next === undefined ? lines.length : next.start - 1 };
  });
}

const sameTitle = (s: string): string => s.replace(/`/g, "").replace(/\s+/g, " ").trim();

/**
 * The sections an entry's heading names (several when the text repeats a title); empty when none. Backticks do
 * not count; a title not found is tried without surrounding quotes, then without a trailing `(…)` note.
 */
export function sectionsNamed(sections: readonly Section[], heading: string): Section[] {
  const forms = [
    heading,
    heading.replace(/^["'](.*)["']$/, "$1"),
    heading.replace(/\s*\([^()]*\)$/, ""),
  ];
  for (const form of forms) {
    const want = sameTitle(form);
    const hit = want === "" ? [] : sections.filter(s => sameTitle(s.title) === want);
    if (hit.length > 0) return hit;
  }
  return [];
}

/** Whether a section of `a` is, holds or lies in a section of `b` (two sections of one file nest or are apart). */
export const sectionsMeet = (a: readonly Section[], b: readonly Section[]): boolean =>
  a.some(x => b.some(y => x.start <= y.end && y.start <= x.end));

/**
 * The innermost sections of the OLD text that a `git diff -U0` changes; an insertion belongs to the section of the
 * line it follows. null when a changed line stands under no titled heading, or the diff holds no hunk.
 */
export function changedSections(sections: readonly Section[], diff: string): Section[] | null {
  const out = new Set<Section>();
  for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm)) {
    const from = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let line = from; line < from + Math.max(count, 1); line++) {
      // sections stand in start order, so the last one holding the line is the deepest
      let inner: Section | undefined;
      for (const s of sections) if (s.start <= line && line <= s.end) inner = s;
      if (inner === undefined || inner.title === "") return null;
      out.add(inner);
    }
  }
  return out.size === 0 ? null : [...out];
}
