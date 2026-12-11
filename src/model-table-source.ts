import { parseDocument, type Document } from "yaml";

type Mapping = Record<string, unknown>;

function mapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JS objects enumerate integer keys first. Keep each stage's file order for range validation. */
function orderedStages(stages: unknown, order: unknown): unknown {
  if (!mapping(stages) || !(order instanceof Map)) return stages;
  return Object.fromEntries(
    [...order].map(([key, ranges]) => {
      const values = stages[String(key)];
      return [
        key,
        ranges instanceof Map && mapping(values)
          ? new Map([...ranges.keys()].map(k => [k, values[String(k)]]))
          : values,
      ];
    }),
  );
}

function orderedTable(doc: Document, value: unknown, settings: boolean): unknown {
  if (!mapping(value) || !mapping(value.model_table)) return value;
  const order: unknown = doc.toJS({ mapAsMap: true });
  const table: unknown = order instanceof Map ? order.get("model_table") : undefined;
  if (!(table instanceof Map)) return value;
  const plain = value.model_table;
  const model_table: unknown = settings
    ? Object.fromEntries(
        [...(table as Map<unknown, unknown>)].map(([key, stages]) => [
          key,
          orderedStages(plain[String(key)], stages),
        ]),
      )
    : { ...plain, stages: orderedStages(plain.stages, table.get("stages")) };
  return { ...value, model_table };
}

function document(text: string, merge = false): Document {
  const doc = parseDocument(text, { prettyErrors: false, merge });
  if (doc.errors.length > 0) throw doc.errors[0];
  return doc;
}

export function parseWorkflowSource(text: string, merge = false): unknown {
  const doc = document(text, merge);
  return orderedTable(doc, doc.toJS(), false);
}

export function parseSettingsSource(text: string): unknown {
  const json: unknown = JSON.parse(text);
  return mapping(json) && mapping(json.model_table)
    ? orderedTable(document(text), json, true)
    : json;
}
