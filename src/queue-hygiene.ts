// The project's queue hygiene rules (`.claude/curator.yaml` jobs.hygiene: `require`, `rules`, `forbid_words`) as
// checks of ONE line. The curator's hygiene counts judge the whole queue with them on a run; `queue_add`,
// `queue_add_batch` and `queue_edit` judge the line they write with the same functions, so a mechanical gap is
// closed when the line is written: a `require` whose pattern admits exactly one value fills the missing key in,
// any other violation refuses the write.

import type { QueueLine } from "./queue.js";

/** A line as the rules read it: its id, status and text, the notes' texts and the task fields as the picker reads them (lists joined by `, `). */
export interface HygieneSubject {
  readonly id: string;
  readonly status: string;
  /** `parked: true`: never admitted until unparked. */
  readonly parked: boolean;
  readonly text: string;
  readonly notes: readonly string[];
  readonly fields: Readonly<Record<string, string>>;
}

/** A key the rules can fill in: the only value its pattern admits. */
export interface HygieneFill {
  readonly key: string;
  readonly value: string;
  /** The rule that asked for it, as written (`matches {...}`). */
  readonly rule: string;
}

export interface HygieneViolation {
  readonly check: "require" | "rule" | "forbidden-word";
  readonly detail: string;
  /** Set when the missing key has exactly one admissible value: the write fills it in. */
  readonly fill?: HygieneFill;
}

/** A parsed queue line as a subject. */
export const subjectOfLine = (l: QueueLine): HygieneSubject => ({
  id: l.id,
  status: l.status,
  parked: l.paused,
  text: l.text,
  notes: l.notes.map(n => n.text),
  fields: l.meta,
});

type Options = Readonly<Record<string, unknown>>;

const OPEN: ReadonlySet<string> = new Set(["pending", "backlog", "running", "awaiting"]);

/** The value of `key` on the subject (`id`, `status` and `text` are fields too); undefined when the line has none. */
export function fieldOf(s: HygieneSubject, key: string): string | undefined {
  return key === "id"
    ? s.id
    : key === "status"
      ? s.status
      : key === "text"
        ? s.text
        : s.fields[key];
}

function matches(value: string | undefined, pattern: unknown): boolean {
  if (typeof pattern !== "string") return false;
  try {
    return new RegExp(pattern).test(value ?? "");
  } catch {
    return false;
  }
}

/**
 * The one value a pattern admits: `^literal$`, a character escaped with `\` standing for itself, no other
 * regular-expression syntax. null for any other pattern (a class, an alternative, an open end, `^$`).
 */
export function singleValue(pattern: unknown): string | null {
  if (typeof pattern !== "string") return null;
  const m = /^\^([\s\S]*)\$$/.exec(pattern);
  if (m === null) return null;
  let out = "";
  const body = m[1];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\") {
      const next = body[i + 1];
      if (next === undefined || /[A-Za-z0-9]/.test(next)) return null;
      out += next;
      i++;
    } else if (".[]()*+?{}|^$".includes(ch)) return null;
    else out += ch;
  }
  return out !== "" && matches(out, pattern) ? out : null;
}

/** A pending line, not parked, without a key the job's `require:` lists (default `workflow` and `touches`). */
export function requireViolations(s: HygieneSubject, options: Options): HygieneViolation[] {
  if (s.status !== "pending" || s.parked) return [];
  const keys = Array.isArray(options.require)
    ? options.require.map(String)
    : ["workflow", "touches"];
  return keys
    .filter(k => fieldOf(s, k) === undefined)
    .map(k => ({ check: "require", detail: `no ${k}:` }));
}

/** An open line against the job's `rules: [{match: {key: regex}, require: [key] | {key: regex}}]`. */
export function ruleViolations(s: HygieneSubject, options: Options): HygieneViolation[] {
  if (!OPEN.has(s.status)) return [];
  const out: HygieneViolation[] = [];
  for (const r of Array.isArray(options.rules) ? options.rules : []) {
    if (typeof r !== "object" || r === null) continue;
    const rule = r as { match?: Record<string, unknown>; require?: unknown };
    const when = Object.entries(rule.match ?? {});
    if (when.length === 0 || !when.every(([k, p]) => matches(fieldOf(s, k), p))) continue;
    const label = `matches ${JSON.stringify(rule.match)}`;
    const req = rule.require;
    if (Array.isArray(req)) {
      for (const k of req.map(String))
        if (fieldOf(s, k) === undefined) out.push({ check: "rule", detail: `${label}: no ${k}:` });
    } else if (typeof req === "object" && req !== null) {
      for (const [k, p] of Object.entries(req)) {
        if (matches(fieldOf(s, k), p)) continue;
        const have = fieldOf(s, k);
        const only = have === undefined ? singleValue(p) : null;
        out.push({
          check: "rule",
          detail: `${label}: ${k} is ${JSON.stringify(have ?? null)}, wants /${String(p)}/`,
          ...(only !== null ? { fill: { key: k, value: only, rule: label } } : {}),
        });
      }
    }
  }
  return out;
}

/** A forbidden word in `haystack` (default: the line's id, text and notes). */
export function wordViolations(
  s: HygieneSubject,
  options: Options,
  haystack?: string,
): HygieneViolation[] {
  const words = Array.isArray(options.forbid_words) ? options.forbid_words.map(String) : [];
  const all = (haystack ?? [s.id, s.text, ...s.notes].join("\n")).toLowerCase();
  return words
    .filter(w => w !== "" && all.includes(w.toLowerCase()))
    .map(w => ({ check: "forbidden-word", detail: `holds "${w}"` }));
}

/**
 * The keys the rules fill in on a pending or backlog line that lacks them: each a key `fillable` names (a caller-settable task key)
 * with exactly one admissible value, settled to a fixed point (a fill may make another rule match).
 */
export function fillSingleValues(
  s: HygieneSubject,
  options: Options,
  fillable: ReadonlySet<string>,
): HygieneFill[] {
  const fills: HygieneFill[] = [];
  // a running line already runs with what it had: a fill would only rewrite its record
  if (s.status !== "pending" && s.status !== "backlog") return fills;
  let now = s;
  for (let pass = 0; pass < 4; pass++) {
    const next = ruleViolations(now, options).find(
      v =>
        v.fill !== undefined && fillable.has(v.fill.key) && fieldOf(now, v.fill.key) === undefined,
    )?.fill;
    if (next === undefined) break;
    fills.push(next);
    now = { ...now, fields: { ...now.fields, [next.key]: next.value } };
  }
  return fills;
}

/** `workflow: research-task (matches {...})` per fill, for an answer. */
export const describeFills = (fills: readonly HygieneFill[]): string[] =>
  fills.map(f => `${f.key}: ${f.value} (${f.rule})`);

const scalar = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "";

/** A task given to a write (a mapping by key) or a parsed node as a subject: empty values are no field. */
export function subjectOfRecord(
  rec: Readonly<Record<string, unknown>>,
  status: string,
): HygieneSubject {
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (["id", "status", "text", "notes"].includes(k) || v === undefined || v === null || v === "")
      continue;
    fields[k] = Array.isArray(v) ? v.map(scalar).join(", ") : scalar(v);
  }
  const notes = Array.isArray(rec.notes)
    ? rec.notes.map(n =>
        typeof n === "object" && n !== null ? scalar((n as { text?: unknown }).text) : scalar(n),
      )
    : [];
  return {
    id: typeof rec.id === "string" ? rec.id : "",
    status,
    parked: rec.parked === true,
    text: typeof rec.text === "string" ? rec.text.trim() : "",
    notes,
    fields,
  };
}
