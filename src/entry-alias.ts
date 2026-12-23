import path from "node:path";

/**
 * The bundled entry workflow is `entry`; `master` is its deprecated name, still accepted wherever a
 * workflow is named (start, `extends`, `sub_workflow`, a workflow file's own `name`, a persisted
 * session's stack) and removed in a later major. A use of the old name logs one deprecation line
 * per process per source, never per call; a workflow file that uses it is also named in the `start`
 * and `list` replies, since a user never sees the server's stderr.
 */
export const ENTRY_WORKFLOW = "entry";
export const LEGACY_ENTRY_WORKFLOW = "master";

/** A workflow file that uses the old name, with the edits that take it off it. */
export interface LegacyEntryUse {
  readonly file: string;
  readonly edits: readonly string[];
}

/** What `file`, parsed as `def`, must change to stop using the old name; undefined when it does not use it. */
export function legacyEntryUse(
  file: string,
  def: {
    name: string;
    extends?: string;
    states?: Record<string, { sub_workflow?: string }>;
  },
): LegacyEntryUse | undefined {
  const edits: string[] = [];
  if (def.name === LEGACY_ENTRY_WORKFLOW) edits.push(`set \`name: ${ENTRY_WORKFLOW}\``);
  if (def.extends === LEGACY_ENTRY_WORKFLOW) edits.push(`set \`extends: ${ENTRY_WORKFLOW}\``);
  if (Object.values(def.states ?? {}).some(s => s.sub_workflow === LEGACY_ENTRY_WORKFLOW))
    edits.push(`set \`sub_workflow: ${ENTRY_WORKFLOW}\``);
  if (edits.length === 0) return undefined;
  const stem = path.basename(file).replace(/\.ya?ml$/, "");
  const isEntry = def.name === LEGACY_ENTRY_WORKFLOW || def.name === ENTRY_WORKFLOW;
  if (stem === LEGACY_ENTRY_WORKFLOW && isEntry)
    edits.unshift(`rename the file to ${ENTRY_WORKFLOW}.yaml`);
  return { file, edits };
}

/** The one-line note of a reply about `use`. */
export function legacyEntryNote({ file, edits }: LegacyEntryUse): string {
  return `NOTE: ${file} uses "${LEGACY_ENTRY_WORKFLOW}", the deprecated name of "${ENTRY_WORKFLOW}" (removed in a later major release): ${edits.join(", ")}.`;
}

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
