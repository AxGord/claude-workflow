import { parseDocument, type Document } from "yaml";

export const PROJECT_SETTINGS_FILE = "settings.yaml";
export const PROJECT_LOCAL_SETTINGS_FILE = "settings.local.yaml";

export const LEGACY_SETTINGS_FILES: ReadonlyMap<string, string> = new Map([
  ["settings.json", PROJECT_SETTINGS_FILE],
  ["settings.local.json", PROJECT_LOCAL_SETTINGS_FILE],
]);

export function legacySettingsTarget(file: string): string | undefined {
  return LEGACY_SETTINGS_FILES.get(file);
}

export function isProjectSettingsFile(file: string): boolean {
  return file === PROJECT_SETTINGS_FILE || file === PROJECT_LOCAL_SETTINGS_FILE;
}

type Mapping = Record<string, unknown>;

function mapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JS objects enumerate integer keys first. Keep each range map's file order. */
function orderedRanges(values: unknown, order: unknown): unknown {
  return order instanceof Map && mapping(values)
    ? new Map([...order.keys()].map(k => [k, values[String(k)]]))
    : values;
}

function orderedEntries(values: unknown, order: unknown, entry: typeof orderedRanges): unknown {
  if (!mapping(values) || !(order instanceof Map)) return values;
  return Object.fromEntries(
    [...order].map(([key, value]) => [key, entry(values[String(key)], value)]),
  );
}

function orderedStages(stages: unknown, order: unknown): unknown {
  return orderedEntries(stages, order, orderedRanges);
}

function document(text: string, merge = false): Document {
  const doc = parseDocument(text, { prettyErrors: false, merge });
  if (doc.errors.length > 0) throw doc.errors[0];
  return doc;
}

export function parseWorkflowSource(text: string, merge = false): unknown {
  const doc = document(text, merge);
  const value: unknown = doc.toJS();
  if (!mapping(value) || !mapping(value.model_table)) return value;
  const root: unknown = doc.toJS({ mapAsMap: true });
  const order = root instanceof Map ? (root.get("model_table") as unknown) : undefined;
  if (!(order instanceof Map)) return value;
  return {
    ...value,
    model_table: {
      ...value.model_table,
      stages: orderedStages(value.model_table.stages, order.get("stages")),
    },
  };
}

export function parseSettingsSource(text: string): unknown {
  const doc = document(text);
  const value: unknown = doc.toJS();
  if (!mapping(value)) return value;
  const order: unknown = doc.toJS({ mapAsMap: true });
  if (!(order instanceof Map)) return value;
  const result = { ...value };
  if (mapping(value.model_table)) {
    result.model_table = orderedEntries(value.model_table, order.get("model_table"), orderedStages);
  }
  const codexOrder: unknown = order.get("codex");
  if (mapping(value.codex) && codexOrder instanceof Map) {
    const codex = { ...value.codex };
    if (Object.hasOwn(codex, "default_bands"))
      codex.default_bands = orderedRanges(codex.default_bands, codexOrder.get("default_bands"));
    if (Object.hasOwn(codex, "stage_bands"))
      codex.stage_bands = orderedStages(codex.stage_bands, codexOrder.get("stage_bands"));
    result.codex = codex;
  }
  return result;
}
