import { render } from "./template.js";
import type { ActionResult, StateDefinition } from "./types.js";

/** The exit code of an exec killed by its `timeout` (`on_timeout` routes it). */
export const EXIT_CODE_TIMEOUT = 124;

/** The declared route before entry guards, including the reserved exec exit 124. */
export function actionRoute(
  state: StateDefinition,
  result: ActionResult,
): { target: string | undefined; detail: string } {
  const exec = result.type === "exec";
  if (exec && result.exit_code === EXIT_CODE_TIMEOUT && state.on_timeout !== undefined)
    return { target: state.on_timeout, detail: `exit ${EXIT_CODE_TIMEOUT} (timeout)` };
  if (state.cases) {
    const key = String(exec ? (result.exit_code ?? 1) : (result.status ?? 0));
    return {
      target: state.cases[key] ?? state.default,
      detail: exec ? `exit ${result.exit_code}` : `HTTP ${result.status ?? "err"}`,
    };
  }
  return {
    target: result.success ? state.on_success : state.on_error,
    detail: exec
      ? `exit ${result.exit_code ?? "?"}`
      : result.success
        ? `HTTP ${result.status}`
        : (result.error ?? "error"),
  };
}

/** Template vars with an action's result laid over them; carry along lazy getters. */
export function withResult(
  vars: Record<string, unknown>,
  result: ActionResult,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...vars, ...result };
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(vars)))
    if (!d.enumerable && key !== "stdout_lines") Object.defineProperty(merged, key, d);
  Object.defineProperty(merged, "stdout_lines", { get: () => result.stdout?.split(/\r?\n/) });
  return merged;
}

export function actionContextSet(
  state: StateDefinition,
  vars: Record<string, unknown>,
  result: ActionResult,
): Record<string, string> {
  if (!result.success || !state.context_set) return {};
  const renderVars = withResult(vars, result);
  return Object.fromEntries(
    Object.entries(state.context_set).map(([key, value]) => [key, render(value, renderVars)]),
  );
}
