import { parseDocument } from "yaml";
export const PROJECT_SETTINGS_FILE = "settings.yaml";
export const PROJECT_LOCAL_SETTINGS_FILE = "settings.local.yaml";
export const LEGACY_SETTINGS_FILES = new Map([
    ["settings.json", PROJECT_SETTINGS_FILE],
    ["settings.local.json", PROJECT_LOCAL_SETTINGS_FILE],
]);
export function legacySettingsTarget(file) {
    return LEGACY_SETTINGS_FILES.get(file);
}
export function isProjectSettingsFile(file) {
    return file === PROJECT_SETTINGS_FILE || file === PROJECT_LOCAL_SETTINGS_FILE;
}
function mapping(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** JS objects enumerate integer keys first. Keep each range map's file order. */
function orderedRanges(values, order) {
    return order instanceof Map && mapping(values)
        ? new Map([...order.keys()].map(k => [k, values[String(k)]]))
        : values;
}
function orderedEntries(values, order, entry) {
    if (!mapping(values) || !(order instanceof Map))
        return values;
    return Object.fromEntries([...order].map(([key, value]) => [key, entry(values[String(key)], value)]));
}
function orderedStages(stages, order) {
    return orderedEntries(stages, order, orderedRanges);
}
function document(text, merge = false) {
    const doc = parseDocument(text, { prettyErrors: false, merge });
    if (doc.errors.length > 0)
        throw doc.errors[0];
    return doc;
}
export function parseWorkflowSource(text, merge = false) {
    const doc = document(text, merge);
    const value = doc.toJS();
    if (!mapping(value) || !mapping(value.model_table))
        return value;
    const root = doc.toJS({ mapAsMap: true });
    const order = root instanceof Map ? root.get("model_table") : undefined;
    if (!(order instanceof Map))
        return value;
    return {
        ...value,
        model_table: {
            ...value.model_table,
            stages: orderedStages(value.model_table.stages, order.get("stages")),
        },
    };
}
export function parseSettingsSource(text) {
    const doc = document(text);
    const value = doc.toJS();
    if (!mapping(value))
        return value;
    const order = doc.toJS({ mapAsMap: true });
    if (!(order instanceof Map))
        return value;
    const result = { ...value };
    if (mapping(value.model_table)) {
        result.model_table = orderedEntries(value.model_table, order.get("model_table"), orderedStages);
    }
    const codexOrder = order.get("codex");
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
