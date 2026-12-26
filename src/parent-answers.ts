import { isHoldAnswer } from "./parent-hold.js";

/** The context key that keeps a session's parent answers once the relay has cleared `parent_answer`. */
export const KEPT_ANSWERS_KEY = "codex_parent_answers";

/**
 * The kept answers after `parent_answer` is written as `value`; undefined when the write adds none (the relay's
 * clear, a `hold`, a repeat of the latest answer).
 */
export function keptAnswers(kept: unknown, value: unknown): string[] | undefined {
  if (typeof value !== "string" || value.trim() === "" || isHoldAnswer(value)) return undefined;
  const answers = Array.isArray(kept) ? (kept as string[]) : [];
  return answers.at(-1) === value ? undefined : [...answers, value];
}

/** `context` with `value` written to `key`, kept too when it is a parent's answer. Every write of an answer goes here. */
export function withAnswerKept(
  context: Record<string, unknown>,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const kept = key === "parent_answer" ? keptAnswers(context[KEPT_ANSWERS_KEY], value) : undefined;
  return { ...context, [key]: value, ...(kept ? { [KEPT_ANSWERS_KEY]: kept } : {}) };
}

/**
 * `brief` with the kept answers as its last section: a Codex run has no driver that could message it. A review
 * brief stays as it is — a ruling that binds a reviewer goes through the parent's rulings file.
 */
export function withParentAnswers(brief: string, stage: unknown, kept: unknown): string {
  if (!Array.isArray(kept) || (typeof stage === "string" && stage.startsWith("review")))
    return brief;
  return `${brief}\n\nParent's answer (verbatim, oldest first; a later one supersedes an earlier one):\n${kept.join("\n\n")}`;
}
