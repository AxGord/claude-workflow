/** The current Codex stage's wait message, shared by the session views. */
export function codexWaitLine(state, context) {
    const line = context.codex_limit_wait;
    return state === "codex_wait" && typeof line === "string" && line !== "" ? line : undefined;
}
export function isCodexRetryAnswer(key, value) {
    return key === "parent_answer" && typeof value === "string" && value.trim() === "retry";
}
