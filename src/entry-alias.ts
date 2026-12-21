/**
 * The bundled entry workflow is `entry`; `master` is its deprecated name, still accepted wherever a
 * workflow is named (start, `extends`, `sub_workflow`, a workflow file's own `name`, a persisted
 * session's stack) and removed in a later major. A use of the old name logs one deprecation line
 * per process per source, never per call.
 */
export const ENTRY_WORKFLOW = "entry";
export const LEGACY_ENTRY_WORKFLOW = "master";

const reported = new Set<string>();

/** Forget which sources were reported (tests only). */
export function resetEntryAliasReports(): void {
  reported.clear();
}

/** `name` as the engine knows it: the old entry name becomes `entry`, and the use is logged once per `source`. */
export function canonicalWorkflowName(name: string, source: string): string {
  if (name !== LEGACY_ENTRY_WORKFLOW) return name;
  if (!reported.has(source)) {
    reported.add(source);
    console.error(
      `Deprecated: the workflow name "${LEGACY_ENTRY_WORKFLOW}" (${source}) is now "${ENTRY_WORKFLOW}"; the old name still works and is removed in a later major release.`,
    );
  }
  return ENTRY_WORKFLOW;
}
