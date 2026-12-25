// A queue line's `touches:` entry, and the part of a file it may name: a Markdown section
// (`docs/testing.md § The slice gate`) or a JSON record (`apq.json § lint.rules.max-parameters`).
// Pure: the queue reads the files and git, this module reads entries, headings, diff hunks and parsed documents.
//
// The section split: a heading is an ATX (`## T`) or setext (`T` over `===` / `---`) one outside front matter,
// code fences and HTML comments, and its section runs to the next heading of the same or a higher level.
//
// The record split: a key path of object members (`a.b`, `\.` a dot in a key) and array elements, an element named
// by its first member (`arms[name=M-X]`), as a record merge keys them. An array with an element that cannot be
// named so, or two named alike, is one record.
import { isDeepStrictEqual } from "node:util";

export interface Touch {
  readonly path: string;
  /** The Markdown heading the entry claims; absent = the whole file or directory. */
  readonly heading?: string;
  /** The JSON record the entry claims; counts only where the repo merges the file record by record, else the whole file. */
  readonly record?: string;
  /** The entry named a section of a file that is no Markdown or JSON one: the whole file is claimed. */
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
export const isJson = (file: string): boolean => /\.json$/i.test(file);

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
  if (isMarkdown(file)) return { path: file, heading };
  if (!isJson(file)) return { path: file, sectionIgnored: true };
  // a trailing `(…)` note and backticks around the path are prose
  const record = heading.replace(/\s+\([^()]*\)$/, "").replace(/^`(.*)`$/, "$1");
  return { path: file, record };
}

/** An `outside_touches:` entry, as the engine wrote it: a path, which may hold spaces, or `<file> § <heading or record>`. */
export function parseOutside(entry: string): Touch {
  const at = entry.indexOf(" § ");
  const file = entry.slice(0, at);
  if (at > 0 && isMarkdown(file)) return { path: file, heading: entry.slice(at + 3) };
  if (at > 0 && isJson(file)) return { path: file, record: entry.slice(at + 3) };
  return { path: entry };
}

export const touchLabel = (t: Touch): string => {
  const part = t.heading ?? t.record;
  return part === undefined ? t.path : `${t.path} § ${part}`;
};

/** One step down a JSON document: an object's member, or an array's element named by its first member. */
export type Step = { readonly key: string } | { readonly field: string; readonly value: string };
export type RecordPath = readonly Step[];

const ELEMENT_RE = /^\[([^=[\]]+)=("(?:[^"\\]|\\.)*"|[^\]]*)\]/;

/** `a.b[name=x].c` as steps; null when the text is no key path. */
export function parseRecord(text: string): RecordPath | null {
  const steps: Step[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "[") {
      const m = ELEMENT_RE.exec(text.slice(i));
      if (m === null) return null;
      let value = m[2] ?? "";
      if (value.startsWith('"')) {
        try {
          value = String(JSON.parse(value));
        } catch {
          return null;
        }
      }
      steps.push({ field: m[1] ?? "", value });
      i += m[0].length;
    } else {
      let key = "";
      for (; i < text.length && text[i] !== "." && text[i] !== "["; i++)
        key += text[i] === "\\" && i + 1 < text.length ? text[++i] : text[i];
      if (key === "") return null;
      steps.push({ key });
    }
    if (text[i] === ".") {
      i++;
      if (i >= text.length) return null;
    } else if (i < text.length && text[i] !== "[") return null;
  }
  return steps.length === 0 ? null : steps;
}

/** The text `parseRecord` reads back as `record`. */
export function formatRecord(record: RecordPath): string {
  return record
    .map((s, i) => {
      if ("key" in s) return `${i === 0 ? "" : "."}${s.key.replace(/[\\.[]/g, "\\$&")}`;
      const quoted = s.value !== s.value.trim() || /[\]"]/.test(s.value);
      return `[${s.field}=${quoted ? JSON.stringify(s.value) : s.value}]`;
    })
    .join("");
}

const sameStep = (a: Step, b: Step): boolean =>
  "key" in a
    ? "key" in b && a.key === b.key
    : "field" in b && a.field === b.field && a.value === b.value;

/** Whether `a` is `b` or holds it. */
export const recordHolds = (a: RecordPath, b: RecordPath): boolean =>
  a.length <= b.length && a.every((s, i) => sameStep(s, b[i]));

/** Whether two records are one, or one lies in the other. */
export const recordsMeet = (a: RecordPath, b: RecordPath): boolean =>
  recordHolds(a, b) || recordHolds(b, a);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** An element's name: its first member, when that holds a string, number or boolean. */
function elementStep(element: unknown): Step | null {
  const first = isObject(element) ? Object.entries(element)[0] : undefined;
  if (first === undefined) return null;
  const [field, value] = first;
  const scalar = ["string", "number", "boolean"].includes(typeof value);
  return scalar ? { field, value: String(value) } : null;
}

/** An array's elements by name; null when one has none, or two share one. */
function namedElements(list: readonly unknown[]): Map<string, [Step, unknown]> | null {
  const out = new Map<string, [Step, unknown]>();
  for (const element of list) {
    const step = elementStep(element);
    if (step === null) return null;
    const name = formatRecord([step]);
    if (out.has(name)) return null;
    out.set(name, [step, element]);
  }
  return out;
}

/**
 * Where `record` stands in `doc`: `there`, `new` (its parent is there and takes it), or null (no parent to add to,
 * so the path names nothing).
 */
export function recordState(doc: unknown, record: RecordPath): "there" | "new" | null {
  let at = doc;
  for (const [i, step] of record.entries()) {
    let next: { found: unknown } | undefined;
    if ("key" in step) {
      if (!isObject(at)) return null;
      if (Object.hasOwn(at, step.key)) next = { found: at[step.key] };
    } else {
      if (!Array.isArray(at)) return null;
      const list: readonly unknown[] = at;
      const hit = list.find(e => {
        const s = elementStep(e);
        return s !== null && sameStep(s, step);
      });
      if (hit !== undefined) next = { found: hit };
    }
    if (next === undefined) return i === record.length - 1 ? "new" : null;
    at = next.found;
  }
  return "there";
}

function diffRecords(a: unknown, b: unknown, at: RecordPath, out: RecordPath[]): void {
  if (isDeepStrictEqual(a, b)) return;
  if (isObject(a) && isObject(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const down = [...at, { key }];
      if (Object.hasOwn(a, key) && Object.hasOwn(b, key)) diffRecords(a[key], b[key], down, out);
      else out.push(down);
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const was = namedElements(a);
    const now = namedElements(b);
    if (was !== null && now !== null) {
      // elements both hold that changed places are a change of the list itself
      const kept = (names: Map<string, unknown>, other: Map<string, unknown>): string[] =>
        [...names.keys()].filter(n => other.has(n));
      if (!isDeepStrictEqual(kept(was, now), kept(now, was))) out.push(at);
      else
        for (const name of new Set([...was.keys(), ...now.keys()])) {
          const old = was.get(name);
          const fresh = now.get(name);
          const step = (old ?? fresh)?.[0] as Step;
          if (old !== undefined && fresh !== undefined)
            diffRecords(old[1], fresh[1], [...at, step], out);
          else out.push([...at, step]);
        }
      return;
    }
  }
  out.push(at);
}

/**
 * The deepest records in which two parsed documents differ (none when only layout or key order does); null when the
 * difference is the document itself.
 */
export function changedRecords(before: unknown, after: unknown): RecordPath[] | null {
  const out: RecordPath[] = [];
  diffRecords(before, after, [], out);
  return out.some(r => r.length === 0) ? null : out;
}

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
