/** The current Codex stage's wait message, shared by the session views. */
export function codexWaitLine(
  state: string | undefined,
  context: Readonly<Record<string, unknown>>,
): string | undefined {
  const line = context.codex_limit_wait;
  return state === "codex_wait" && typeof line === "string" && line !== "" ? line : undefined;
}
